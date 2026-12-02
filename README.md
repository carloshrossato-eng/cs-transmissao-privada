# CS Transmissão Privada

Transmite a janela do Counter-Strike 2 para **um** amigo, que assiste pelo navegador com um link privado. O vídeo vai direto do seu PC para o dele (P2P, WebRTC). Não há servidor hospedado: o app roda a sinalização em `127.0.0.1` e cria um link público temporário com um **Cloudflare Quick Tunnel**.

- Vídeo H.264 por **hardware** (NVENC/AMF/Quick Sync via Media Foundation); 1080p30 por padrão.
- Áudio **só do jogo** (Windows Process Loopback), desligado ao abrir. O Discord, o microfone e outros apps ficam de fora.
- Não injeta nada no jogo, não lê a memória dele e não grava nada.

## Usar

1. Instale `release/CS Transmissão Privada Setup 0.1.0.exe`, ou rode a versão portátil `release/CS Transmissão Privada 0.1.0.exe`.
2. No CS2, use o modo de vídeo **Tela cheia em janela**. Em tela cheia exclusiva a captura pode ficar preta.
3. No app, escolha a janela do CS2, ajuste a qualidade e, se quiser, ligue “Transmitir áudio do jogo”.
4. **Iniciar sessão**. Copie o link e mande para o amigo; ele abre no Chrome, Edge ou Firefox.
5. **Encerrar** derruba o link na hora.

Se a conexão direta falhar entre as duas redes (CGNAT, 4G, rede corporativa), configure um TURN em **Configurações → Rede**.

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

## Estrutura

| Pasta | O que é |
|---|---|
| `apps/sender` | App Electron: main (sinalização embutida, túnel, helper de áudio), preload, interface React |
| `apps/viewer` | Página do espectador (TypeScript puro), servida pelo próprio app |
| `apps/audio-helper` | Executável Rust: captura o áudio de um processo e escreve PCM no stdout |
| `packages/protocol` | Mensagens e validação (zod) |
| `packages/signaling` | Servidor HTTP + WebSocket embutível |
| `packages/tunnel` | Cloudflare Quick/nomeado, LAN |
| `packages/webrtc-core` | Codec, bitrate e estatísticas |
| `packages/ui-tokens` | Design system do projeto (variáveis CSS) |
| `scripts/bench` | Medição de FPS com PresentMon |

## Problemas comuns

- **O túnel não abre e o cloudflared fecha na hora:** se existir `%USERPROFILE%\.cloudflared\config.yml`, renomeie-o, porque Quick Tunnels não funcionam com ele.
- **Imagem preta:** use “Tela cheia em janela” no CS2 ou capture o monitor.
- **“Codificação por CPU”:** atualize o driver de vídeo ou use 720p30.
- **Logs:** ficam em `%APPDATA%\cs-transmissao-privada\app.log`, sem tokens nem links completos.
