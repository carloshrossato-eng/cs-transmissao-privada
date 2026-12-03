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
| 14 | `degradationPreference: 'maintain-framerate-and-resolution'` (antes: `balanced`, e antes `maintain-resolution`), com recuo automático para `maintain-framerate`/`balanced` se o navegador recusar | O envio vai por loopback até o repetidor: a "rede" que o navegador via não era a do espectador, e adaptar só fazia resolução/FPS oscilarem (o quality scaler do H.264 derruba a resolução em cena rápida e força quadro-chave). Aceito pelo Electron 45 (log `codificador-adaptacao`, 2026-12-02) |
| 15 | `jitterBufferTarget = 150` ms no espectador (vídeo e áudio) | Com 0 cada perda virava travadinha; com ~0,15 s de folga o reenvio (NACK) chega antes da hora de mostrar o quadro. Custa ~0,15 s de atraso |
| 16 | Taxa por preset: 720p30 5 · 720p60 8 · 1080p30 10 · 1080p60 16 Mbps, sempre a do preset (o valor salvo é ignorado) | H.264 Baseline (o que a placa usa no Chromium) é ~15% menos eficiente que o High; ~0,13–0,15 bit/pixel/quadro evita blocos nas viradas do CS. Um valor antigo salvo (6000 em 1080p30) deixava a imagem pior sem aparecer na tela |
| 17 | Validação do header Host (anti DNS rebinding), CSP com `connect-src` só para o próprio host, COOP/CORP/Permissions-Policy | Endurecimento da página e da sinalização expostas pelo túnel |
| 18 | IPC aceito só do frame principal `app://bundle`; permissões só para a nossa janela; sem webview/download | Defesa em profundidade no Electron |
| 19 | Electron fuses: RunAsNode, NODE_OPTIONS e `--inspect` desligados; OnlyLoadAppFromAsar ligado | Impede usar o executável para rodar código arbitrário |
| 20 | Opção "Ocultar meu IP" (`iceTransportPolicy: relay`) quando há TURN | Em P2P o espectador vê o IP do transmissor; com TURN dá para esconder |
| 21 | zod 4.6.7 (corrige GHSA-mrhx-c7xc-m3w5) e ferramentas atualizadas | `npm audit --omit=dev`: 0 vulnerabilidades. Restam 7 alertas só no ferramental de build (tar/minimatch do electron-builder), que não vão no app |
| 22 | Processos do caminho do vídeo em prioridade **acima do normal**: principal (repetidor), GPU (captura + codificador), janela (envio WebRTC) e serviços de rede/áudio/captura; túnel e o resto abaixo do normal | Medido em 2026-12-02: com tudo "abaixo do normal", a captura entregava 14–22 FPS (de 30) com o PC ocupado. O repetidor (que copia cada pacote) também estava abaixo do normal e podia engasgar com o CS2 pesado. Juntos usam ~2% de um núcleo. Os helpers de áudio passam a nascer "normal" (no Windows herdavam "abaixo do normal"). Falta confirmar em partida de CS2 (`capturaFps` na linha `perf`) |
| 23 | Log em `logs/<ano-mês-dia>/<hora>.log`, escrita assíncrona, 30 dias | Um arquivo por abertura do app, fácil de achar e mandar; sem escrita síncrona no processo que repassa o vídeo |
| 24 | Taxa do codificador fixa: `x-google-min-bitrate` = taxa escolhida e entrada (loopback) **sem transport-cc/abs-send-time** | Medido em 2026-12-02 no app real: com TWCC o alvo ficava preso em 4864 kbps com 6000 escolhidos (retorno do werift em JS parecia congestionamento) e os 2 primeiros segundos saíam a 7–10 FPS. Sem TWCC: 6000 cravados e 30 FPS desde o início. Com os espectadores o TWCC continua |
| 25 | Quadro-chave sob pedido no máximo 1 por segundo (antes 2) | Cada quadro-chave é 5–10× maior e vai para todos: um espectador com rede ruim pedindo vários seguidos fazia a imagem de todos engasgar |
| 26 | Controle de taxa pela rede dos espectadores (`BitrateGovernor`): perda ≥ 5% ou RTT +150 ms em 2 leituras seguidas → teto ×0,75 (a partir do que sai), piso 30%; 10 s limpos → sobe 10% a cada 3 s | O repetidor não adapta nada (`bandwidthEstimator: 'none'`): se o upload não aguentava a taxa do preset, tudo travava. Testado no app real com 15% de perda simulada: teto abaixo do que a imagem pedia e o codificador da placa manteve 29,3 FPS e a resolução (só a nitidez cede). No codificador por software (OpenH264), apertar a taxa faz pular quadros |
| 27 | Opus continua em ~128 kbps (sem `maxaveragebitrate`) | Medido: o Chrome já envia ~128 kbps de carga útil com o limite de 128 kbps da faixa |
| 28 | Perda simulada para testes (`testViewerLossPct`, `DEV_VIEWER_LOSS` só fora do empacotado) | O `debug.outboundPacketLoss` do werift 0.29 é invertido (descarta quando `perda/100 < random`): o repetidor converte |
