# Decisões

| # | Decisão | Motivo |
|---|---|---|
| 1 | Electron 45, com captura e encoder do Chromium | Usa Windows Graphics Capture e Media Foundation. Validado em 2026-12-01 numa RTX 5060 Ti: `MediaFoundationVideoEncodeAccelerator (NVIDIA H.264 Encoder MFT)`, `powerEfficientEncoder` = hardware |
| 2 | Flags `AllowWgcScreenCapturer,AllowWgcWindowCapturer,AllowWgcZeroHz`; `disable-features=CalculateNativeWinOcclusion`; sem throttling em segundo plano | Captura por WGC e transmissão contínua com a janela minimizada |
| 3 | O host fala com a sinalização **por IPC**, não por WebSocket | O `hostToken` nunca circula pela rede, e o túnel só expõe o lado do espectador |
| 4 | `node:http` + `ws` em vez de Fastify | Poucas rotas; empacota com esbuild sem dependências dinâmicas |
| 5 | npm workspaces implícitos (um `package.json`), sem pnpm | Menos ferramentas para instalar; os pacotes são código-fonte resolvido por alias |
| 6 | Helper de áudio em Rust com crate `windows` 0.58 | O 0.61 exige `dlltool` no toolchain GNU; o 0.58 usa import libs prontas |
| 7 | PCM s16le em vez de float32 entre helper e app | Metade da banda no pipe, com qualidade igual para Opus 128 kbps |
| 8 | Vida do processo do jogo checada por snapshot Toolhelp | Não abre handle no `cs2.exe` (regra anti-cheat) |
| 9 | Reconexão do espectador com `resumeKey` | Permite reconectar o mesmo espectador sem liberar a vaga para outra pessoa |
| 10 | Opus estéreo pedido na resposta SDP do espectador (`stereo=1`) | O Chrome só envia estéreo quando o receptor anuncia |
| 11 | `win.signAndEditExecutable=false` no electron-builder | Sem privilégio de symlink, a extração do winCodeSign falha; o executável sai sem ícone próprio nem assinatura |
| 12 | Órfãos do cloudflared: PID gravado em `userData/cloudflared.pid` e limpeza ao abrir o app | Node não tem Job Object nativo; só mata o PID se o processo ainda se chamar `cloudflared` |
| 13 | Design system próprio em `packages/ui-tokens` | Projeto pessoal, fora do padrão da empresa |
| 14 | `degradationPreference: 'balanced'` (antes: `maintain-resolution`) | Em rede apertada, reduzir só o FPS deixava o jogo "travando"; balanced fica mais liso |
| 15 | Sem `jitterBufferTarget = 0` no espectador | Forçar zero causava microtravadas; o buffer adaptativo do navegador é mais liso |
| 16 | `x-google-start-bitrate=3000` na resposta SDP; 1080p30 a 8 Mbps | A imagem fica nítida logo no começo e aguenta o movimento rápido do CS |
| 17 | Validação do header Host (anti DNS rebinding), CSP com `connect-src` só para o próprio host, COOP/CORP/Permissions-Policy | Endurecimento da página e da sinalização expostas pelo túnel |
| 18 | IPC aceito só do frame principal `app://bundle`; permissões só para a nossa janela; sem webview/download | Defesa em profundidade no Electron |
| 19 | Electron fuses: RunAsNode, NODE_OPTIONS e `--inspect` desligados; OnlyLoadAppFromAsar ligado | Impede usar o executável para rodar código arbitrário |
| 20 | Opção "Ocultar meu IP" (`iceTransportPolicy: relay`) quando há TURN | Em P2P o espectador vê o IP do transmissor; com TURN dá para esconder |
| 21 | zod 4.6.7 (corrige GHSA-mrhx-c7xc-m3w5) e ferramentas atualizadas | `npm audit --omit=dev`: 0 vulnerabilidades. Restam 7 alertas só no ferramental de build (tar/minimatch do electron-builder), que não vão no app |
| 22 | Processo de GPU do app em prioridade **acima do normal** (janela normal, resto abaixo) | Medido em 2026-12-02: com tudo "abaixo do normal", a captura entregava 14–22 FPS (de 30) com o PC ocupado; ela sozinha, fora do app, dá 30/30 e 60/60. A prioridade do processo pesa na fila da GPU, e o processo de GPU usa ~0,3% de CPU. Ainda falta confirmar em partida de CS2 (comparar `capturaFps` na linha `perf`) |
| 23 | Log em `logs/<ano-mês-dia>/<hora>.log`, escrita assíncrona, 30 dias | Um arquivo por abertura do app, fácil de achar e mandar; sem escrita síncrona no processo que repassa o vídeo |
