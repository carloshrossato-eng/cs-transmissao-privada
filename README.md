# CS Transmissão Privada

Transmite o Counter-Strike 2 para **até 5 amigos**, que assistem pelo navegador com um link privado. O vídeo vai direto do seu PC para cada um deles (P2P, WebRTC). Não há servidor hospedado: o app roda a sinalização em `127.0.0.1` e cria um link público temporário com um **Cloudflare Quick Tunnel**.

- Vídeo H.264 por **hardware** (NVENC/AMF/Quick Sync via Media Foundation); 1080p30 por padrão (também 1080p50, 720p30 e 720p50).
- Áudio por chaves: **Áudio do jogo**, **Áudio do Discord** e **Meu microfone** (Sim/Não). Cada um é capturado só do próprio programa (Windows Process Loopback): o que estiver em "Não" não vai, nem os outros apps.
- Não injeta nada no jogo, não lê a memória dele e não grava nada.

## Usar

1. Instale `release/Instalar_CS_Transmissao_Privada.exe`, ou rode a versão portátil `release/CS_Transmissao_Privada_Portatil.exe`.
2. No CS2, use o modo de vídeo **Tela cheia em janela**. Em tela cheia exclusiva a captura pode ficar preta.
3. No app, escolha o **Monitor** (a janela do CS2 não aparece, por causa do anti-cheat) com **Só o jogo** ligado, ajuste a qualidade e, em **Áudio na transmissão**, deixe em **Sim** o que deve ir junto (jogo, Discord, microfone). Ao lado de cada um aparece se está transmitindo ou esperando o programa abrir.
4. **Iniciar**. Copie o link e mande para os amigos; eles abrem no Chrome, Edge ou Firefox.
5. **Encerrar** invalida o link na hora. O túnel da Cloudflare já sobe quando o app abre (o link sai na hora) e fecha sozinho após 30 min sem transmitir.

Se a conexão direta falhar entre as duas redes (CGNAT, 4G, rede corporativa), configure um TURN em **Configurações**, no quadro **TURN (opcional)**.

## Assistir na TV Box (Android)

O app `CS_Transmissao_TV.apk` transforma uma TV Box Android (7 ou mais novo) em mais um espectador:

1. Instale o APK na TV Box (pendrive ou app **Downloader**; permita "fontes desconhecidas" uma vez).
2. Abra **CS Transmissão TV**: aparece um QR code.
3. Escaneie com o celular (no **mesmo Wi-Fi**), cole o link da transmissão e toque em **Enviar para a TV**.
4. A TV abre em tela cheia, com som. **Voltar** no controle volta para o QR code; **Abrir a última transmissão** reconecta sem escanear de novo.

Se o link acabou de ser criado, a TV mostra "Abrindo a transmissão…" e tenta de novo sozinha até o endereço do Cloudflare existir (até 3 min).

**TV Box com navegador interno antigo** (WebView que não decodifica H.264 no WebRTC): a página percebe sozinha e recebe o vídeo por um canal de dados da mesma conexão, tocando num player de vídeo comum, que usa o decodificador de hardware da TV Box. O PC não codifica nada a mais: são os mesmos quadros H.264. Nesse modo a página guarda só ~0,15–0,35 s de folga (o caminho normal espera 1 s), então o atraso fica até menor, mas numa rede ruim a imagem pode engasgar um pouco mais; se ficar mais de 1,5 s para trás, ela pula para um quadro novo. O áudio continua igual.

## Desenvolver

Requisitos: Node.js 22+, Rust (`rustup`; o toolchain `stable-x86_64-pc-windows-gnu` funciona sem Visual Studio) e `cloudflared` (`winget install Cloudflare.cloudflared`).

```powershell
npm install
npm start            # compila tudo e abre o app
npm test             # testes unitários (protocolo, sinalização, túnel, WebRTC)
npm run e2e          # ponta a ponta no Chrome com vídeo sintético
npm run typecheck
npm run dist         # instalador NSIS + portátil em release/
node scripts/test-audio-helper.mjs   # isolamento do áudio por processo (toca um tom baixo)
node scripts/smoke-app.mjs           # app real + túnel real + espectador (abre janelas: não rode com o jogo em tela cheia)
```

App da TV (Java puro, sem Gradle/Android Studio): precisa de JDK 17 e do Android SDK (`platforms;android-34`, `build-tools;34.0.0`) na pasta `ANDROID_TOOLS` (padrão `E:\android-tools`, ver o topo de `scripts/build-tv.mjs`).

```powershell
npm run build:tv                          # gera release/CS_Transmissao_TV.apk (assinado)
node scripts/smoke-tv.mjs <código-da-TV>  # app real → link enviado à TV (emulador ou TV Box via adb)
```

A chave que assina o APK fica fora do repositório (`ANDROID_TOOLS\cs-tv.keystore`). Guarde-a: atualizar o app na TV exige a mesma chave (senão é preciso desinstalar antes).

## Estrutura

| Pasta | O que é |
|---|---|
| `apps/sender` | App Electron: main (sinalização embutida, repetidor com werift, túnel, helper de áudio), preload, interface React |
| `apps/viewer` | Página do espectador (TypeScript puro), servida pelo próprio app |
| `apps/tv` | App Android para TV Box: QR code, servidor local para o celular enviar o link, WebView com a página do espectador |
| `apps/audio-helper` | Executável Rust: captura o áudio de um programa (jogo, Discord ou outro) e escreve PCM no stdout; também lista os processos, avisa qual janela está na frente (para o **Só o jogo**) e pede ao Windows para não atrasar o relógio do app (`--no-throttle`) |
| `packages/protocol` | Mensagens e validação (zod) |
| `packages/signaling` | Servidor HTTP + WebSocket embutível |
| `packages/tunnel` | Cloudflare Quick/nomeado, LAN |
| `packages/webrtc-core` | Codec, bitrate e estatísticas |
| `packages/ui-tokens` | Design system do projeto (variáveis CSS) |
| `scripts/bench` | Medição de FPS com PresentMon |

## Problemas comuns

- **O túnel não abre e o cloudflared fecha na hora:** se existir `%USERPROFILE%\.cloudflared\config.yml`, renomeie-o, porque Quick Tunnels não funcionam com ele.
- **Imagem preta:** use “Tela cheia em janela” no CS2 (em tela cheia exclusiva o monitor pode sair preto).
- **“Codificação por CPU”:** atualize o driver de vídeo ou use 720p30.
- **Logs:** o botão **Logs** (ícone de documento no topo do app) abre a pasta. Ficam em `%APPDATA%\cs-transmissao-privada\logs\<ano-mês-dia>\<hora de abertura>.log`: um arquivo por abertura do app, guardados por 30 dias, sem tokens nem links completos. Durante a transmissão, a linha `perf` (a cada 10 s) mostra onde o FPS se perde (captura → codificador → rede); no fim sai um `resumo-transmissao`.
