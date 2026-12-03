//! audio-helper — captura somente o áudio de um processo (e seus filhos) usando
//! a API Process Loopback do WASAPI (Windows 10 2004+): o jogo, o Discord ou outro programa.
//! Também lista janelas/processos, observa a janela em primeiro plano (modo "Só o jogo") e
//! marca os processos do próprio app para o Windows não atrasar o relógio deles.
//!
//! Uso:
//!   audio-helper --list-windows        → JSON [{hwnd,pid,exe,title}] no stdout
//!   audio-helper --list-processes      → JSON [{pid,ppid,exe}] no stdout (todos, por snapshot)
//!   audio-helper --no-throttle <PID>…  → relógio fino/sem modo de eficiência nos processos do APP → JSON [{pid,ok}]
//!   audio-helper --watch-foreground    → uma linha JSON {hwnd,pid,title} no stdout a cada troca da janela
//!                                        em primeiro plano; encerra quando o stdin fecha
//!   audio-helper --hwnd <HWND decimal> → PCM s16le 48 kHz estéreo no stdout
//!   audio-helper --pid <PID>           → idem
//!
//! Na captura, eventos e erros vão para o stderr, um JSON por linha.
//! Encerra quando o stdin fecha, quando o processo-alvo termina ou quando o stdout quebra.
//!
//! Regras de segurança: NÃO abre handle no processo do jogo, NÃO lê memória e NÃO injeta nada.
//! O PID é obtido com GetWindowThreadProcessId e a vida do processo é checada por snapshot (Toolhelp).
//! O `--no-throttle` só abre handle (PROCESS_SET_INFORMATION) nos PIDs que o app passa: os dele mesmo.

use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use windows::core::{implement, w, Interface, Result, HRESULT, IUnknown, PROPVARIANT};
use windows::Win32::Foundation::{CloseHandle, BOOL, HANDLE, HWND, LPARAM, WAIT_OBJECT_0};
use windows::Win32::Media::Audio::{
    ActivateAudioInterfaceAsync, IActivateAudioInterfaceAsyncOperation, IActivateAudioInterfaceCompletionHandler,
    IActivateAudioInterfaceCompletionHandler_Impl, IAudioCaptureClient, IAudioClient, AUDCLNT_BUFFERFLAGS_SILENT,
    AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
    AUDCLNT_STREAMFLAGS_LOOPBACK, AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, AUDIOCLIENT_ACTIVATION_PARAMS,
    AUDIOCLIENT_ACTIVATION_PARAMS_0, AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK, AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS,
    PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE, WAVEFORMATEX, WAVE_FORMAT_PCM,
};
use windows::Win32::System::Com::{CoInitializeEx, IAgileObject, IAgileObject_Impl, COINIT_MULTITHREADED};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Threading::{
    CreateEventW, OpenProcess, ProcessPowerThrottling, SetEvent, SetProcessInformation, WaitForSingleObject, PROCESS_POWER_THROTTLING_CURRENT_VERSION,
    PROCESS_POWER_THROTTLING_EXECUTION_SPEED, PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION, PROCESS_POWER_THROTTLING_STATE, PROCESS_SET_INFORMATION,
};
use windows::Win32::System::Variant::VT_BLOB;
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetForegroundWindow, GetWindowLongW, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible,
    GWL_EXSTYLE, WS_EX_TOOLWINDOW,
};

const SAMPLE_RATE: u32 = 48_000;
const CHANNELS: u16 = 2;
const BITS: u16 = 16;
const BLOCK_ALIGN: u16 = CHANNELS * BITS / 8;

/* ---------------- eventos no stderr ---------------- */

fn emit(event: &str, extra: &str) {
    let line = if extra.is_empty() {
        format!("{{\"event\":\"{event}\"}}\n")
    } else {
        format!("{{\"event\":\"{event}\",{extra}}}\n")
    };
    let _ = std::io::stderr().write_all(line.as_bytes());
}

fn emit_error(code: &str, message: &str) {
    emit("error", &format!("\"code\":\"{code}\",\"message\":{}", json_str(message)));
}

fn json_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/* ---------------- listagem de janelas ---------------- */

unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let list = &mut *(lparam.0 as *mut Vec<(usize, u32, String)>);
    if IsWindowVisible(hwnd).as_bool() {
        let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if ex & WS_EX_TOOLWINDOW.0 != 0 {
            return BOOL(1);
        }
    } else {
        // Programas minimizados na bandeja (Discord, Spotify...) escondem a janela principal.
        // Aceita só janelas escondidas de apps Chromium/Electron, que têm título de verdade.
        let mut cls = [0u16; 64];
        let n = GetClassNameW(hwnd, &mut cls);
        if String::from_utf16_lossy(&cls[..n.max(0) as usize]) != "Chrome_WidgetWin_1" {
            return BOOL(1);
        }
    }
    let len = GetWindowTextLengthW(hwnd);
    if len <= 0 {
        return BOOL(1);
    }
    let mut buf = vec![0u16; len as usize + 1];
    let n = GetWindowTextW(hwnd, &mut buf);
    let title = String::from_utf16_lossy(&buf[..n.max(0) as usize]);
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid != 0 && pid != std::process::id() {
        list.push((hwnd.0 as usize, pid, title));
    }
    BOOL(1)
}

fn list_windows() -> Vec<(usize, u32, String)> {
    let mut list: Vec<(usize, u32, String)> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(enum_cb), LPARAM(&mut list as *mut _ as isize));
    }
    list
}

fn pid_from_hwnd(hwnd: usize) -> u32 {
    let mut pid = 0u32;
    unsafe {
        GetWindowThreadProcessId(HWND(hwnd as *mut core::ffi::c_void), Some(&mut pid));
    }
    pid
}

/// Verifica se o processo existe sem abrir handle nele (snapshot do sistema).
fn process_exists(pid: u32) -> bool {
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return true; // na dúvida, não encerra
        };
        let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut found = false;
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                if entry.th32ProcessID == pid {
                    found = true;
                    break;
                }
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
        found
    }
}

/// Todos os processos (pid, pid do pai, exe) por snapshot, sem abrir handle em nenhum.
fn process_table() -> Vec<(u32, u32, String)> {
    let mut list = Vec::new();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return list;
        };
        let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
                list.push((entry.th32ProcessID, entry.th32ParentProcessID, String::from_utf16_lossy(&entry.szExeFile[..len])));
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }
    list
}

/// Nome do executável de cada processo (snapshot do sistema, sem abrir handle).
fn process_names() -> std::collections::HashMap<u32, String> {
    let mut map = std::collections::HashMap::new();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return map;
        };
        let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
                map.insert(entry.th32ProcessID, String::from_utf16_lossy(&entry.szExeFile[..len]));
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }
    map
}

/* ---------------- ativação assíncrona ---------------- */

#[implement(IActivateAudioInterfaceCompletionHandler, IAgileObject)]
struct Completion {
    event: HANDLE,
}

impl IActivateAudioInterfaceCompletionHandler_Impl for Completion_Impl {
    fn ActivateCompleted(&self, _op: Option<&IActivateAudioInterfaceAsyncOperation>) -> Result<()> {
        unsafe { SetEvent(self.event) }
    }
}
impl IAgileObject_Impl for Completion_Impl {}

/// PROPVARIANT com VT_BLOB, montado à mão (layout x64: vt + 3 reservados, depois BLOB{cbSize, pBlobData}).
#[repr(C)]
struct RawBlobVariant {
    vt: u16,
    r1: u16,
    r2: u16,
    r3: u16,
    cb_size: u32,
    p_blob: *mut u8,
}

fn activate(pid: u32) -> Result<IAudioClient> {
    unsafe {
        let mut params = AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
                ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                    TargetProcessId: pid,
                    ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
                },
            },
        };
        let raw = RawBlobVariant {
            vt: VT_BLOB.0,
            r1: 0,
            r2: 0,
            r3: 0,
            cb_size: std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
            p_blob: &mut params as *mut _ as *mut u8,
        };
        let pv = &raw as *const RawBlobVariant as *const PROPVARIANT;

        let event = CreateEventW(None, false, false, None)?;
        let handler: IActivateAudioInterfaceCompletionHandler = Completion { event }.into();
        let op: IActivateAudioInterfaceAsyncOperation =
            ActivateAudioInterfaceAsync(w!("VAD\\Process_Loopback"), &IAudioClient::IID, Some(pv), &handler)?;
        let wait = WaitForSingleObject(event, 5000);
        let _ = CloseHandle(event);
        if wait != WAIT_OBJECT_0 {
            return Err(windows::core::Error::new(HRESULT(0x8000_000Au32 as i32), "timeout na ativação"));
        }
        let mut hr = HRESULT(0);
        let mut unk: Option<IUnknown> = None;
        op.GetActivateResult(&mut hr, &mut unk)?;
        hr.ok()?;
        let unk = unk.ok_or_else(|| windows::core::Error::new(HRESULT(0x8000_4005u32 as i32), "sem interface"))?;
        unk.cast::<IAudioClient>()
    }
}

/* ---------------- captura ---------------- */

fn capture(pid: u32, stop: Arc<AtomicBool>) -> std::result::Result<&'static str, (String, String)> {
    let client = activate(pid).map_err(|e| ("ACTIVATION_FAILED".to_string(), e.message().to_string()))?;
    let fail = |e: windows::core::Error| ("ACTIVATION_FAILED".to_string(), e.message().to_string());

    unsafe {
        let fmt = WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_PCM as u16,
            nChannels: CHANNELS,
            nSamplesPerSec: SAMPLE_RATE,
            nAvgBytesPerSec: SAMPLE_RATE * BLOCK_ALIGN as u32,
            nBlockAlign: BLOCK_ALIGN,
            wBitsPerSample: BITS,
            cbSize: 0,
        };
        client
            .Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK
                    | AUDCLNT_STREAMFLAGS_EVENTCALLBACK
                    | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                    | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                200_000, // 20 ms (unidades de 100 ns)
                0,
                &fmt,
                None,
            )
            .map_err(fail)?;
        let event = CreateEventW(None, false, false, None).map_err(fail)?;
        client.SetEventHandle(event).map_err(fail)?;
        let cap: IAudioCaptureClient = client.GetService().map_err(fail)?;
        client.Start().map_err(fail)?;
        emit("started", "");

        let mut out = std::io::stdout().lock();
        let mut zeros: Vec<u8> = Vec::new();
        let mut last_check = Instant::now();
        let reason = loop {
            if stop.load(Ordering::Relaxed) {
                break "stdin-closed";
            }
            if last_check.elapsed() > Duration::from_secs(2) {
                last_check = Instant::now();
                if !process_exists(pid) {
                    emit("process-exited", "");
                    break "process-exited";
                }
            }
            let _ = WaitForSingleObject(event, 100);
            let mut broken = false;
            loop {
                let Ok(n) = cap.GetNextPacketSize() else { break };
                if n == 0 {
                    break;
                }
                let mut data: *mut u8 = std::ptr::null_mut();
                let mut frames = 0u32;
                let mut flags = 0u32;
                if cap.GetBuffer(&mut data, &mut frames, &mut flags, None, None).is_err() {
                    break;
                }
                let bytes = frames as usize * BLOCK_ALIGN as usize;
                let res = if flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32) != 0 || data.is_null() {
                    zeros.resize(bytes, 0);
                    out.write_all(&zeros[..bytes])
                } else {
                    out.write_all(std::slice::from_raw_parts(data, bytes))
                };
                let _ = cap.ReleaseBuffer(frames);
                if res.is_err() {
                    broken = true;
                    break;
                }
            }
            if broken || out.flush().is_err() {
                break "stdout-closed";
            }
        };
        let _ = client.Stop();
        let _ = CloseHandle(event);
        Ok(reason)
    }
}

/* ---------------- janela em primeiro plano ---------------- */

/// Escreve no stdout (uma linha JSON) sempre que a janela em primeiro plano muda.
/// Só lê o handle/título/PID da janela ativa (como a barra de tarefas faz). Encerra quando o stdin fecha.
fn watch_foreground() {
    let stop = Arc::new(AtomicBool::new(false));
    {
        let stop = stop.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 64];
            let mut stdin = std::io::stdin();
            while let Ok(n) = stdin.read(&mut buf) {
                if n == 0 {
                    break;
                }
            }
            stop.store(true, Ordering::Relaxed);
        });
    }
    let mut last: (usize, u32, String) = (usize::MAX, 0, String::new());
    let mut out = std::io::stdout();
    while !stop.load(Ordering::Relaxed) {
        unsafe {
            let hwnd = GetForegroundWindow();
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            let len = GetWindowTextLengthW(hwnd).max(0) as usize;
            let mut buf = vec![0u16; len + 1];
            let n = GetWindowTextW(hwnd, &mut buf).max(0) as usize;
            let title = String::from_utf16_lossy(&buf[..n]);
            let cur = (hwnd.0 as usize, pid, title);
            if cur != last {
                let line = format!("{{\"hwnd\":\"{}\",\"pid\":{},\"title\":{}}}\n", cur.0, cur.1, json_str(&cur.2));
                if out.write_all(line.as_bytes()).and_then(|_| out.flush()).is_err() {
                    break;
                }
                last = cur;
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

/* ---------------- relógio fino (só nos processos do próprio app) ---------------- */

/// Pede ao Windows 11 que não economize energia nestes processos: continua honrando o relógio
/// fino que o Chromium pede (com o app coberto pelo jogo, o Windows passava a acordar a captura
/// só a cada 15,625 ms e 30 FPS viravam 21–26) e não os põe em modo de eficiência.
/// O app passa somente os PIDs dos próprios processos (Electron); nunca o do jogo.
fn no_throttle(pids: &[u32]) -> Vec<String> {
    let state = PROCESS_POWER_THROTTLING_STATE {
        Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED | PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION,
        StateMask: 0, // 0 = nunca reduzir
    };
    pids.iter()
        .map(|&pid| {
            let ok = unsafe {
                match OpenProcess(PROCESS_SET_INFORMATION, false, pid) {
                    Ok(h) => {
                        let r = SetProcessInformation(
                            h,
                            ProcessPowerThrottling,
                            &state as *const _ as *const core::ffi::c_void,
                            std::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
                        );
                        let _ = CloseHandle(h);
                        r.is_ok()
                    }
                    Err(_) => false,
                }
            };
            format!("{{\"pid\":{pid},\"ok\":{ok}}}")
        })
        .collect()
}

/* ---------------- main ---------------- */

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let arg = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();

    if args.iter().any(|a| a == "--list-windows") {
        let list = list_windows();
        let names = process_names();
        let items: Vec<String> = list
            .iter()
            .map(|(h, p, t)| {
                let exe = names.get(p).map(String::as_str).unwrap_or("");
                format!("{{\"hwnd\":\"{h}\",\"pid\":{p},\"exe\":{},\"title\":{}}}", json_str(exe), json_str(t))
            })
            .collect();
        println!("[{}]", items.join(","));
        return;
    }

    // Programas sem janela visível (ex.: Discord minimizado na bandeja) são achados pelo processo.
    if args.iter().any(|a| a == "--list-processes") {
        let items: Vec<String> = process_table()
            .iter()
            .map(|(p, pp, exe)| format!("{{\"pid\":{p},\"ppid\":{pp},\"exe\":{}}}", json_str(exe)))
            .collect();
        println!("[{}]", items.join(","));
        return;
    }

    if let Some(i) = args.iter().position(|a| a == "--no-throttle") {
        let pids: Vec<u32> = args[i + 1..].iter().filter_map(|a| a.parse::<u32>().ok()).filter(|&p| p != 0).take(64).collect();
        println!("[{}]", no_throttle(&pids).join(","));
        return;
    }

    if args.iter().any(|a| a == "--watch-foreground") {
        watch_foreground();
        return;
    }

    let pid = if let Some(h) = arg("--hwnd") {
        match h.parse::<usize>() {
            Ok(h) => pid_from_hwnd(h),
            Err(_) => 0,
        }
    } else if let Some(p) = arg("--pid") {
        p.parse::<u32>().unwrap_or(0)
    } else {
        eprintln!(
            "uso: audio-helper --list-windows | --list-processes | --no-throttle <PID>... | --watch-foreground | --hwnd <HWND> | --pid <PID>"
        );
        std::process::exit(2);
    };

    if pid == 0 || !process_exists(pid) {
        emit_error("PROCESS_NOT_FOUND", "processo não encontrado");
        std::process::exit(3);
    }

    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }

    // Encerra quando o app principal fecha o stdin (ou morre).
    let stop = Arc::new(AtomicBool::new(false));
    {
        let stop = stop.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 64];
            let mut stdin = std::io::stdin();
            loop {
                match stdin.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
            stop.store(true, Ordering::Relaxed);
        });
    }

    match capture(pid, stop) {
        Ok(_) => std::process::exit(0),
        Err((code, msg)) => {
            emit_error(&code, &msg);
            std::process::exit(4);
        }
    }
}
