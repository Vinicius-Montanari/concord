/**
 * Salas em memória e repasse de sinalização.
 *
 * O servidor é um carteiro: nunca interpreta SDP nem candidatos ICE. Recebe um
 * envelope com destinatário, confere que remetente e destinatário estão na
 * mesma sala, e entrega o conteúdo opaco.
 *
 * `createRoomRegistry` é a lógica pura, testável sem socket nenhum.
 * `attachSignaling` é a fiação com o `ws`.
 */

import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { COOKIE_NAME, parseCookies, verifySession } from './auth.js';

export const CLOSE_UNAUTHORIZED = 4001;
export const CLOSE_ROOM_FULL = 4002;
export const CLOSE_PROTOCOL = 4003;

const HEARTBEAT_MS = 30_000;
const MAX_PAYLOAD_BYTES = 64 * 1024;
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

export function createRoomRegistry({ maxPeersPerRoom = 5 } = {}) {
  const rooms = new Map(); // roomId -> Map<peerId, peer>
  const index = new Map(); // peerId -> { roomId, peer }

  function publicView(peer) {
    return { id: peer.id, nick: peer.nick, sharing: peer.sharing, cam: peer.cam };
  }

  function broadcast(roomId, message, exceptId = null) {
    const room = rooms.get(roomId);
    if (!room) return;

    for (const peer of room.values()) {
      if (peer.id !== exceptId) peer.send(message);
    }
  }

  return {
    /**
     * Coloca um peer na sala. `send` é injetado para que os testes observem as
     * mensagens sem abrir socket.
     */
    join({ roomId, nick, send, id = randomBytes(8).toString('hex') }) {
      const room = rooms.get(roomId) ?? new Map();

      if (room.size >= maxPeersPerRoom) {
        return {
          ok: false,
          code: CLOSE_ROOM_FULL,
          message: `A sala está cheia (limite de ${maxPeersPerRoom} pessoas).`,
        };
      }

      const peer = { id, nick: sanitizeNick(nick), send, sharing: false, cam: false, roomId };

      const others = [...room.values()].map(publicView);

      room.set(id, peer);
      rooms.set(roomId, room);
      index.set(id, peer);

      peer.send({ t: 'welcome', selfId: id, room: roomId, peers: others });
      broadcast(roomId, { t: 'peer-join', ...publicView(peer) }, id);

      return { ok: true, peer };
    },

    /** Tira o peer da sala e apaga a sala quando o último sai. */
    leave(peerId) {
      const peer = index.get(peerId);
      if (!peer) return false;

      index.delete(peerId);

      const room = rooms.get(peer.roomId);
      if (room) {
        room.delete(peerId);
        if (room.size === 0) rooms.delete(peer.roomId);
        else broadcast(peer.roomId, { t: 'peer-leave', id: peerId });
      }

      return true;
    },

    /**
     * Repassa `data` de um peer a outro da mesma sala. Conteúdo nunca é lido —
     * a checagem é só de origem e destino.
     */
    relay(fromId, toId, data) {
      const from = index.get(fromId);
      const to = index.get(toId);

      if (!from || !to || from.roomId !== to.roomId) return false;

      to.send({ t: 'signal', from: fromId, data });
      return true;
    },

    /** Marca quem está transmitindo tela e/ou câmera e avisa a sala. */
    setState(peerId, { sharing, cam }) {
      const peer = index.get(peerId);
      if (!peer) return false;

      peer.sharing = Boolean(sharing);
      peer.cam = Boolean(cam);

      broadcast(peer.roomId, { t: 'peer-state', id: peerId, sharing: peer.sharing, cam: peer.cam }, peerId);
      return true;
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

export function attachSignaling(httpServer, config) {
  const registry = createRoomRegistry({ maxPeersPerRoom: config.maxPeersPerRoom });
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

    ws.on('message', (raw) => {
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

        const result = registry.join({ roomId, nick: message.nick, send });
        if (!result.ok) {
          fail(result.code, result.message);
          return;
        }

        ws.peerId = result.peer.id;
        return;
      }

      if (!ws.peerId) {
        fail(CLOSE_PROTOCOL, 'Entre numa sala antes de sinalizar.');
        return;
      }

      switch (message.t) {
        case 'signal':
          if (typeof message.to === 'string' && message.data) {
            registry.relay(ws.peerId, message.to, message.data);
          }
          break;

        case 'state':
          registry.setState(ws.peerId, { sharing: message.sharing, cam: message.cam });
          break;

        default:
          // Tipo desconhecido é ignorado de propósito: permite adicionar
          // mensagens novas sem derrubar clientes de versão antiga.
          break;
      }
    });

    ws.on('close', () => {
      if (ws.peerId) registry.leave(ws.peerId);
    });

    ws.on('error', () => {
      if (ws.peerId) registry.leave(ws.peerId);
    });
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
