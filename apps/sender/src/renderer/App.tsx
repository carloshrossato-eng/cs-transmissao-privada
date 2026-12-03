import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Check, Copy, FileText, Gamepad2, Headphones, Info, Mic, Monitor, Pause, Play, Plus, RefreshCw, Settings as SettingsIcon, Square, Users, X } from 'lucide-react';
import { DEFAULT_PRESET, MAX_AUDIO_TRACKS, VIDEO_PRESETS, type PresetId } from '@cs/protocol';
import type { AudioWindow, Settings, SettingsView, SourceInfo } from '../shared/api';
import { Broadcaster, GAME_TITLE_RE, MIC, type Phase, type Snapshot } from './broadcaster';
import { SettingsDialog } from './SettingsDialog';

const PHASE: Record<Phase, { text: string; cls: string }> = {
  idle: { text: 'Parado', cls: '' },
  starting: { text: 'Abrindo link…', cls: 'badge-warn' },
  waiting: { text: 'Aguardando', cls: 'badge-warn' },
  live: { text: 'Ao vivo', cls: 'badge-live' },
  error: { text: 'Erro', cls: 'badge-danger' },
};
/** Nome curto de um programa a partir do título da janela. */
const shortName = (title: string) =>
  GAME_TITLE_RE.test(title) ? 'Counter-Strike 2' : title.split(/ [-–—|] /).pop()!.trim().slice(0, 40) || title.slice(0, 40);

/** Programas com chave própria: não se repetem em "Outros programas" (nomes de FRIENDLY no main). */
const OWN_SWITCH_TITLES = new Set(['Counter-Strike 2', 'Discord']);

interface AudioStatus {
  tone: 'off' | 'warn' | 'ready' | 'live';
  text: string;
}

/** Uma fonte de áudio: nome, chave Sim/Não e o que está acontecendo agora. */
function AudioRow(p: {
  icon: React.ReactNode;
  title: string;
  on: boolean;
  disabled?: boolean;
  onChange: (on: boolean) => void;
  status: AudioStatus;
  note?: string;
}) {
  return (
    <div className={`audio-row${p.on ? ' is-on' : ''}`}>
      <span className="audio-icon" aria-hidden>
        {p.icon}
      </span>
      <div className="audio-text">
        <span className="audio-title">{p.title}</span>
        <span className={`audio-status tone-${p.status.tone}`}>
          <span className="audio-dot" aria-hidden />
          {p.status.text}
        </span>
        {p.note && <span className="audio-note">{p.note}</span>}
      </div>
      <label className="switch switch-yesno">
        <span className="yesno" aria-hidden>
          {p.on ? 'Sim' : 'Não'}
        </span>
        <input type="checkbox" checked={p.on} disabled={p.disabled} onChange={(e) => p.onChange(e.target.checked)} aria-label={p.title} />
        <span className="switch-ui" aria-hidden />
      </label>
    </div>
  );
}

export function App() {
  const bc = useMemo(() => new Broadcaster(), []);
  const [snap, setSnap] = useState<Snapshot>(bc.state);
  const [sources, setSources] = useState<SourceInfo[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [audioSupported, setAudioSupported] = useState(true);
  const [audioWindows, setAudioWindows] = useState<AudioWindow[]>([]);
  /** Programas que mandam áudio (começa vazio: áudio desligado ao abrir). */
  const [audioPick, setAudioPick] = useState<string[]>([]);
  const [copied, setCopied] = useState(false);

  useEffect(() => bc.subscribe(setSnap), [bc]);
  useEffect(() => () => bc.dispose(), [bc]);

  const refreshSources = useCallback(async () => {
    const list = await window.api.listSources();
    setSources(list);
    setSelected((cur) => {
      if (cur && list.some((s) => s.id === cur)) return cur;
      // sem janela do jogo (CS2 protegido pelo anti-cheat): usa o monitor
      return list.find((s) => s.isGame)?.id ?? list.find((s) => s.kind === 'screen')?.id ?? null;
    });
  }, []);

  const refreshAudio = useCallback(async () => {
    const list = await window.api.listAudioWindows();
    list.sort((a, b) => Number(GAME_TITLE_RE.test(b.title)) - Number(GAME_TITLE_RE.test(a.title)));
    setAudioWindows(list);
    setAudioPick((cur) => cur.filter((h) => list.some((w) => w.hwnd === h)));
  }, []);

  useEffect(() => {
    void refreshSources();
    void window.api.getSettings().then((s) => {
      setSettings(s);
      bc.setGameOnly(s.gameOnly);
    });
    void window.api.appInfo().then((i) => {
      setAudioSupported(i.audioSupported);
      if (i.audioSupported) void refreshAudio();
    });
  }, [refreshSources, refreshAudio, bc]);

  useEffect(() => {
    if (selected) void window.api.selectSource(selected);
  }, [selected]);

  // jogo e Discord ficam fora da lista "Outros programas" (têm chave própria).
  // Memorizado: uma lista nova a cada desenho fazia o efeito do áudio (abaixo) rodar sempre.
  const allAudio = useMemo(() => audioWindows.filter((w) => !OWN_SWITCH_TITLES.has(w.title)), [audioWindows]);
  const sendMic = settings?.sendMic ?? false;
  const sendGame = settings?.sendGameAudio ?? false;
  const sendDiscord = settings?.sendDiscordAudio ?? false;
  /** Cada chave ligada reserva uma das 4 faixas de áudio (mesmo com o programa ainda fechado). */
  const maxPrograms = MAX_AUDIO_TRACKS - [sendGame, sendDiscord, sendMic].filter(Boolean).length;

  // Processo do jogo / do Discord: procurado de novo a cada 4 s enquanto a chave estiver ligada,
  // para entrar sozinho quando o programa abrir (e trocar de processo se ele reiniciar).
  const [gameId, setGameId] = useState<string | null>(null);
  const [discordId, setDiscordId] = useState<string | null>(null);
  useEffect(() => {
    // chave desligada: esquece o processo (ao religar, procura de novo)
    if (!sendGame) setGameId(null);
    if (!sendDiscord) setDiscordId(null);
    if (!audioSupported || (!sendGame && !sendDiscord)) return;
    let alive = true;
    const look = async () => {
      const [g, d] = await Promise.all([
        sendGame ? window.api.findAudioApp('game') : Promise.resolve(null),
        sendDiscord ? window.api.findAudioApp('discord') : Promise.resolve(null),
      ]);
      if (!alive) return;
      setGameId(g);
      setDiscordId(d);
    };
    void look();
    const t = window.setInterval(() => void look(), 4000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [audioSupported, sendGame, sendDiscord]);

  useEffect(() => {
    bc.setAudioSelection([
      ...(sendGame && gameId ? [{ hwnd: gameId, name: 'Counter-Strike 2' }] : []),
      ...(sendDiscord && discordId ? [{ hwnd: discordId, name: 'Discord' }] : []),
      ...(sendMic ? [{ hwnd: MIC, name: 'Microfone' }] : []),
      ...audioPick.slice(0, maxPrograms).flatMap((h) => {
        const w = allAudio.find((x) => x.hwnd === h);
        return w ? [{ hwnd: h, name: shortName(w.title) }] : [];
      }),
    ]);
  }, [audioPick, allAudio, sendGame, gameId, sendDiscord, discordId, sendMic, maxPrograms, bc]);

  /** Salva uma preferência e já usa a resposta (o processo principal confere os valores). */
  async function saveSettings(patch: Partial<Settings>): Promise<SettingsView> {
    const next = await window.api.saveSettings(patch);
    setSettings(next);
    return next;
  }

  const active = snap.phase !== 'idle' && snap.phase !== 'error';

  /** O que a chave está fazendo agora, em palavras. `id`: processo achado (null = programa fechado). */
  function statusOf(on: boolean, id: string | null, closedText: string): AudioStatus {
    if (!on) return { tone: 'off', text: 'Não vai na transmissão' };
    if (!id) return { tone: 'warn', text: closedText };
    if (!active) return { tone: 'ready', text: 'Pronto · vai junto quando você iniciar' };
    if (snap.paused) return { tone: 'warn', text: 'Transmissão pausada' };
    const slot = snap.audio.find((s) => s.hwnd === id);
    if (!slot) return { tone: 'warn', text: 'Não conectou · veja o aviso abaixo' };
    if (slot.state === 'starting') return { tone: 'ready', text: 'Ligando…' };
    return { tone: 'live', text: 'Transmitindo' };
  }
  const preset = settings?.presetId ?? DEFAULT_PRESET;
  const stats = snap.stats;

  async function choosePreset(id: PresetId) {
    // o mesmo de novo: nada a fazer (antes voltava o ritmo da captura ao início e sumia o aviso de taxa)
    if (id === preset) return;
    // a taxa segue o preset (o processo principal salva a dele)
    const next = await saveSettings({ presetId: id });
    if (active) await bc.setPreset(next.presetId);
  }

  async function copyLink() {
    if (!snap.viewerUrl) return;
    await window.api.copyText(snap.viewerUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  const phase =
    snap.paused && active
      ? { text: 'Pausado', cls: 'badge-warn' }
      : snap.away && active
        ? { text: 'Fora do jogo', cls: 'badge-warn' }
        : PHASE[snap.phase];

  async function toggleGameOnly(on: boolean) {
    const next = await saveSettings({ gameOnly: on });
    bc.setGameOnly(next.gameOnly);
  }
  const available = allAudio.filter((w) => !audioPick.includes(w.hwnd));

  return (
    <div className="app">
      <header className="header">
        <div className="brand">
          <span className={`brand-mark${active && !snap.paused ? ' on' : ''}`} aria-hidden />
          CS Transmissão
        </div>
        <div className="header-right">
          {active && (
            <span className="badge" title="Espectadores">
              <Users size={14} /> {snap.viewers.length}/{snap.maxViewers}
            </span>
          )}
          <span className={`badge ${phase.cls}`}>{phase.text}</span>
          <button className="btn btn-icon" onClick={() => void window.api.openLogs()} aria-label="Abrir pasta de logs" title="Logs (abre a pasta)">
            <FileText size={18} />
          </button>
          <button className="btn btn-icon" onClick={() => setShowSettings(true)} aria-label="Configurações" title="Configurações">
            <SettingsIcon size={18} />
          </button>
        </div>
      </header>

      <main className="layout">
        {/* Fonte */}
        <section className="card sources-card">
          <div className="card-head">
            <h2>Fonte</h2>
            <button className="btn btn-icon" onClick={refreshSources} disabled={active} title="Atualizar" aria-label="Atualizar">
              <RefreshCw size={16} />
            </button>
          </div>
          <label className="switch">
            <input type="checkbox" checked={settings?.gameOnly ?? true} onChange={(e) => void toggleGameOnly(e.target.checked)} />
            <span className="switch-ui" aria-hidden />
            <span>Só o jogo</span>
          </label>
          <p className="hint">
            <Info size={14} />{' '}
            {settings?.gameOnly ?? true
              ? 'A imagem só vai quando o CS2 está na tela. Deu alt-tab, os amigos veem “Fora do jogo” — nada da sua área de trabalho.'
              : 'Tudo o que aparecer na fonte escolhida é transmitido.'}
          </p>
          <div className="sources" role="listbox" aria-label="Fontes de captura">
            {sources.map((s) => (
              <button
                key={s.id}
                role="option"
                aria-selected={s.id === selected}
                className={`source${s.id === selected ? ' selected' : ''}`}
                onClick={() => setSelected(s.id)}
                disabled={active}
                title={s.name}
              >
                <div className="thumb">{s.thumbnail ? <img src={s.thumbnail} alt="" /> : <Monitor size={24} />}</div>
                <span className="source-name">{s.kind === 'screen' ? 'Monitor' : s.name}</span>
              </button>
            ))}
          </div>
        </section>

        {/* Transmissão */}
        <section className="card side">
          <div className="field">
            <span className="label">Qualidade</span>
            <div className="segmented" role="radiogroup">
              {(Object.keys(VIDEO_PRESETS) as PresetId[]).map((id) => (
                <button key={id} role="radio" aria-checked={preset === id} className={preset === id ? 'on' : ''} onClick={() => choosePreset(id)}>
                  {VIDEO_PRESETS[id].label}
                </button>
              ))}
            </div>
          </div>

          <div className="field">
            <span className="label">Áudio na transmissão</span>
            {!audioSupported && <div className="alert alert-warn">Componente de áudio ausente — reinstale o app.</div>}
            <div className="audio-list">
              <AudioRow
                icon={<Gamepad2 size={18} />}
                title="Áudio do jogo"
                on={sendGame}
                disabled={!audioSupported}
                onChange={(v) => void saveSettings({ sendGameAudio: v })}
                status={statusOf(sendGame, gameId, 'O CS2 não está aberto · entra sozinho quando abrir')}
              />
              <AudioRow
                icon={<Headphones size={18} />}
                title="Áudio do Discord"
                on={sendDiscord}
                disabled={!audioSupported}
                onChange={(v) => void saveSettings({ sendDiscordAudio: v })}
                status={statusOf(sendDiscord, discordId, 'O Discord não está aberto · entra sozinho quando abrir')}
                note={sendDiscord ? 'Quem assiste ouve a sua call. Se ele estiver na mesma call, vai ouvir eco.' : undefined}
              />
              <AudioRow
                icon={<Mic size={18} />}
                title="Meu microfone"
                on={sendMic}
                onChange={(v) => void saveSettings({ sendMic: v })}
                status={statusOf(sendMic, MIC, '')}
              />
            </div>
            <span className="label label-sub">Outros programas</span>
            <div className="chips">
              {audioPick.map((h) => {
                const w = allAudio.find((x) => x.hwnd === h);
                const slot = snap.audio.find((s) => s.hwnd === h);
                return (
                  <span key={h} className={`chip${slot?.state === 'on' ? ' on' : ''}`} title={w?.title}>
                    {w ? shortName(w.title) : '—'}
                    <button className="icon-plain" aria-label="Remover" onClick={() => setAudioPick((c) => c.filter((x) => x !== h))}>
                      <X size={12} />
                    </button>
                  </span>
                );
              })}
              {audioSupported && audioPick.length < maxPrograms && (
                <label className="chip chip-add">
                  <Plus size={12} />
                  <select
                    value=""
                    onFocus={() => void refreshAudio()}
                    onChange={(e) => e.target.value && setAudioPick((c) => [...c, e.target.value])}
                    aria-label="Adicionar áudio de um programa"
                  >
                    <option value="">{audioPick.length ? 'Adicionar' : 'Adicionar o som de outro programa'}</option>
                    {available.map((w) => (
                      <option key={w.hwnd} value={w.hwnd}>
                        {shortName(w.title)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          </div>

          <div className="actions">
            {!active ? (
              <button className="btn btn-primary grow" disabled={!selected} onClick={() => void bc.start(preset)}>
                <Play size={16} /> Iniciar
              </button>
            ) : (
              <>
                {snap.paused ? (
                  <button className="btn grow" onClick={() => void bc.resume()}>
                    <Play size={16} /> Retomar
                  </button>
                ) : (
                  <button className="btn grow" onClick={() => void bc.pause()} disabled={snap.phase === 'starting'}>
                    <Pause size={16} /> Pausar
                  </button>
                )}
                <button className="btn btn-danger grow" onClick={() => void bc.stop()}>
                  <Square size={16} /> {snap.phase === 'starting' ? 'Cancelar' : 'Encerrar'}
                </button>
              </>
            )}
          </div>

          {snap.viewerUrl && (
            <div className="link-row">
              <input className="link mono" readOnly value={snap.viewerUrl} onFocus={(e) => e.target.select()} aria-label="Link" />
              <button className="btn btn-primary" onClick={copyLink} aria-label="Copiar link">
                {copied ? <Check size={16} /> : <Copy size={16} />}
              </button>
            </div>
          )}
          {snap.linkChanged && <p className="hint warn-text">O link mudou — envie de novo.</p>}

          {active && snap.viewers.length > 0 && (
            <ul className="viewers">
              {snap.viewers.map((v) => (
                <li key={v.id}>
                  <span className={`dot ${v.state === 'live' ? 'ok' : 'warn'}`} />
                  {v.label}
                  <span className="muted">{v.state === 'live' ? 'assistindo' : v.state === 'connecting' ? 'conectando…' : v.state === 'unstable' ? 'instável' : 'reconectando…'}</span>
                </li>
              ))}
            </ul>
          )}
          {active && stats && (
            <p className="hint mono">
              {stats.width}×{stats.height} · {stats.fps} fps · {snap.hardwareEncoder === false ? 'CPU' : 'GPU'}
            </p>
          )}

          {snap.error && <div className="alert alert-danger">{snap.error}</div>}
          {snap.notices.map((n) => (
            <div key={n.id} className={`alert alert-${n.kind === 'danger' ? 'danger' : n.kind === 'warn' ? 'warn' : 'info'}`}>
              {n.kind === 'info' ? <Info size={16} /> : <AlertTriangle size={16} />}
              <span className="grow">{n.text}</span>
              <button className="icon-plain" aria-label="Dispensar" onClick={() => bc.dismiss(n.id)}>
                <X size={14} />
              </button>
            </div>
          ))}
        </section>
      </main>

      {showSettings && settings && (
        <SettingsDialog
          initial={settings}
          locked={active}
          onClose={() => setShowSettings(false)}
          onSaved={(s) => {
            setSettings(s);
            setShowSettings(false);
          }}
        />
      )}
    </div>
  );
}
