# Concord

Compartilhamento de tela no navegador, protegido por senha. Resolução, taxa de
quadros e bitrate são escolha de quem transmite, sem teto imposto.
Escolha entre transmitir a tela inteira ou a janela de um app específico, com o
som do que está sendo transmitido junto.

Nasceu para cobrir o buraco que o Discord deixou ao tirar o screen share do
grupo — a voz pode continuar lá, o Concord resolve tela e áudio do app.

> **Vai mexer no código?** O passo a passo de como testar, publicar e conferir
> uma atualização está em [`ATUALIZANDO.md`](ATUALIZANDO.md).

---

## Como funciona

Quem transmite envia **uma** cópia para o servidor, que a repassa para todo
mundo (SFU). Uma codificação e um upload, independentemente de quantas pessoas
estejam assistindo.

```
              ┌──> navegador
navegador ──> servidor ──> navegador
   (1 cópia)  └──> navegador
```

Antes o vídeo ia direto de um navegador ao outro (mesh), e o custo explodia:
com cinco pessoas, quem transmitia rodava **quatro codificações simultâneas** e
subia quatro cópias. O resultado era 1440p60 virando 15 fps. A troca move esse
custo para a banda do servidor, onde ele cresce devagar.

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
   | `SESSION_TTL_DAYS` | não | `7` | Quanto tempo dura o login sem "Manter conectado" |
   | `REMEMBER_TTL_DAYS` | não | `365` | Login com "Manter conectado"; se renova enquanto a pessoa usa |
   | `DESKTOP_UPLOAD_TOKEN` | não | — | Libera a publicação de versões do app desktop (mín. 24 caracteres) |
   | `DESKTOP_RELEASES_DIR` | não | `/app/releases` | Onde ficam os instaladores do app |
   | `ANNOUNCED_IP` | **sim** | — | IP público do VPS, para onde a mídia trafega |
   | `MEDIA_PORT` | não | `44444` | Porta única de mídia |

   Gere o segredo com:

   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

3. **Ativar HTTPS** (Let's Encrypt, no Easypanel). Não é preferência:
   `getDisplayMedia` não existe fora de contexto seguro, então **sem HTTPS nada
   funciona**.
4. Expor a porta `3000` e apontar o domínio.
5. **Publicar a porta de mídia como UDP.** Na seção **Ports** do serviço — que é
   diferente de *Domains* — publique `44444` como **UDP**. Sem isso a sala abre
   normalmente e nenhum vídeo aparece, que é o modo mais confuso de falhar.

6. **Para o app desktop se atualizar sozinho**, monte um **volume** em
   `/app/releases` (aba *Mounts*) e preencha `DESKTOP_UPLOAD_TOKEN`. Sem o
   volume, cada deploy apaga as versões publicadas.

O `git push` seguinte já dispara o rebuild.

### Atualização do app desktop

O app pergunta ao servidor, toda vez que abre, se há versão nova
(`/desktop/latest.yml`, no formato do electron-updater). Se houver, baixa em
segundo plano e oferece reiniciar para instalar. Dentro da sala, o botão
**Atualizar app** faz a mesma pergunta na hora.

Publicar uma versão é do lado do app: `npm run publish:update` no repositório
`concord-desktop`, com `CONCORD_UPLOAD_TOKEN` igual ao `DESKTOP_UPLOAD_TOKEN`
daqui. O envio vai para `PUT /api/desktop/releases/<arquivo>`; cada arquivo
só aparece para os apps quando chega inteiro.

### O deploy pegou?

```bash
curl -s https://concord-desktop.framelink.com.br/healthz
```

Devolve o commit que está rodando. Compare com `git rev-parse --short HEAD`:
se forem diferentes, o container é de antes e falta um Deploy. O `uptime`
também zera a cada deploy bem-sucedido, então continuar alto é sinal de que
nada foi reconstruído.

### A sala abre e nenhum vídeo aparece

São sempre as mesmas duas causas, nesta ordem:

1. **`ANNOUNCED_IP` errada ou ausente.** O servidor anuncia o IP interno do
   container, que ninguém de fora alcança. O log do boot mostra o que ele está
   anunciando — confira contra o IP público do VPS.
2. **A porta de mídia não está publicada como UDP.** Confira a seção *Ports*.

O console do navegador (F12) diz em qual dos dois você está: se o transporte
fica em `connecting` e nunca chega a `connected`, a mídia não encontra o
servidor.

---

## Uso

1. Entrar com a senha. Com **Manter conectado** marcado, o computador não pede
   a senha de novo — o login se renova sozinho enquanto você usa.
2. Escolher um apelido e um nome de sala. A URL vira `/s/<nome>`. Da próxima
   vez o Concord abre direto na última sala; **Sair** volta à escolha.
3. Passar o link para quem vai junto. Quem tiver o link e a senha entra.
4. **Compartilhar tela** abre a tela de transmissão do Concord, onde você
   escolhe o tipo de fonte já sabendo o que acontece com o áudio. Em seguida o
   seletor do navegador aparece para escolher qual tela, janela ou aba — esse
   é obrigatório e nenhuma página pode substituí-lo.

### Os três controles

Nada aqui é clamped: o valor escolhido vai literalmente para o codificador.

| Controle | Opções | Padrão |
|---|---|---|
| Resolução | Original, 4K, 1440p, 1080p, 720p, 480p | 1080p |
| Quadros | 120, 60, 30, 24, 15 fps | 60 fps |
| Bitrate | Auto, de 2 a 80 Mb/s | 8 Mb/s |

O resto é fixo, de propósito:

- **Codec: sempre na placa de vídeo.** O Concord pergunta ao navegador se ele
  sabe enviar H.264 *High*, o que só acontece quando existe codificador de
  hardware — NVENC na NVIDIA, AMF na AMD, Quick Sync na Intel. Havendo, é ele.
  Sem placa que codifique (alguns notebooks e PCs antigos), cai para o H.264 em
  software. O cabeçalho do seu tile mostra o codec no ar e se ele é
  `(hardware)` ou `(software)`.
- **Prioridade: fluidez.** Se a rede não sustentar o pedido, os quadros se
  mantêm e a nitidez cai primeiro.

Até a versão de agosto o servidor só oferecia **VP9 perfil 2** (10 bits). Como o
perfil do VP9 é casado de forma estrita, o Chrome era obrigado a codificar VP9
de 10 bits em software. Em 1440p60 isso esgota a CPU, e o navegador derrubava
resolução e quadros mesmo com banda sobrando.

**Bitrate em Auto** entrega a decisão ao navegador. É cômodo, mas ele costuma
ser conservador e mandar imagem mais borrada do que a sua conexão aguentaria.
Um teto explícito quase sempre rende mais.

Duas coisas que o navegador impõe e o Concord não controla: `getDisplayMedia`
só reduz, nunca amplia (pedir 4K num monitor 1080p entrega 1080p), e o Chrome
raramente passa de 60 fps na captura de tela, então 120 fps costuma virar 60.

Mexer em qualquer controle no meio da transmissão **não** reabre o seletor: o
ajuste é aplicado na trilha que já está no ar. As escolhas ficam salvas para a
próxima sessão.

### Volume por pessoa

Cada transmissão tem seu próprio controle de volume no cabeçalho do tile, e ele
é **só seu** — baixar o som de alguém não muda nada para os outros. O volume
escolhido sobrevive à pessoa parar e recomeçar a transmitir, então não é preciso
reajustar toda hora.

O seu próprio tile não tem esse controle: ele já entra mudo, porque ouvir o
próprio som em eco não serve para nada.

### A barra lateral: trocar de sala

Tudo que é navegação mora na barra lateral; o resto da tela é só a sala.

- **Agora**: as salas com gente, as mais cheias primeiro, com quantas pessoas,
  se alguém está ao vivo e uma **prévia da tela** de quem transmite. A sala em
  que você está fica marcada em ciano.
- **Recentes**: as últimas 8 salas que você abriu e há quanto tempo. Ficam
  guardadas neste aparelho; nada vai para o servidor.
- **Buscar ou criar sala** (`Ctrl K`): filtra as duas listas enquanto você
  digita; Enter com um nome que não existe cria a sala.

A prévia é uma miniatura JPEG de 320px que o navegador de quem transmite manda
a cada 8 s (uns 10 KB). O servidor guarda só a última de cada sala, aceita só
de quem está transmitindo, e a apaga quando a transmissão para.

### Quem está na sala

A contagem no topo é um botão. Clicando, ela abre a lista de quem está lá, com
marcação de quem está transmitindo tela e quem está com câmera ligada.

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

Com o SFU, o upload de quem transmite é **o bitrate escolhido, e ponto** — não
importa se há duas ou dez pessoas assistindo. Quem paga a multiplicação é o
servidor: com 5 pessoas a 12 Mb/s, são ~48 Mb/s de saída do VPS, algo como
20 GB por hora de sessão.

O que limita a qualidade agora é só a máquina de quem transmite e o upload
dela. O cabeçalho de cada tile mostra resolução, fps e bitrate reais, e diz
**travado pela CPU** ou **travado pela rede** quando o navegador precisa
degradar — a resposta direta para "pedi 1440p60 e recebi menos".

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

O app também grava **clips** do jogo em segundo plano. Dentro dele a barra de
transmissão ganha o botão **Clip** (com a tecla de atalho) e o ícone das
configurações de clip; salvar mostra o aviso verde "Clip salvo". No navegador
esses botões não aparecem.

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

105 testes cobrindo configuração, sessão, rate limit, salas, publicação do app, o handshake do
WebSocket e o worker de mídia de verdade. Rodam sem navegador.

Quando subir a versão do mediasoup-client, reempacote o bundle do navegador:

```bash
npm run vendor:mediasoup
```

O resultado é versionado, e por isso o deploy continua sem passo de build.

### O que os testes não cobrem

A parte de navegador. Exercitá-la de verdade exigiria Playwright com
dispositivos falsos e várias instâncias — infra desproporcional a este porte.
Antes de subir uma mudança que mexa em `sfu.js` ou `capture.js`, vale rodar o
checklist:

- [ ] Duas janelas na mesma sala se enxergam e o contador mostra 2.
- [ ] **Cinco pessoas assistindo 1440p60 sem o fps cair** — o caso que motivou o SFU.
- [ ] Compartilhar tela aparece na outra janela em poucos segundos.
- [ ] **As duas janelas transmitindo ao mesmo tempo, cada uma vendo a outra** — a conexão de mão
      única não aparece testando só um sentido.
- [ ] Trocar de app no meio da transmissão não derruba a conexão.
- [ ] Parar pela barra nativa do navegador atualiza o botão e some o tile.
- [ ] Trocar resolução, fps ou bitrate no ar muda o cabeçalho do tile sem reabrir o seletor.
- [ ] Bitrate em "Auto" continua transmitindo.
- [ ] O cabeçalho do tile de quem transmite mostra `H264 (hardware)` numa máquina com placa de vídeo.
- [ ] Câmera liga e desliga, e aparece na fita do canto.
- [ ] Sair e voltar remonta tudo.
- [ ] Com `MAX_PEERS_PER_ROOM=1`, a segunda pessoa vê "Sala cheia".
- [ ] Recusar a permissão de tela mostra aviso e não trava a interface.

---

## Estrutura

```
server/
  sfu.js         worker de mídia, routers por sala, transportes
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
    signaling.js cliente WebSocket, reconexão e pedidos com resposta
    sfu.js       um transporte de envio, N consumidores
    vendor/      mediasoup-client empacotado (gerado por tools/)
    capture.js   getDisplayMedia/getUserMedia e opções de qualidade
    stats.js     getStats() traduzido para o cabeçalho do tile
    native.js    ponte com o app desktop, quando existe
    pcm-player.worklet.js  PCM do capturador nativo vira trilha de áudio
    ui.js        grid, fita de câmeras, avisos
    room.js      ponto de entrada da sala
desktop/       casca Electron: seletor próprio de programas
```
