# Concord

Compartilhamento de tela em até 1440p (QHD), no navegador, protegido por senha.
Escolha entre transmitir a tela inteira ou a janela de um app específico, com o
som do que está sendo transmitido junto.

Nasceu para cobrir o buraco que o Discord deixou ao tirar o screen share do
grupo — a voz pode continuar lá, o Concord resolve tela e áudio do app.

---

## Como funciona

Servidor burro, navegador esperto. O container faz três coisas: serve os
arquivos, valida a senha e repassa mensagens de sinalização. **Nenhum byte de
vídeo passa por ele** — a tela vai direto de um navegador ao outro (mesh P2P).
É isso que torna QHD viável num VPS modesto.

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
4. **Compartilhar tela** abre o seletor nativo do navegador: Tela inteira,
   Janela ou Aba.

### Os dois presets

| Preset | Prioriza | Quando usar |
|---|---|---|
| Jogo / Vídeo | Fluidez (60 fps, derruba resolução se faltar banda) | Jogo, filme, qualquer coisa em movimento |
| Texto / Código | Nitidez (trava a resolução, derruba fps) | Ler código, planilha, documento |

Trocar preset ou resolução no meio da transmissão **não** reabre o seletor: o
ajuste é aplicado na trilha que já está no ar.

### O que esperar do áudio

O som do que está sendo transmitido só é capturado no **Chrome ou Edge**, e só
ao compartilhar uma **aba** ou a **tela inteira** no Windows. Compartilhar a
janela de um app específico **não** traz o áudio — limitação do navegador, não
do Concord. Firefox e Safari não capturam em caso nenhum.

### Sobre resolução e quantidade de gente

No mesh, quem transmite manda **uma cópia separada para cada pessoa**. O upload
necessário cresce com a resolução e com o tamanho da sala ao mesmo tempo
(números com a webcam ligada):

| Resolução | 2 pessoas | 3 pessoas | 5 pessoas |
|---|---|---|---|
| 1440p QHD | ~8 Mbps | ~16 Mbps | ~32 Mbps |
| 1080p | ~5 Mbps | ~10 Mbps | ~20 Mbps |
| 720p | ~3 Mbps | ~6 Mbps | ~12 Mbps |

Por isso **1080p é o padrão e QHD é opt-in**: a dois funciona bem em fibra
comum, mas numa sala cheia pede upload que poucos planos entregam. Quando a
conta começa a ficar salgada, a sala avisa sozinha.

O cabeçalho de cada tile mostra resolução, fps e bitrate reais — dá para
decidir com dado em vez de palpite. E lembre: `getDisplayMedia` só reduz, nunca
amplia. Pedir QHD num monitor 1080p entrega 1080p.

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
- [ ] Trocar 1440p → 720p no ar muda o bitrate no cabeçalho do tile.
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
    capture.js   getDisplayMedia/getUserMedia e presets
    stats.js     getStats() traduzido para o cabeçalho do tile
    ui.js        grid, fita de câmeras, avisos
    room.js      ponto de entrada da sala
```
