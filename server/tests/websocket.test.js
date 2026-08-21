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

async function startTestServer({ maxPeersPerRoom = 5 } = {}) {
  const config = loadConfig({
    ACCESS_PASSWORD: 'abacaxi',
    SESSION_SECRET: SECRET,
    MAX_PEERS_PER_ROOM: String(maxPeersPerRoom),
    NODE_ENV: 'development',
  });

  const server = createServer(createApp(config));
  const { wss } = attachSignaling(server, config);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const { port } = server.address();

  return {
    port,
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

test('a sinalização atravessa de um socket ao outro sem ser interpretada', async () => {
  const server = await startTestServer();
  const ana = client(server.url, validCookie());
  const bob = client(server.url, validCookie());

  try {
    await ana.opened();
    ana.send({ t: 'join', room: 'sala', nick: 'Ana' });
    const anaWelcome = await ana.next();

    await bob.opened();
    bob.send({ t: 'join', room: 'sala', nick: 'Bob' });
    const bobWelcome = await bob.next();

    const anaSawBob = await ana.next();
    assert.equal(anaSawBob.t, 'peer-join');
    assert.equal(anaSawBob.nick, 'Bob');

    // Um payload que nenhum servidor de sinalização deveria tentar entender.
    const payload = { description: { type: 'offer', sdp: 'v=0 conteudo opaco' } };
    ana.send({ t: 'signal', to: bobWelcome.selfId, data: payload });

    const relayed = await bob.next();
    assert.equal(relayed.t, 'signal');
    assert.equal(relayed.from, anaWelcome.selfId);
    assert.deepEqual(relayed.data, payload);
  } finally {
    ana.close();
    bob.close();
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
