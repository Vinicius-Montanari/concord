/**
 * Salas em memória e sinalização do SFU.
 *
 * A sala continua sendo o que era: presença, apelidos, limite de pessoas. O que
 * mudou foi o transporte da mídia — antes o servidor repassava envelopes opacos
 * entre navegadores que se conectavam direto; agora ele **recebe e distribui** a
 * mídia, e as mensagens carregam parâmetros que ele precisa entender.
 *
 * `createRoomRegistry` é a lógica de sala pura, testável sem socket nem worker.
 * `attachSignaling` é a fiação com o `ws` e com o SFU.
 */

import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { COOKIE_NAME, parseCookies, verifySession } from './auth.js';

export const CLOSE_UNAUTHORIZED = 4001;
export const CLOSE_ROOM_FULL = 4002;
export const CLOSE_PROTOCOL = 4003;

const HEARTBEAT_MS = 30_000;
const MAX_PAYLOAD_BYTES = 256 * 1024;
const FLOOD_WINDOW_MS = 10_000;
const FLOOD_MAX_MESSAGES = 300;

/** Ids de sala vêm da URL e viram chave de Map — precisam ser previsíveis. */
export function sanitizeRoomId(raw) {
  if (typeof raw !== 'string') return null;

  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, '')
    .slice(0, 40);

  return cleaned.length > 0 ? cleaned : null;
}

/** Apelidos são exibidos na tela dos outros: sem controle, sem tamanho abusivo. */
export function sanitizeNick(raw) {
  if (typeof raw !== 'string') return 'Convidado';

  // Caracteres de controle e marcas bidi sairiam formatando a tela alheia.
  // O filtro é por code point em vez de regex: sem escapes, nada se perde ao
  // passar o arquivo por ferramenta que mexa em codificação.
  const cleaned = [...raw]
    .filter((ch) => {
      const code = ch.codePointAt(0);
      if (code <= 0x1f || code === 0x7f) return false;
      if (code >= 0x200b && code <= 0x200f) return false;
      if (code >= 0x202a && code <= 0x202e) return false;
      return true;
    })
    .join('')
    .trim()
    .slice(0, 24);

  return cleaned.length > 0 ? cleaned : 'Convidado';
}

/** As três posições possíveis de uma trilha. */
export const SLOTS = new Set(['screen-video', 'screen-audio', 'camera']);

/** Prévia da sala: JPEG pequeno, mandado por quem transmite. */
const THUMB_PREFIX = 'data:image/jpeg;base64,';
const THUMB_MAX_BYTES = 48 * 1024;

/** Decodifica a prévia; `null` para qualquer coisa que não seja JPEG pequeno. */
function decodeThumb(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(THUMB_PREFIX)) return null;
  if (dataUrl.length > THUMB_PREFIX.length + Math.ceil((THUMB_MAX_BYTES * 4) / 3) + 4) return null;

  const data = Buffer.from(dataUrl.slice(THUMB_PREFIX.length), 'base64');
  // O tipo declarado não basta: os bytes precisam começar como JPEG, senão o
  // servidor estaria servindo qualquer coisa como imagem.
  if (data.length < 4 || data.length > THUMB_MAX_BYTES) return null;
  if (data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) return null;
  return data;
}

export function createRoomRegistry({ maxPeersPerRoom = 5, onRoomEmpty = null } = {}) {
  const rooms = new Map(); // roomId -> Map<peerId, peer>
  const index = new Map(); // peerId -> peer
  // roomId -> { peerId, data, at }: a última prévia de quem está transmitindo.
  const thumbs = new Map();

  /** A prévia some com quem a mandou: parou de transmitir ou saiu. */
  function dropThumbOf(peer) {
    const thumb = thumbs.get(peer.roomId);
    if (thumb && thumb.peerId === peer.id) thumbs.delete(peer.roomId);
  }

  function publicView(peer) {
    return {
      id: peer.id,
      nick: peer.nick,
      sharing: peer.sharing,
      cam: peer.cam,
      // Quem chega precisa saber o que já está sendo transmitido para poder
      // pedir. Sem isto, só veria quem começasse a transmitir depois.
      producers: [...peer.producers.values()],
    };
  }

  function broadcast(roomId, message, exceptId = null) {
    const room = rooms.get(roomId);
    if (!room) return;

    for (const peer of room.values()) {
      if (peer.id !== exceptId) peer.send(message);
    }
  }

  return {
    join({ roomId, nick, send, media = null, id = randomBytes(8).toString('hex') }) {
      const room = rooms.get(roomId) ?? new Map();

      if (room.size >= maxPeersPerRoom) {
        return {
          ok: false,
          code: CLOSE_ROOM_FULL,
          message: `A sala está cheia (limite de ${maxPeersPerRoom} pessoas).`,
        };
      }

      const peer = {
        id,
        nick: sanitizeNick(nick),
        send,
        media,
        sharing: false,
        cam: false,
        roomId,
        producers: new Map(), // producerId -> { id, slot, kind }
      };

      const others = [...room.values()].map(publicView);

      room.set(id, peer);
      rooms.set(roomId, room);
      index.set(id, peer);

      peer.send({ t: 'welcome', selfId: id, room: roomId, peers: others });
      broadcast(roomId, { t: 'peer-join', ...publicView(peer) }, id);

      return { ok: true, peer };
    },

    leave(peerId) {
      const peer = index.get(peerId);
      if (!peer) return false;

      index.delete(peerId);
      peer.media?.close();
      dropThumbOf(peer);

      const room = rooms.get(peer.roomId);
      if (room) {
        room.delete(peerId);

        if (room.size === 0) {
          rooms.delete(peer.roomId);
          // O router da sala vazia não serve mais a ninguém e segura memória do
          // worker até ser fechado.
          onRoomEmpty?.(peer.roomId);
        } else {
          broadcast(peer.roomId, { t: 'peer-leave', id: peerId });
        }
      }

      return true;
    },

    /** Anuncia uma trilha nova para a sala inteira. */
    addProducer(peerId, { id, slot, kind }) {
      const peer = index.get(peerId);
      if (!peer) return false;

      peer.producers.set(id, { id, slot, kind });
      broadcast(peer.roomId, { t: 'new-producer', peerId, id, slot, kind }, peerId);
      return true;
    },

    removeProducer(peerId, producerId) {
      const peer = index.get(peerId);
      if (!peer) return false;

      if (!peer.producers.delete(producerId)) return false;

      broadcast(peer.roomId, { t: 'producer-closed', peerId, id: producerId }, peerId);
      return true;
    },

    /** Localiza quem produz uma trilha, para o consumidor poder pedi-la. */
    ownerOfProducer(roomId, producerId) {
      const room = rooms.get(roomId);
      if (!room) return null;

      for (const peer of room.values()) {
        if (peer.producers.has(producerId)) return peer;
      }
      return null;
    },

    setState(peerId, { sharing, cam }) {
      const peer = index.get(peerId);
      if (!peer) return false;

      peer.sharing = Boolean(sharing);
      peer.cam = Boolean(cam);
      if (!peer.sharing) dropThumbOf(peer);

      broadcast(
        peer.roomId,
        { t: 'peer-state', id: peerId, sharing: peer.sharing, cam: peer.cam },
        peerId
      );
      return true;
    },

    /** Salas com gente agora, para a lista de salas. Sem apelido de ninguém. */
    listRooms() {
      return [...rooms.entries()].map(([id, room]) => ({
        id,
        people: room.size,
        sharing: [...room.values()].filter((peer) => peer.sharing).length,
        thumbAt: thumbs.get(id)?.at ?? null,
      }));
    },

    /** Guarda a prévia mandada por quem transmite. Devolve se aceitou. */
    setThumb(peerId, dataUrl, now = Date.now()) {
      const peer = index.get(peerId);
      if (!peer?.sharing) return false;

      const data = decodeThumb(dataUrl);
      if (!data) return false;

      thumbs.set(peer.roomId, { peerId, data, at: now });
      return true;
    },

    thumbOf(roomId) {
      const thumb = thumbs.get(roomId);
      return thumb ? { data: thumb.data, at: thumb.at } : null;
    },

    peersIn(roomId) {
      const room = rooms.get(roomId);
      return room ? [...room.values()].map(publicView) : [];
    },

    get(peerId) {
      return index.get(peerId) ?? null;
    },

    get roomCount() {
      return rooms.size;
    },

    get peerCount() {
      return index.size;
    },
  };
}

export function attachSignaling(httpServer, config, sfu) {
  const registry = createRoomRegistry({
    maxPeersPerRoom: config.maxPeersPerRoom,
    onRoomEmpty: (roomId) => sfu.closeRoom(roomId),
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });

  // O cookie precisa valer também aqui. Sem esta checagem a senha protegeria a
  // página mas deixaria a sinalização inteira aberta a quem soubesse a URL.
  httpServer.on('upgrade', (request, socket, head) => {
    const cookies = parseCookies(request.headers.cookie);
    const session = verifySession(cookies[COOKIE_NAME], config.sessionSecret);

    if (!session) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request));
  });

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.peerId = null;
    ws.floodCount = 0;
    ws.floodResetAt = Date.now() + FLOOD_WINDOW_MS;

    const send = (message) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
    };

    const fail = (code, message) => {
      send({ t: 'error', code, message });
      ws.close(code, message);
    };

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    /**
     * Os pedidos do SFU são perguntas com resposta, e não avisos: o navegador
     * fica esperando parâmetros para poder seguir. Por isso cada um carrega um
     * `rid`, que volta na resposta e deixa o cliente usar promessas.
     */
    async function handleRequest(message) {
      const peer = registry.get(ws.peerId);
      if (!peer?.media) throw new Error('sem mídia nesta sessão');

      switch (message.t) {
        case 'sfu-caps':
          return { rtpCapabilities: await peer.media.capabilities() };

        case 'sfu-transport':
          return peer.media.createTransport(message.direction === 'send' ? 'send' : 'recv');

        case 'sfu-connect': {
          const ok = await peer.media.connectTransport(message.transportId, message.dtlsParameters);
          if (!ok) throw new Error('transporte desconhecido');
          return { ok: true };
        }

        case 'sfu-produce': {
          if (!SLOTS.has(message.slot)) throw new Error('posição de trilha inválida');

          const producer = await peer.media.produce(message.transportId, {
            kind: message.kind,
            rtpParameters: message.rtpParameters,
            slot: message.slot,
          });
          if (!producer) throw new Error('transporte desconhecido');

          registry.addProducer(peer.id, {
            id: producer.id,
            slot: message.slot,
            kind: producer.kind,
          });

          return { id: producer.id };
        }

        case 'sfu-close-producer':
          peer.media.closeProducer(message.producerId);
          registry.removeProducer(peer.id, message.producerId);
          return { ok: true };

        case 'sfu-consume': {
          const owner = registry.ownerOfProducer(peer.roomId, message.producerId);
          const producer = owner?.media?.getProducer(message.producerId);
          if (!producer) throw new Error('essa trilha não existe mais');

          const consumer = await peer.media.consume(producer, message.rtpCapabilities);
          if (!consumer) throw new Error('este navegador não consegue receber essa trilha');

          return {
            id: consumer.id,
            producerId: producer.id,
            kind: consumer.kind,
            rtpParameters: consumer.rtpParameters,
            peerId: owner.id,
            slot: producer.appData.slot,
          };
        }

        case 'sfu-resume':
          await peer.media.resume(message.consumerId);
          return { ok: true };

        default:
          throw new Error('pedido desconhecido');
      }
    }

    ws.on('message', async (raw) => {
      const now = Date.now();
      if (now >= ws.floodResetAt) {
        ws.floodCount = 0;
        ws.floodResetAt = now + FLOOD_WINDOW_MS;
      }
      ws.floodCount += 1;
      if (ws.floodCount > FLOOD_MAX_MESSAGES) {
        fail(CLOSE_PROTOCOL, 'Mensagens demais em pouco tempo.');
        return;
      }

      let message;
      try {
        message = JSON.parse(raw);
      } catch {
        fail(CLOSE_PROTOCOL, 'Mensagem não é JSON válido.');
        return;
      }

      if (!message || typeof message.t !== 'string') {
        fail(CLOSE_PROTOCOL, 'Mensagem sem tipo.');
        return;
      }

      if (message.t === 'join') {
        if (ws.peerId) {
          fail(CLOSE_PROTOCOL, 'Este socket já entrou numa sala.');
          return;
        }

        const roomId = sanitizeRoomId(message.room);
        if (!roomId) {
          fail(CLOSE_PROTOCOL, 'Nome de sala inválido.');
          return;
        }

        const result = registry.join({
          roomId,
          nick: message.nick,
          send,
          media: sfu.createPeerMedia(roomId),
        });

        if (!result.ok) {
          fail(result.code, result.message);
          return;
        }

        ws.peerId = result.peer.id;
        return;
      }

      if (!ws.peerId) {
        fail(CLOSE_PROTOCOL, 'Entre numa sala antes de falar de mídia.');
        return;
      }

      if (message.t === 'state') {
        registry.setState(ws.peerId, { sharing: message.sharing, cam: message.cam });
        return;
      }

      // Prévia da tela para a lista de salas. Inválida é ignorada em silêncio:
      // não vale derrubar a transmissão de ninguém por causa de uma miniatura.
      if (message.t === 'thumb') {
        registry.setThumb(ws.peerId, message.data);
        return;
      }

      if (message.t.startsWith('sfu-')) {
        try {
          const data = await handleRequest(message);
          send({ t: 'reply', rid: message.rid, data });
        } catch (error) {
          // Falha de mídia não derruba o socket: a sala continua de pé e a
          // pessoa pode tentar transmitir de novo.
          send({ t: 'reply', rid: message.rid, error: error.message });
        }
        return;
      }

      // Tipo desconhecido é ignorado de propósito: permite adicionar mensagens
      // novas sem derrubar clientes de versão antiga.
    });

    const bye = () => {
      if (ws.peerId) registry.leave(ws.peerId);
      ws.peerId = null;
    };

    ws.on('close', bye);
    ws.on('error', bye);
  });

  // Proxies (Traefik no Easypanel) encerram conexão ociosa, e socket morto sem
  // evento de close deixaria fantasma na sala.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_MS);

  heartbeat.unref?.();
  wss.on('close', () => clearInterval(heartbeat));

  return { wss, registry };
}
