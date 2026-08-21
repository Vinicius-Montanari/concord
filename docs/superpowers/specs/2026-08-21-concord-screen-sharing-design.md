# Concord — Plataforma de Compartilhamento de Tela

**Data:** 2026-08-21
**Status:** Design aprovado

---

## Problema

O Discord removeu o compartilhamento de tela do uso do grupo. Falta uma alternativa que rode no
navegador, entregue alta resolução de verdade e deixe escolher entre transmitir a tela inteira ou
a janela de um app específico.

## Objetivo

Uma sala web onde um grupo pequeno de amigos compartilha tela em alta qualidade, protegida por
senha única, hospedada no Easypanel a partir de um Dockerfile no GitHub.

## Escopo

### Dentro

- Compartilhamento de tela até 1440p (QHD), com escolha de tela inteira ou app específico.
- Áudio do sistema (som do app/jogo transmitido) junto com o vídeo.
- Webcam.
- Salas múltiplas definidas pela URL, efêmeras.
- Login por senha única vinda do environment, com apelido escolhido pela pessoa.
- Deploy via GitHub + Dockerfile no Easypanel.

### Fora

- Microfone. A voz do grupo continua no Discord, que só quebrou o screen share. A arquitetura
  deixa a trilha de áudio pronta, então adicionar depois é trocar uma chamada de captura.
- Chat de texto, gravação, persistência em banco, contas individuais.
- SFU. Se o mesh apertar, é outro projeto.

---

## Decisões de arquitetura

### Mesh P2P, servidor só de sinalização

Sala de 2 a 5 pessoas, qualquer uma pode transmitir a qualquer momento. Cada par de navegadores
abre uma conexão WebRTC direta. **Nenhum byte de mídia passa pelo servidor** — ele serve os
arquivos estáticos, valida a senha e repassa mensagens de sinalização.

Consequência boa: o container do Easypanel fica leve e alta resolução é viável num VPS modesto.
Consequência ruim: quem transmite manda uma cópia por pessoa (ver *Custo de upload* abaixo).

### Node em vez de PHP

Os outros projetos do estúdio são PHP/Apache ou nginx estático. Sinalização exige conexões
WebSocket persistentes com estado em memória, que o Apache não segura bem. Node 22 com Express e
`ws` — duas dependências, sem build step, sem banco.

### JavaScript puro no frontend

WebRTC já é API nativa do navegador. React ou bundler adicionariam camada sem resolver problema.
ES modules servidos direto.

### Estado em memória, sem persistência

Sala nasce quando alguém entra e morre quando o último sai. Reiniciar o container esvazia tudo, o
que é o comportamento desejado.

### Alvo Chrome/Edge

O áudio do sistema só existe no Chromium. Firefox e Safari não capturam em caso nenhum e o Safari
no iPhone não compartilha tela. Os demais navegadores funcionam para vídeo e webcam, com aviso
explícito sobre o áudio.

---

## Componentes

Cada módulo tem uma responsabilidade e uma fronteira clara.

### Servidor

| Arquivo | Responsabilidade | Não conhece |
|---|---|---|
| `server/config.js` | Lê e valida o environment no boot | HTTP, salas |
| `server/auth.js` | Comparação da senha, assinatura e verificação de cookie, rate limit | Salas, WebRTC |
| `server/signaling.js` | Salas em memória, entrada/saída, repasse de mensagens | Conteúdo das mensagens |
| `server/index.js` | Express, arquivos estáticos, rotas, upgrade do WebSocket | Regras de auth e de sala |

`signaling.js` **nunca interpreta SDP**. Recebe um envelope com destinatário e repassa opaco.

### Cliente

| Arquivo | Responsabilidade | Não conhece |
|---|---|---|
| `public/js/signaling.js` | Cliente WebSocket, reconexão com backoff, roteamento de mensagens | WebRTC, DOM |
| `public/js/peer.js` | Uma conexão WebRTC com um parceiro, perfect negotiation | DOM, outros peers |
| `public/js/mesh.js` | Cria e destrói peers conforme gente entra e sai, distribui trilhas locais | Detalhes de SDP, DOM |
| `public/js/capture.js` | `getDisplayMedia`/`getUserMedia`, presets de qualidade, `contentHint` | Rede |
| `public/js/stats.js` | Lê `getStats()` e traduz para resolução, fps e bitrate | DOM |
| `public/js/ui.js` | Grid de vídeos, controles, selo de estatísticas, mensagens de erro | WebRTC |

---

## Fluxos

### Entrada

1. `GET /` devolve a tela de login. Se já houver cookie válido, redireciona para a sala.
2. `POST /api/login` com a senha. Comparação em tempo constante contra `ACCESS_PASSWORD`.
3. Sucesso devolve cookie `HttpOnly; Secure; SameSite=Lax` assinado com HMAC-SHA256 usando
   `SESSION_SECRET`, validade de 7 dias.
4. A pessoa escolhe apelido e sala. A URL da sala é `/s/<id>`.
5. `GET /api/ice` (autenticado) devolve a lista de servidores ICE montada no servidor, para que as
   credenciais de TURN nunca apareçam no JavaScript.
6. O navegador abre o WebSocket. **O handshake valida o mesmo cookie** — sem isso a senha
   protegeria a página mas deixaria a sinalização aberta.

### Sinalização

Protocolo JSON sobre WebSocket. O servidor é repasse puro, roteando por id de peer dentro da sala.

Cliente para servidor:

| Mensagem | Campos |
|---|---|
| `join` | `room`, `nick` |
| `signal` | `to`, `data` |
| `state` | `sharing`, `cam` |

Servidor para cliente:

| Mensagem | Campos |
|---|---|
| `welcome` | `selfId`, `peers[]` |
| `peer-join` | `id`, `nick` |
| `peer-leave` | `id` |
| `signal` | `from`, `data` |
| `peer-state` | `id`, `sharing`, `cam` |
| `error` | `code`, `message` |

Ping/pong a cada 30 s derruba socket morto e impede que o proxy do Easypanel encerre conexão
ociosa.

### Negociação WebRTC

**Perfect negotiation.** Como qualquer um pode começar a transmitir a qualquer momento, dois lados
podem ofertar simultaneamente e quebrar a conexão (*glare*). Em cada par, quem tem o id menor na
comparação de string é o lado "educado" e cede na colisão. Determinístico, sem coordenação do
servidor.

**Só um lado abre as m-lines.** Se os dois peers chamam `addTransceiver`, o navegador do lado que
responde **não** reaproveita os que ele criou: deixa os três órfãos (`mid` nulo, nunca negociados) e
fabrica outros três em `recvonly` para atender a oferta. O resultado é uma conexão de mão única —
quem responde não reconhece o que recebe e não consegue transmitir nada.

Por isso quem cria é sempre o lado impolido. O educado adota os transceivers que a oferta trouxe, na
ordem das m-lines, e os vira para `sendrecv` **antes** de responder. Como as posições só existem
depois da oferta nesse lado, o que se quer transmitir fica guardado e é aplicado assim que elas
aparecem.

**Trilhas reservadas.** As três posições têm ordem fixa:

| Índice | Trilha |
|---|---|
| 0 | Vídeo da tela |
| 1 | Áudio da tela |
| 2 | Vídeo da webcam |

Começar ou parar de transmitir é `replaceTrack()` na trilha existente, não adição de trilha nova.
Resultado: uma única negociação ao entrar na sala e, depois disso, apertar "compartilhar" é troca
instantânea, sem renegociação. A mensagem `state` avisa a interface do outro lado, em vez de
depender de eventos de mute da trilha.

As trilhas de recepção são presas a partir de `receiver.track` assim que as posições ficam
conhecidas, e não pelo evento `ontrack` — que chega no meio do `setRemoteDescription`, antes de
haver posição para associá-lo.

### Qualidade

`getDisplayMedia` recebe a largura e a altura da resolução escolhida, `frameRate` conforme o preset, e áudio com
cancelamento de eco, supressão de ruído e ganho automático desligados — os três degradam som de
jogo ou música.

Dois presets no botão de compartilhar:

| Preset | `contentHint` | fps | `degradationPreference` | Uso |
|---|---|---|---|---|
| Jogo/Vídeo | `motion` | 60 | `maintain-framerate` | Fluidez acima de nitidez |
| Texto/Código | `detail` | 15 | `maintain-resolution` | Nitidez acima de fluidez |

Além disso:

- **Bitrate explícito** via `sender.setParameters()`: ~7 Mbps para 1440p, ~4 Mbps para 1080p. Sem
  isso o Chrome se acanha e manda imagem borrada.
- **VP9 preferido** por `setCodecPreferences` quando disponível, com queda para VP8 ou H264. VP9 é
  sensivelmente melhor para conteúdo de tela na mesma banda.

Limite honesto: `getDisplayMedia` só reduz, nunca amplia. Compartilhar a janela de um app pequeno
entrega o tamanho daquela janela.

### Custo de upload

No mesh, quem transmite manda uma cópia separada para cada pessoa. O upload cresce com a resolução
e com o tamanho da sala ao mesmo tempo (com a webcam ligada):

| Resolução | 2 pessoas | 3 pessoas | 5 pessoas |
|---|---|---|---|
| 1440p QHD | ~8 Mbps | ~16 Mbps | ~32 Mbps |
| 1080p | ~5 Mbps | ~10 Mbps | ~20 Mbps |
| 720p | ~3 Mbps | ~6 Mbps | ~12 Mbps |

Fibra brasileira comum aguenta 1080p; plano com 10 Mbps de upload não. QHD é o teto do projeto —
acima disso o gargalo migra do codificador para o upload de quem transmite, e o mesh deixa de ser a
arquitetura certa.

Mitigação: 1080p continua o padrão e QHD é opt-in; a sala compara o bitrate escolhido com o
recomendado para o número de pessoas e avisa uma vez quando a conta não fecha; o seletor manual
está sempre disponível; e o selo ao vivo mostra resolução, fps e bitrate reais lidos de
`getStats()`.

---

## Erros

| Situação | Tratamento |
|---|---|
| Senha errada | 401 e incremento do contador do IP |
| Excesso de tentativas | 429 até a janela expirar |
| WebSocket sem cookie válido | Fechamento com código 4001 |
| Sala cheia | Fechamento com código 4002 e mensagem na tela |
| Permissão de tela negada | Mensagem clara, interface não trava |
| `connectionState === 'failed'` | ICE restart automático |
| WebSocket caiu | Reconexão com backoff exponencial |
| Navegador sem `getDisplayMedia` | Tela de aviso em vez de página branca |

---

## Environment

| Variável | Obrigatória | Padrão |
|---|---|---|
| `ACCESS_PASSWORD` | sim | — |
| `SESSION_SECRET` | sim | — |
| `PORT` | não | `3000` |
| `MAX_PEERS_PER_ROOM` | não | `5` |
| `SESSION_TTL_DAYS` | não | `7` |
| `STUN_URLS` | não | `stun:stun.l.google.com:19302` |
| `TURN_URL` | não | vazio |
| `TURN_USERNAME` | não | vazio |
| `TURN_CREDENTIAL` | não | vazio |

As duas obrigatórias são validadas no boot: faltando, o processo encerra com mensagem clara em vez
de subir inseguro.

TURN fica vazio no lançamento. STUN público conecta na maioria absoluta das redes domésticas. Se
alguém não conectar, basta preencher as três variáveis no Easypanel — o código já as lê.

---

## Deploy

`node:22-alpine`, `npm ci --omit=dev`, execução com usuário sem privilégio, `EXPOSE 3000`,
`HEALTHCHECK` em `/healthz`.

Três pontos específicos do Easypanel:

- `trust proxy` ligado, senão o rate limit enxerga apenas o IP do Traefik e um único abusador
  bloqueia todo mundo.
- Heartbeat de 30 s, porque proxies derrubam WebSocket ocioso.
- **HTTPS obrigatório.** `getDisplayMedia` não existe fora de contexto seguro. Sem o Let's Encrypt
  do Easypanel, nada funciona.

---

## Testes

`node:test` cobre o servidor, que é lógica pura e roda em CI sem navegador:

- Assinatura, verificação e expiração de cookie; rejeição de assinatura adulterada.
- Comparação de senha em tempo constante; rate limit abrindo e fechando a janela.
- Sala: entrada, saída, repasse de mensagem ao destinatário certo, limite de peers, rejeição sem
  cookie, limpeza da sala quando o último sai.
- Montagem da lista de ICE com e sem TURN configurado.

A parte WebRTC **não** recebe teste automatizado. Testar mesh de verdade exige Playwright com
dispositivos falsos e várias instâncias de navegador — infra desproporcional a este porte. No
lugar, um checklist de verificação manual: duas janelas conectando, troca de app no meio da
transmissão, sair e voltar, sala cheia, recusa de permissão.

---

## Critérios de sucesso

1. Duas pessoas em redes domésticas diferentes se veem em 1440p com o som do app transmitido.
2. Escolher entre tela inteira e janela de app específico usa o seletor nativo do navegador.
3. Começar e parar de transmitir responde na hora, sem congelar as outras conexões.
4. Trocar a senha é editar um campo no Easypanel e reiniciar.
5. `git push` no repositório dispara o rebuild do Easypanel sem nenhum passo manual.
