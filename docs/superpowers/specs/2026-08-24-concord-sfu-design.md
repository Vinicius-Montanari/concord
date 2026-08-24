# Concord — Migração do mesh para SFU

**Data:** 2026-08-24
**Status:** Design aprovado
**Substitui:** a decisão de topologia de [2026-08-21](2026-08-21-concord-screen-sharing-design.md)

---

## Problema

Com 5 pessoas na sala, a transmissão cai para ~15 fps e resolução baixa, mesmo pedindo 1440p60 a
80 Mb/s. Não é ajuste errado: é o mesh chegando ao limite, por duas razões somadas.

**Um codificador por pessoa.** O navegador não compartilha encoder entre `RTCPeerConnection`.
Transmitir para 4 pessoas em 1440p60 são quatro codificações de 1440p60 simultâneas na máquina de
quem transmite.

**Bitrate é teto, não piso.** A taxa real é decidida pelo estimador de banda, e as quatro conexões
dividem o mesmo upload enquanto competem entre si. Pedir 80 Mb/s não muda nada se o estimador
enxerga 10 Mb/s, e ainda faz as quatro brigarem.

O design original registrou esse limite e a saída: *"se um dia isso apertar de verdade, a saída é o
SFU"*. Apertou.

## Decisão

Trocar o mesh por um **SFU com mediasoup**, no mesmo processo Node que já serve o site e a
sinalização. Quem transmite envia **uma** cópia; o servidor a repassa para todos.

| | Mesh (hoje) | SFU |
|---|---|---|
| Codificações na máquina de quem transmite | uma por espectador | uma |
| Upload de quem transmite | uma cópia por espectador | uma cópia |
| Banda do servidor | zero | uma entrada, N saídas |
| Teto prático de pessoas | ~3 | dezenas |

O custo muda de lugar: sai do upload de quem transmite e entra na banda do VPS. Com 5 pessoas a
12 Mb/s, são ~48 Mb/s de saída sustentados, algo como 20 GB por hora de sessão.

### Por que mediasoup e não LiveKit

Ambos resolvem o problema. mediasoup é uma biblioteca que vive **dentro** do servidor que já
existe, então a autenticação, as salas e o WebSocket de sinalização continuam valendo — só o
transporte de mídia muda. LiveKit é um serviço à parte, com protocolo e modelo de sala próprios:
adotá-lo significaria aposentar a sinalização inteira e passar a emitir tokens dele.

Verificado antes de decidir: mediasoup 3.26 instala com binários prontos, sem compilar C++, e o
worker sobe com VP9 disponível.

### Por que não manter o mesh como alternativa para salas de 2

A dois, o mesh tem uma vantagem real: um salto a menos de latência e zero banda de servidor. Mas
manter as duas topologias dobra a superfície de bugs num projeto de um dono só, e a diferença de
latência é de dezenas de milissegundos. **Uma topologia só.**

---

## Consequências que exigem mudança fora do código

### Uma porta UDP no Easypanel

O mediasoup normalmente aloca uma porta por participante. Com `WebRtcServer` ele multiplexa todos
os transportes numa **única porta**, o que transforma a exigência de "uma faixa de portas UDP" em
"uma porta UDP". Essa porta precisa ser exposta no serviço do Easypanel, e o IP público do VPS
precisa ir em `MEDIASOUP_ANNOUNCED_IP` — sem ele o servidor anuncia o IP interno do container e
nenhuma conexão fecha.

**É o pré-requisito bloqueante**: sem essa porta, o SFU não funciona de jeito nenhum.

### A imagem sai do Alpine

Os binários prontos do mediasoup são compilados contra glibc, e o Alpine usa musl. O Dockerfile
passa de `node:22-alpine` para `node:22-bookworm-slim`. A imagem cresce, o tempo de build quase
não muda.

### Um bundle versionado, sem passo de build no deploy

`mediasoup-client` é CommonJS com nove dependências, então não carrega direto no navegador. A saída
é empacotá-lo **uma vez** com esbuild e **versionar o resultado** em
`public/js/vendor/mediasoup-client.js` (226 KB).

O deploy continua sem passo de build: o Dockerfile só copia arquivos. O empacotamento é um script
de manutenção, rodado à mão quando a biblioteca subir de versão.

---

## Componentes

### Servidor

| Arquivo | Responsabilidade | Muda? |
|---|---|---|
| `server/sfu.js` | Worker, routers por sala, transportes, produtores, consumidores | **novo** |
| `server/signaling.js` | Salas, presença, repasse das mensagens do SFU | reescrito em parte |
| `server/config.js` | Porta UDP, IP anunciado, faixa de bitrate | acrescenta |
| `server/auth.js` | Senha, cookie, rate limit | intacto |
| `server/index.js` | Express, rotas, upgrade do WebSocket | quase intacto |

Um worker basta para o porte previsto; routers são criados por sala e destruídos quando a última
pessoa sai, do mesmo jeito que as salas hoje.

### Cliente

| Arquivo | Destino |
|---|---|
| `public/js/peer.js` | **aposentado** — perfect negotiation deixa de existir |
| `public/js/mesh.js` | **aposentado** |
| `public/js/sfu.js` | **novo** — um transporte de envio, N consumidores |
| `public/js/room.js` | trocam-se as chamadas de mesh por sfu |
| `public/js/capture.js` | intacto |
| `public/js/native.js` | intacto |
| `public/js/ui.js` | intacto |
| `public/js/stats.js` | intacto |

Captura, seletor de programas, áudio por processo e interface **não mudam**: eles produzem
`MediaStreamTrack`, e só muda quem consome.

---

## Protocolo

Sobre o mesmo WebSocket já autenticado. As mensagens de sala (`join`, `peer-join`, `peer-leave`,
`peer-state`) continuam; `signal` desaparece junto com o mesh.

Cliente para servidor:

| Mensagem | Campos |
|---|---|
| `sfu-caps` | — (pede as capacidades do router) |
| `sfu-transport` | `direction` (`send` ou `recv`) |
| `sfu-connect` | `transportId`, `dtlsParameters` |
| `sfu-produce` | `transportId`, `kind`, `rtpParameters`, `slot` |
| `sfu-close-producer` | `producerId` |
| `sfu-consume` | `producerId`, `rtpCapabilities` |
| `sfu-resume` | `consumerId` |

Servidor para cliente:

| Mensagem | Campos |
|---|---|
| `sfu-caps` | `rtpCapabilities` |
| `sfu-transport` | `id`, `iceParameters`, `iceCandidates`, `dtlsParameters` |
| `sfu-produced` | `producerId`, `slot` |
| `sfu-consumed` | `id`, `producerId`, `kind`, `rtpParameters`, `peerId`, `slot` |
| `new-producer` | `producerId`, `peerId`, `slot` |
| `producer-closed` | `producerId`, `peerId`, `slot` |

`slot` é `screen-video`, `screen-audio` ou `camera`, e substitui a ordem fixa de transceivers do
mesh: agora cada trilha é um produtor identificado, e a interface sabe onde pendurá-la sem contar
posições.

---

## Qualidade

Os quatro controles continuam iguais para quem usa. O que muda é onde o teto de bitrate é aplicado:
antes ia em cada `RTCRtpSender` do mesh, agora vai no único produtor de tela.

Fica valendo o que o mesh não permitia: como só há uma codificação, pedir 1440p60 passa a depender
apenas da máquina de quem transmite e do upload dela, não do tamanho da sala.

O selo de cada tile continua mostrando resolução, fps, bitrate e o motivo da degradação, agora
lidos do produtor e dos consumidores.

---

## Erros

| Situação | Tratamento |
|---|---|
| `MEDIASOUP_ANNOUNCED_IP` ausente em produção | Boot falha com mensagem clara |
| Porta UDP fechada | O transporte não conecta; a interface avisa e sugere checar a porta |
| Sala sem router (corrida na saída do último) | Router recriado sob demanda |
| Produtor morre (aba fechada) | `producer-closed` remove o tile do outro lado |
| WebSocket cai | Transportes são descartados e remontados no `online` seguinte |

---

## Testes

O servidor ganha testes de `node:test` sobre a lógica de sala do SFU sem subir worker: criação e
destruição de router por sala, roteamento de produtores para consumidores certos, limpeza ao sair.

O worker de verdade entra num teste de integração que sobe um router, cria um transporte e confere
as capacidades — sem navegador, como os testes de WebSocket de hoje.

A parte de navegador continua sem teste automatizado, pelo mesmo motivo de sempre, e o checklist
manual ganha o caso que motivou tudo: **cinco pessoas na sala, 1440p60, e o fps se mantendo**.

---

## Critérios de sucesso

1. Cinco pessoas numa sala assistindo 1440p60 sem queda de fps.
2. Quem transmite sobe uma cópia só, independentemente do tamanho da sala.
3. O selo de cada tile deixa de dizer "travado pela CPU" nas condições que hoje travam.
4. Áudio por processo e seletor de programas seguem funcionando sem alteração.
5. Deploy continua sendo `git push`, sem passo de build.
