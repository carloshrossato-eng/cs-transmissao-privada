# Testes manuais (Windows)

Situação em 2026-12-03: ✅ passou · ⏳ pendente · ⚠️ observação

| # | Teste | Esperado | Situação |
|---|---|---|---|
| M1 | CS2 em borderless → **Monitor** + **Só o jogo** → amigo em outra rede assiste | 1080p30, espectador “Ao vivo” | ⏳ (validado só com janela de teste, na mesma máquina) |
| M2 | CS2 em tela cheia exclusiva | Aviso de imagem preta | ⏳ |
| M3 | Pausar/retomar | Espectador mostra “Pausado” e volta | ✅ e2e (protocolo); ⏳ no app |
| M4 | Derrubar a rede do espectador por 5 s / 40 s | Reconecta / mostra erro com “Tentar novamente” | ⏳ |
| M5 | Encerrar → reabrir o link | “Encerrada” → “Link inválido ou expirado” | ✅ e2e + smoke (túnel real) |
| M6 | Ligar/desligar o áudio do jogo | Som em sincronia; silêncio ao desligar | ✅ smoke: tom de 0,03 na origem chega com pico de 0,0302 no espectador · ⏳ sincronia com o CS2 |
| M6c | Chaves de áudio: Jogo Sim, Discord Sim em call, microfone Não | Espectador vê as faixas "Counter-Strike 2" e "Discord" e ouve as duas; ao lado de cada chave aparece "Transmitindo" | ⏳ · ✅ captura por processo (CS2 com som, Discord a 48 kHz) em 2026-12-03 |
| M6b | Discord em chamada + música + áudio do jogo ligado | Só o jogo chega ao espectador | ✅ isolamento por processo (`scripts/test-audio-helper.mjs`) |
| M7 | Rede sem P2P + TURN configurado | Conecta como “Retransmitida (TURN)” | ⏳ |
| M8 | Fechar o CS2 durante a transmissão | App avisa que o programa foi fechado e o áudio dele parou; com **Só o jogo**, o espectador vê “Fora do jogo” | ⏳ |
| M9 | Benchmark PresentMon (baseline × 1080p30 × 1080p50) | Queda ≤ 5% em 1080p30 | ⏳ (`scripts/bench/run-bench.ps1`) |
| M10 | Process Explorer: handles e DLLs do `cs2.exe` | Nenhum handle do app/helper, nenhuma DLL nossa | ⏳ (por construção: só `GetWindowThreadProcessId` + Toolhelp) |
| M11 | Chrome, Edge, Firefox | Toca nos três | ✅ Chrome · ⏳ Edge/Firefox |
| M12 | App novo, sem configuração → link `trycloudflare.com` | Espectador ao vivo | ✅ smoke: link em ~19 s, espectador ao vivo em 3–4 s |
| M13 | Encerrar e fechar o app | Nenhum `cloudflared.exe` sobra | ✅ smoke |
| M14 | `netstat -ano` durante a sessão | Porta só em `127.0.0.1` | ✅ por teste unitário; ⏳ netstat |

**Cuidado:** `scripts/smoke-app.mjs` abre janelas visíveis e rouba o foco. Com o CS2 em tela cheia, isso minimiza o jogo. Rode com o jogo fechado ou em janela.
