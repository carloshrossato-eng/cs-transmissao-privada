# CS Transmissão Privada: como funciona

## O que é

Um app para Windows que transmite o Counter-Strike 2 ao vivo para **até 5 amigos**. Eles assistem pelo navegador, no PC ou no celular, por um link privado. Não instalam nada e não precisam de conta.

- Vídeo em **1080p a 30 FPS** (dá para mudar para 50 FPS ou 720p).
- Codificação pela **placa de vídeo** (NVENC na sua RTX).
- **Só o jogo:** a imagem só é enviada quando o CS2 está na tela. Se você der alt-tab, os amigos veem "Fora do jogo" e nada da sua área de trabalho.
- **Áudio por programa:** você escolhe de quais programas vai o som (até 4, ex.: só o CS2), e quem assiste escolhe o que ouvir e o volume de cada um.
- **Sem servidor contratado**, sem mensalidade e sem cadastro.

## Leveza (para não pesar no jogo)

- **Uma codificação só, na GPU, para todos os espectadores** (o repetidor copia os pacotes para cada um). Não há gravação extra rodando em segundo plano (o replay e os clipes foram removidos por pesarem demais).
- **Fora do jogo, nada é codificado:** com "Só o jogo", ao sair do CS o envio de vídeo para.
- **Prioridade no Windows:** as partes por onde cada quadro passa (captura e codificador na placa, o repetidor, o envio pela rede e o áudio) ficam "acima do normal". Juntas usam ~2% de um núcleo, então o CS2 não sente; mas com prioridade baixa elas perdiam a vez para o jogo e a transmissão pulava quadros ou engasgava. O túnel (que só leva a sinalização) fica "abaixo do normal".
- **App minimizado não redesenha a tela,** e as estatísticas são lidas a cada 2 s.
- **Cada espectador a mais não custa GPU, só upload:** até 5 (720p30), 7 (720p50), 10 (1080p30) ou 14 Mbps (1080p50) por espectador, em cena de muito movimento. Se o upload não der conta, a taxa cai sozinha (ver "Rede ruim").

## Por que capturar o monitor e não a janela do CS

O CS2 roda protegido pelo anti-cheat, e o Windows não deixa outros programas capturarem só a janela dele. Por isso o app captura o **monitor** e usa o modo **Só o jogo**: ele observa qual janela está em primeiro plano (como a barra de tarefas faz) e só envia imagem quando é o CS2. Com o jogo em **Tela cheia em janela**, o monitor mostra exatamente o jogo.
## Como é "hospedado"

Não existe servidor na internet rodando o app. Tudo roda no **seu PC**, e só um pedaço pequeno sai para a internet por um túnel temporário.

```
        SEU PC (Windows)                                    PC/CELULAR DO AMIGO
┌──────────────────────────────────┐                     ┌─────────────────────────┐
│ App CS Transmissão Privada       │                     │ Navegador               │
│                                  │                     │ (Chrome/Edge/Safari/    │
│  1. Captura a tela (WGC)         │   VÍDEO + ÁUDIO     │  Firefox)               │
│  2. Codifica na GPU (NVENC)      │ ══════════════════▶ │                         │
│  3. Captura só o áudio do CS2    │  direto, P2P,       │  Toca o vídeo           │
│                                  │  criptografado      │                         │
│  4. "Sinalização" local          │                     │                         │
│     (127.0.0.1, só no seu PC)    │                     │                         │
│              │                   │                     │                         │
│   cloudflared (túnel) ───────────┼──▶ Cloudflare ─────▶│  Abre o link e "se      │
│                                  │  (só a página e o   │  apresenta" ao seu PC   │
└──────────────────────────────────┘   aperto de mão)    └─────────────────────────┘
```

Existem dois caminhos.

**1. O túnel (Cloudflare Quick Tunnel)** leva só a página do espectador e a "sinalização", que são poucos KB.
- Ao clicar em *Iniciar*, o app abre um servidor minúsculo **dentro do seu PC**, que só escuta em `127.0.0.1`. Por isso nenhuma porta fica aberta no seu roteador ou firewall.
- O `cloudflared`, um programa oficial da Cloudflare que vem junto com o app, cria um endereço público aleatório, como `https://palavras-aleatorias.trycloudflare.com`. É gratuito e não precisa de conta.
- O link enviado ao amigo é esse endereço mais um código de sala secreto, por exemplo `…trycloudflare.com/r/Xy7…`.
- O túnel já começa a subir quando o app abre, então o link aparece na hora ao clicar em *Iniciar*. Depois de 30 min com o app aberto sem transmitir, o túnel fecha sozinho (e sobe de novo no próximo início).
- Ao clicar em *Encerrar*, a sala deixa de existir: o link (com o código secreto da sala) morre na hora. Cada sessão nova tem um código novo.
- Antes de mostrar o link, o app confere se ele já funciona perguntando direto ao DNS público da Cloudflare/Google. Assim o PC e o roteador não guardam um "esse endereço não existe" enquanto ele ainda está sendo criado, e a TV Box/celular da mesma rede abrem de primeira.

**2. O vídeo e o áudio vão direto do seu PC para o do amigo (P2P, via WebRTC).** Eles **não passam** pela Cloudflare nem por nenhum servidor, e vão criptografados (DTLS/SRTP).

- **Se a rede não deixar a conexão direta** (algumas operadoras de 4G, CGNAT ou rede corporativa), dá para configurar um **TURN**, um servidor que retransmite o vídeo, em *Configurações*, no quadro **TURN (opcional)**. É opcional; na maioria das redes de casa não precisa.

## O que acontece, passo a passo

1. Você abre o app e escolhe a fonte. Como o CS2 roda protegido pelo anti-cheat, a janela dele não aparece, e o app usa o **Monitor**, com **Só o jogo** ligado (já vem ligado). No CS2, use *Tela cheia em janela*.
2. *Iniciar*: o app sobe a sinalização local, cria uma sala com código aleatório de 128 bits e usa o túnel que já estava pronto: o link aparece na hora com o botão **Copiar** (~10–20 s se o túnel ainda estiver subindo).
3. O amigo abre o link. A página dele conversa com o seu app pelo túnel e combina a conexão direta (oferta/resposta WebRTC e candidatos de rede).
4. A conexão direta se forma e o vídeo começa, normalmente em 3–4 s.
5. Em **Áudio na transmissão**, cada chave em **Sim** (jogo, Discord, microfone) vira uma faixa de som separada. Um componente nativo (`audio-helper.exe`) usa um recurso do Windows que grava o som de **um programa só** (o `cs2.exe`, ou o Discord com a call) e manda junto com o vídeo. O resto do PC não vai. Com a chave ligada e o programa fechado, ele entra sozinho quando abrir. Quem assiste escolhe quais faixas ouvir.
6. *Pausar* para de capturar e o amigo vê "Pausado". *Encerrar* para a transmissão e invalida o link.

## Peças do sistema

| Peça | O que faz | Tecnologia |
|---|---|---|
| **App transmissor** | Interface, captura da tela, conexão com o espectador | Electron 45 + React + TypeScript |
| **Sinalização embutida** | Põe os dois lados em contato e serve a página do espectador | Node.js (`http` + WebSocket), só em `127.0.0.1` |
| **Túnel** | Dá um endereço público temporário | `cloudflared` (Cloudflare Quick Tunnel) |
| **Repetidor** | Recebe o vídeo codificado uma vez e copia para cada espectador, reenviando o que se perdeu | werift (WebRTC em Node.js), dentro do app |
| **Helper de áudio** | Captura o som de um programa só (CS2, Discord ou outro); também lista os processos, avisa qual janela está na frente (para o "Só o jogo") e pede ao Windows para não atrasar o relógio do app (`--no-throttle`) | Rust + WASAPI *Process Loopback* |
| **Página do espectador** | Player com volume, tela cheia, estados e estatísticas; adaptada para celular | TypeScript puro + WebRTC |
| **Codificador** | Comprime o vídeo na GPU | H.264 via Media Foundation (NVENC/AMF/Quick Sync) |

## Desempenho

- **Captura:** pelo Windows Graphics Capture, a forma oficial e eficiente do Windows.
- **Codificação na GPU:** no teste, `NVIDIA H.264 Encoder MFT` por hardware. O app avisa se cair na CPU.
- **Qualidade fixa:** a resolução e o FPS ficam sempre os do preset escolhido; o navegador não os reduz por conta própria. A taxa também começa e fica na do preset.
- **Rede ruim:** o app olha a rede de cada espectador e baixa **só a taxa** (resolução e FPS ficam) quando:
  - os pacotes começam a ficar presos na fila do modem (o atraso sobe 150 ms ou mais acima do normal, ou passa de 400 ms);
  - mais de 3% dos pacotes se perde de vez; ou
  - 20% ou mais precisa ser reenviado.

  A taxa não desce abaixo da **metade** da do preset quando o problema é perda, nem abaixo de **um quarto** quando é fila. Se baixar não ajudou e há outro espectador bem, o app volta à taxa de antes e tira da conta, por 2 min, quem está com a rede ruim: só ele trava, e quem tem rede boa continua vendo nítido. Enquanto a taxa estiver mais baixa, o app mostra um aviso. Quando a rede fica limpa por 10 s, a taxa volta aos poucos.
- **Espectador:** 1 s de folga na reprodução; o repetidor guarda 3 s para reenviar. Assim um pacote perdido pode ser pedido de novo várias vezes antes da hora de mostrar o quadro (sem travadinha).
- **Medir o impacto no FPS:** use `scripts\bench\run-bench.ps1` com o PresentMon. A meta é perder até 5% de FPS.

## Segurança e privacidade

- **Não mexe no jogo:** não injeta nada, não lê memória e não abre o processo do CS2. Só lê o PID e grava o som pelo Windows, então é seguro para o VAC e o FACEIT.
- **Não grava nada:** nem vídeo nem áudio, em lugar nenhum.
- **Link privado:**
  - O código da sala é aleatório e impossível de adivinhar.
  - Entram no máximo **5 espectadores**; o sexto vê "Sala cheia".
  - Não existe lista de salas.
  - O link expira em 6 h ou quando você encerra.
- **Proteções na página e na sinalização:**
  - Aceitam só o próprio link (proteção contra *DNS rebinding*).
  - Validam e limitam o tamanho de cada mensagem.
  - Limitam tentativas de entrar e conexões simultâneas.
  - Usam política de segurança estrita (CSP) e não vazam o link em referências.
- **App endurecido:**
  - A tela é isolada do sistema (sandbox).
  - Só a própria tela do app pode dar comandos internos.
  - O executável não aceita ser usado para rodar outros scripts.
- **Segredos:** os do TURN e do túnel nomeado ficam criptografados pelo Windows.
- **O seu IP:**
  - Em conexão direta, o amigo consegue ver o seu IP; isso é natural do P2P.
  - Com TURN configurado, a opção **"Ocultar meu IP"** esconde o IP.
- **Logs:** o botão **Logs** no topo do app abre a pasta. Ficam em `%APPDATA%\cs-transmissao-privada\logs\<ano-mês-dia>\<hora de abertura>.log`: um arquivo por abertura, guardados por 30 dias, sem tokens e sem o link completo.

## Onde estão as coisas

| O quê | Onde |
|---|---|
| Atalho do app | Área de trabalho → *CS Transmissão Privada* |
| App instalado | `%LOCALAPPDATA%\Programs\cs-transmissao-privada` |
| Código-fonte | `E:\cs-transmissao-privada` |
| Instalador para outro PC | `release\Instalar_CS_Transmissao_Privada.exe` (ou a versão portátil, `release\CS_Transmissao_Privada_Portatil.exe`) |
| Testes manuais e status | `docs\MANUAL_TESTS.md` |
| Decisões técnicas | `docs\DECISIONS.md` |

## Testes feitos

- **Automáticos:**
  - Testes unitários: protocolo, sinalização, túnel, WebRTC e controle de taxa.
  - Testes ponta a ponta no navegador: vídeo, vários espectadores e sala cheia, faixas de áudio, "Fora do jogo", encerrar, link inválido, pausa, segurança, layout de celular e o repetidor (incluindo a TV Box antiga e a rede com perda).
- **Teste real com o túnel da Cloudflare:**
  - O link abriu e o espectador ficou ao vivo em 3–4 s.
  - A conexão foi direta (P2P) e o vídeo foi codificado no NVENC.
  - O áudio chegou com o mesmo volume da origem.
  - Encerrar derrubou o link, e nenhum processo ficou rodando depois.
- **Áudio:**
  - Um processo tocando e outro silencioso: só o processo escolhido foi captado.
  - O áudio do CS2 protegido também é captado.

## Limitações conhecidas

- **Janela do CS2:** ela não aparece porque o jogo roda protegido. Use o **Monitor** com **Só o jogo**: o amigo vê só o CS2; fora do jogo aparece "Fora do jogo".
- **Túnel gratuito:** o Quick Tunnel não tem garantia de funcionamento. Se a Cloudflare cair, há as opções de túnel nomeado (com conta) e de rede local.
- **Link novo a cada sessão:** o endereço muda toda vez; é só copiar e enviar de novo.
- **Sem assinatura digital:** o executável não é assinado, então o Windows pode mostrar o aviso do SmartScreen.
- **Ainda não testado:** a medição de FPS no CS2 com o PresentMon (teste M9).
