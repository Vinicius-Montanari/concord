/**
 * Integração da sinalização: servidor de verdade, sockets de verdade.
 *
 * Os testes de `signaling.test.js` cobrem a lógica de sala sem socket. Aqui a
 * pergunta é outra: o handshake barra quem não tem cookie? Sem esta camada, a
 * senha protegeria o HTML e deixaria a sinalização aberta.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocket } from 'ws';

import { createApp } from '../index.js';
import { attachSignaling } from '../signaling.js';
import { loadConfig } from '../config.js';
import { COOKIE_NAME, signSession } from '../auth.js';

const SECRET = 'segredo-de-integracao';

/**
 * Dublê do SFU: devolve valores fixos sem subir worker.
 *
 * O que estes testes verificam é o protocolo — quem pode pedir o quê, o que
 * volta, quem é avisado. O worker de verdade tem teste próprio, porque subir um
 * por caso deixaria a suíte lenta sem cobrir nada a mais aqui.
 */
function fakeSfu() {
  const fechadas = [];

  return {
    salasFechadas: fechadas,
    closeRoom: (roomId) => fechadas.push(roomId),
    createPeerMedia() {
      const producers = new Map();

      return {
        capabilities: async () => ({ codecs: ['fake'] }),
        createTransport: async (direction) => ({ id: `t-${direction}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} }),
        connectTransport: async () => true,
        produce: async (transportId, { kind, slot }) => {
          const producer = { id: `p-${slot}`, kind, appData: { slot } };
          producers.set(producer.id, producer);
          return producer;
        },
        closeProducer: (id) => producers.delete(id),
        getProducer: (id) => producers.get(id) ?? null,
        consume: async (producer) => ({
          id: `c-${producer.id}`,
          kind: producer.kind,
          rtpParameters: { fake: true },
        }),
        resume: async () => true,
        close: () => producers.clear(),
      };
    },
  };
}

async function startTestServer({ maxPeersPerRoom = 5 } = {}) {
  const config = loadConfig({
    ACCESS_PASSWORD: 'abacaxi',
    SESSION_SECRET: SECRET,
    MAX_PEERS_PER_ROOM: String(maxPeersPerRoom),
    NODE_ENV: 'development',
  });

  const sfu = fakeSfu();
  const server = createServer(createApp(config));
  const { wss } = attachSignaling(server, config, sfu);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const { port } = server.address();

  return {
    port,
    sfu,
    url: `ws://127.0.0.1:${port}/`,
    async stop() {
      // `server.close()` espera toda conexão terminar, e WebSocket não termina
      // sozinho. Sem derrubar antes, o teste fica pendurado para sempre.
      for (const socket of wss.clients) socket.terminate();
      wss.close();
      server.closeAllConnections();

      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function validCookie() {
  return `${COOKIE_NAME}=${signSession(SECRET, { ttlDays: 1 })}`;
}

/**
 * Socket com fila de mensagens, para esperar por uma sem depender de timing.
 *
 * `open` e `close` viram promessas na construção, não na hora de esperar: com
 * dois clientes, o segundo abre enquanto o teste ainda espera pelo primeiro, e
 * um listener registrado depois do evento nunca dispara.
 */
function client(url, cookie) {
  const socket = new WebSocket(url, { headers: cookie ? { Cookie: cookie } : {} });
  const queue = [];
  const waiters = [];

  socket.on('message', (raw) => {
    const message = JSON.parse(raw);
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else queue.push(message);
  });

  const opened = new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });

  // Um handshake recusado rejeita esta promessa; nem todo teste a espera.
  opened.catch(() => {});

  const closed = new Promise((resolve) => {
    socket.once('close', (code, reason) => resolve({ code, reason: String(reason) }));
  });

  return {
    socket,
    send: (message) => socket.send(JSON.stringify(message)),
    next() {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      return new Promise((resolve) => waiters.push(resolve));
    },
    opened: () => opened,
    closed: () => closed,
    close: () => socket.close(),
  };
}

test('o handshake recusa quem não tem cookie', async () => {
  const server = await startTestServer();

  try {
    const anonymous = client(server.url, null);
    await assert.rejects(anonymous.opened(), /401/);
  } finally {
    await server.stop();
  }
});

test('o handshake recusa cookie com assinatura inválida', async () => {
  const server = await startTestServer();

  try {
    const forged = client(server.url, `${COOKIE_NAME}=payload.assinaturafalsa`);
    await assert.rejects(forged.opened(), /401/);
  } finally {
    await server.stop();
  }
});

test('com cookie válido, entrar na sala devolve welcome', async () => {
  const server = await startTestServer();
  const ana = client(server.url, validCookie());

  try {
    await ana.opened();
    ana.send({ t: 'join', room: 'sala', nick: 'Ana' });

    const welcome = await ana.next();
    assert.equal(welcome.t, 'welcome');
    assert.equal(welcome.room, 'sala');
    assert.deepEqual(welcome.peers, []);
    assert.equal(typeof welcome.selfId, 'string');
  } finally {
    ana.close();
    await server.stop();
  }
});

/** Manda um pedido do SFU e espera a resposta correlacionada pelo `rid`. */
async function pedir(cliente, mensagem) {
  const rid = Math.floor(Math.random() * 1e9);
  cliente.send({ ...mensagem, rid });

  for (;;) {
    const resposta = await cliente.next();
    if (resposta.t === 'reply' && resposta.rid === rid) return resposta;
  }
}

test('o SFU só atende quem já entrou numa sala', async () => {
  const server = await startTestServer();
  const intruso = client(server.url, validCookie());

  try {
    await intruso.opened();
    intruso.send({ t: 'sfu-caps', rid: 1 });

    const { code } = await intruso.closed();
    assert.equal(code, 4003);
  } finally {
    await server.stop();
  }
});

test('produzir uma trilha anuncia ela à sala e permite consumi-la', async () => {
  const server = await startTestServer();
  const ana = client(server.url, validCookie());
  const bob = client(server.url, validCookie());

  try {
    await ana.opened();
    ana.send({ t: 'join', room: 'sala', nick: 'Ana' });
    const anaWelcome = await ana.next();

    await bob.opened();
    bob.send({ t: 'join', room: 'sala', nick: 'Bob' });
    await bob.next();
    await ana.next(); // peer-join do Bob

    const transporte = await pedir(ana, { t: 'sfu-transport', direction: 'send' });
    assert.ok(transporte.data.id);

    const produzido = await pedir(ana, {
      t: 'sfu-produce',
      transportId: transporte.data.id,
      kind: 'video',
      rtpParameters: {},
      slot: 'screen-video',
    });
    assert.ok(produzido.data.id);

    // Bob é avisado sem ter pedido nada.
    const aviso = await bob.next();
    assert.equal(aviso.t, 'new-producer');
    assert.equal(aviso.peerId, anaWelcome.selfId);
    assert.equal(aviso.slot, 'screen-video');

    await pedir(bob, { t: 'sfu-transport', direction: 'recv' });
    const consumido = await pedir(bob, {
      t: 'sfu-consume',
      producerId: produzido.data.id,
      rtpCapabilities: {},
    });

    assert.equal(consumido.data.producerId, produzido.data.id);
    assert.equal(consumido.data.peerId, anaWelcome.selfId);
    assert.equal(consumido.data.slot, 'screen-video');
  } finally {
    ana.close();
    bob.close();
    await server.stop();
  }
});

test('uma posição de trilha inventada é recusada', async () => {
  const server = await startTestServer();
  const ana = client(server.url, validCookie());

  try {
    await ana.opened();
    ana.send({ t: 'join', room: 'sala', nick: 'Ana' });
    await ana.next();

    const transporte = await pedir(ana, { t: 'sfu-transport', direction: 'send' });
    const resposta = await pedir(ana, {
      t: 'sfu-produce',
      transportId: transporte.data.id,
      kind: 'video',
      rtpParameters: {},
      slot: 'tela-inteira-do-vizinho',
    });

    assert.match(resposta.error, /posição de trilha inválida/);
  } finally {
    ana.close();
    await server.stop();
  }
});

test('falha de mídia responde com erro sem derrubar o socket', async () => {
  const server = await startTestServer();
  const ana = client(server.url, validCookie());

  try {
    await ana.opened();
    ana.send({ t: 'join', room: 'sala', nick: 'Ana' });
    await ana.next();

    const resposta = await pedir(ana, {
      t: 'sfu-consume',
      producerId: 'nunca-existiu',
      rtpCapabilities: {},
    });
    assert.match(resposta.error, /não existe mais/);

    // A sala continua de pé: dá para pedir outra coisa logo em seguida.
    const caps = await pedir(ana, { t: 'sfu-caps' });
    assert.ok(caps.data.rtpCapabilities);
  } finally {
    ana.close();
    await server.stop();
  }
});

test('mudança de estado é anunciada à sala', async () => {
  const server = await startTestServer();
  const ana = client(server.url, validCookie());
  const bob = client(server.url, validCookie());

  try {
    await ana.opened();
    ana.send({ t: 'join', room: 'sala', nick: 'Ana' });
    const anaWelcome = await ana.next();

    await bob.opened();
    bob.send({ t: 'join', room: 'sala', nick: 'Bob' });
    await bob.next();
    await ana.next(); // peer-join do Bob

    ana.send({ t: 'state', sharing: true, cam: false });

    const state = await bob.next();
    assert.deepEqual(state, { t: 'peer-state', id: anaWelcome.selfId, sharing: true, cam: false });
  } finally {
    ana.close();
    bob.close();
    await server.stop();
  }
});

test('a sala cheia fecha o excedente com o código 4002', async () => {
  const server = await startTestServer({ maxPeersPerRoom: 1 });
  const ana = client(server.url, validCookie());
  const bob = client(server.url, validCookie());

  try {
    await ana.opened();
    ana.send({ t: 'join', room: 'sala', nick: 'Ana' });
    await ana.next();

    await bob.opened();
    bob.send({ t: 'join', room: 'sala', nick: 'Bob' });

    const error = await bob.next();
    assert.equal(error.t, 'error');
    assert.equal(error.code, 4002);

    const { code } = await bob.closed();
    assert.equal(code, 4002);
  } finally {
    ana.close();
    await server.stop();
  }
});

test('sinalizar antes de entrar na sala derruba o socket', async () => {
  const server = await startTestServer();
  const intruso = client(server.url, validCookie());

  try {
    await intruso.opened();
    intruso.send({ t: 'signal', to: 'qualquer', data: {} });

    const { code } = await intruso.closed();
    assert.equal(code, 4003);
  } finally {
    await server.stop();
  }
});

test('sair da sala avisa quem ficou', async () => {
  const server = await startTestServer();
  const ana = client(server.url, validCookie());
  const bob = client(server.url, validCookie());

  try {
    await ana.opened();
    ana.send({ t: 'join', room: 'sala', nick: 'Ana' });
    await ana.next();

    await bob.opened();
    bob.send({ t: 'join', room: 'sala', nick: 'Bob' });
    const bobWelcome = await bob.next();
    await ana.next(); // peer-join

    bob.close();

    const leave = await ana.next();
    assert.deepEqual(leave, { t: 'peer-leave', id: bobWelcome.selfId });
  } finally {
    ana.close();
    await server.stop();
  }
});

test('o healthcheck informa a versão em execução', async () => {
  const server = await startTestServer();

  try {
    const resposta = await fetch(`http://127.0.0.1:${server.port}/healthz`);
    const corpo = await resposta.json();

    assert.equal(corpo.ok, true);
    assert.equal(typeof corpo.uptime, 'number');
    // Sem a variável do build, "desconhecido" cortado em 7 letras. O que
    // importa é o campo existir sempre: é ele que responde "o deploy pegou?".
    assert.equal(typeof corpo.version, 'string');
    assert.ok(corpo.version.length > 0);
  } finally {
    await server.stop();
  }
});
