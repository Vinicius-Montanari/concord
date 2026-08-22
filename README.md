# Concord

Compartilhamento de tela no navegador, protegido por senha. Resolução, taxa de
quadros e bitrate são escolha de quem transmite, sem teto imposto.
Escolha entre transmitir a tela inteira ou a janela de um app específico, com o
som do que está sendo transmitido junto.

Nasceu para cobrir o buraco que o Discord deixou ao tirar o screen share do
grupo — a voz pode continuar lá, o Concord resolve tela e áudio do app.

---

## Como funciona

Servidor burro, navegador esperto. O container faz três coisas: serve os
arquivos, valida a senha e repassa mensagens de sinalização. **Nenhum byte de
vídeo passa por ele** — a tela vai direto de um navegador ao outro (mesh P2P).
É isso que torna alta resolução viável num VPS modesto.

```
navegador ──sinalização (WebSocket)──> container ──> navegador
    └────────────── vídeo e áudio (P2P) ─────────────┘
```

O desenho completo, com as decisões e os limites conhecidos, está em
[`docs/superpowers/specs/2026-08-21-concord-screen-sharing-design.md`](docs/superpowers/specs/2026-08-21-concord-screen-sharing-design.md).

---

## Deploy no Easypanel

1. **Criar o serviço** apontando para este repositório do GitHub, tipo
   **Dockerfile**.
2. **Preencher as variáveis** (aba Environment):

   | Variável | Obrigatória | Padrão | Para que serve |
   |---|---|---|---|
   | `ACCESS_PASSWORD` | sim | — | A senha que todo mundo usa para entrar |
   | `SESSION_SECRET` | sim | — | Assina o cookie de sessão |
   | `PORT` | não | `3000` | Porta interna do container |
   | `MAX_PEERS_PER_ROOM` | não | `5` | Teto de pessoas por sala |
   | `SESSION_TTL_DAYS` | não | `7` | Quanto tempo o login dura |
   | `STUN_URLS` | não | STUN do Google | Descoberta de IP público |
   | `TURN_URL` / `TURN_USERNAME` / `TURN_CREDENTIAL` | não | vazio | Relay, só se precisar |

   Gere o segredo com:

   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

3. **Ativar HTTPS** (Let's Encrypt, no Easypanel). Não é preferência:
   `getDisplayMedia` não existe fora de contexto seguro, então **sem HTTPS nada
   funciona**.
4. Expor a porta `3000` e apontar o domínio.

O `git push` seguinte já dispara o rebuild.

### Se alguém não conseguir conectar

STUN sozinho resolve a esmagadora maioria das redes domésticas. Quem estiver em
rede corporativa, 4G ou atrás de NAT simétrico pode não fechar a conexão. Nesse
caso, contrate um TURN (Metered, Twilio, Cloudflare) e preencha as três
variáveis `TURN_*` no Easypanel. **As três juntas** — TURN pela metade é pior
que nenhum, porque o navegador tenta o relay e falha calado.

---

## Uso

1. Entrar com a senha.
2. Escolher um apelido e um nome de sala. A URL vira `/s/<nome>`.
3. Passar o link para quem vai junto. Quem tiver o link e a senha entra.
4. **Compartilhar tela** abre a tela de transmissão do Concord, onde você
   escolhe o tipo de fonte já sabendo o que acontece com o áudio. Em seguida o
   seletor do navegador aparece para escolher qual tela, janela ou aba — esse
   é obrigatório e nenhuma página pode substituí-lo.

### Os quatro controles

Nada aqui é clamped: o valor escolhido vai literalmente para o codificador.

| Controle | Opções | Padrão |
|---|---|---|
| Resolução | Original, 4K, 1440p, 1080p, 720p, 480p | 1080p |
| Quadros | 120, 60, 30, 24, 15 fps | 60 fps |
| Bitrate | Auto, de 2 a 80 Mb/s | 8 Mb/s |
| Prioridade | Fluidez ou Nitidez | Fluidez |

**Prioridade** decide o que cai quando a rede não sustenta o que foi pedido:
*Fluidez* segura os quadros e deixa a resolução encolher; *Nitidez* faz o
contrário. É escolha separada dos fps — dá para querer 60 fps e ainda assim
preferir que a nitidez caia por último.

**Bitrate em Auto** entrega a decisão ao navegador. É cômodo, mas ele costuma
ser conservador e mandar imagem mais borrada do que a sua conexão aguentaria.
Um teto explícito quase sempre rende mais.

Duas coisas que o navegador impõe e o Concord não controla: `getDisplayMedia`
só reduz, nunca amplia (pedir 4K num monitor 1080p entrega 1080p), e o Chrome
raramente passa de 60 fps na captura de tela, então 120 fps costuma virar 60.

Mexer em qualquer controle no meio da transmissão **não** reabre o seletor: o
ajuste é aplicado na trilha que já está no ar. As escolhas ficam salvas para a
próxima sessão.

### O que esperar do áudio

| Tipo de fonte | Áudio |
|---|---|
| Aba do navegador | Só o som daquela aba. A única forma de áudio isolado sem instalar nada. |
| Tela inteira | O som de tudo que toca no computador, Discord e notificações inclusive. |
| Janela de app | Nenhum. O navegador não captura som de janela. |

Isso é limitação do navegador, não do Concord: só Chrome e Edge capturam som de
tela, e nenhum deles consegue isolar o áudio de um programa nativo. Firefox e
Safari não capturam em caso nenhum.

**Para transmitir só o som de um jogo nativo**, sem a voz do Discord junto, há
um caminho: instalar um cabo de áudio virtual (VB-Cable, gratuito), mandar a
saída do jogo para ele no mixer de volume do Windows, ligar *"Ouvir este
dispositivo"* no CABLE Output apontando para o seu fone — para continuar
ouvindo — e escolher o CABLE Output no campo **Fonte de áudio** da tela de
transmissão. O Discord segue tocando no dispositivo padrão e nunca entra na
captura.

### Sobre resolução e quantidade de gente

No mesh, quem transmite manda **uma cópia separada para cada pessoa**. O upload
necessário cresce com a resolução e com o tamanho da sala ao mesmo tempo
(números com a webcam ligada):

| Bitrate escolhido | 2 pessoas | 3 pessoas | 5 pessoas |
|---|---|---|---|
| 20 Mb/s | ~20 Mbps | ~40 Mbps | ~80 Mbps |
| 8 Mb/s | ~8 Mbps | ~16 Mbps | ~32 Mbps |
| 4 Mb/s | ~4 Mbps | ~8 Mbps | ~16 Mbps |

Os padrões (1080p60 a 8 Mb/s) foram escolhidos para caber em fibra comum numa
sala pequena, mas nada impede subir: a banda é sua. A barra de controle mostra
a estimativa de upload ao vivo conforme você mexe nos seletores e conforme
gente entra, e o cabeçalho de cada tile mostra resolução, fps e bitrate reais
que estão saindo — dá para decidir com dado em vez de palpite.

---

## App desktop (opcional)

Existe uma casca nativa em [`desktop/`](desktop/) para quem quer **escolher o
programa numa lista do Concord** em vez do seletor do navegador. Ela não
empacota o frontend: abre este mesmo site numa janela nativa e injeta uma ponte
com o que a página não alcança.

Só quem transmite precisa dela. Quem assiste continua no site, na mesma sala.

No app, o áudio transmitido é **só o do programa escolhido** — a voz do Discord
não entra junto. Isso usa a mesma API do Windows que o Discord usa, e é a razão
de o app existir: nenhuma página consegue fazer isso.

---

## Desenvolvimento local

```bash
cp .env.example .env
```

Preencha `ACCESS_PASSWORD` e `SESSION_SECRET`, e descomente
`NODE_ENV=development` (senão o cookie sai com `Secure` e o navegador o descarta
em `http://localhost`).

```bash
npm install
npm run dev
```

```bash
npm test
```

47 testes cobrindo configuração, sessão, rate limit, salas e o handshake do
WebSocket. Rodam sem navegador.

### O que os testes não cobrem

A parte WebRTC. Testar mesh de verdade exigiria Playwright com dispositivos
falsos e várias instâncias de navegador — infra desproporcional a este porte.
Antes de subir uma mudança que mexa em `peer.js`, `mesh.js` ou `capture.js`,
vale rodar o checklist:

- [ ] Duas janelas na mesma sala se enxergam e o contador mostra 2.
- [ ] Compartilhar tela aparece na outra janela em poucos segundos.
- [ ] **As duas janelas transmitindo ao mesmo tempo, cada uma vendo a outra** — a conexão de mão
      única não aparece testando só um sentido.
- [ ] Trocar de app no meio da transmissão não derruba a conexão.
- [ ] Parar pela barra nativa do navegador atualiza o botão e some o tile.
- [ ] Trocar resolução, fps ou bitrate no ar muda o cabeçalho do tile sem reabrir o seletor.
- [ ] Bitrate em "Auto" continua transmitindo.
- [ ] Câmera liga e desliga, e aparece na fita do canto.
- [ ] Sair e voltar remonta tudo.
- [ ] Com `MAX_PEERS_PER_ROOM=1`, a segunda pessoa vê "Sala cheia".
- [ ] Recusar a permissão de tela mostra aviso e não trava a interface.

---

## Estrutura

```
server/
  config.js      leitura e validação do environment
  auth.js        senha, cookie assinado, rate limit
  signaling.js   salas em memória e repasse de mensagens
  index.js       Express, rotas, upgrade do WebSocket
  views/         a sala (fora de public/ para exigir sessão)
  tests/         node:test
public/
  index.html     entrada
  css/style.css
  js/
    signaling.js cliente WebSocket com reconexão
    peer.js      uma conexão WebRTC (perfect negotiation)
    mesh.js      cria e destrói peers conforme a sala muda
    capture.js   getDisplayMedia/getUserMedia e opções de qualidade
    stats.js     getStats() traduzido para o cabeçalho do tile
    native.js    ponte com o app desktop, quando existe
    pcm-player.worklet.js  PCM do capturador nativo vira trilha de áudio
    ui.js        grid, fita de câmeras, avisos
    room.js      ponto de entrada da sala
desktop/       casca Electron: seletor próprio de programas
```
