import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CLOSE_ROOM_FULL,
  createRoomRegistry,
  sanitizeNick,
  sanitizeRoomId,
} from '../signaling.js';

/** Peer de mentira: guarda o que recebeu, para os testes rodarem sem socket. */
function fakePeer(registry, roomId, nick, id) {
  const inbox = [];
  const result = registry.join({ roomId, nick, id, send: (message) => inbox.push(message) });
  return { ...result, inbox, last: () => inbox.at(-1) };
}

test('sanitizeRoomId normaliza o que vem da URL', () => {
  assert.equal(sanitizeRoomId('LoL'), 'lol');
  assert.equal(sanitizeRoomId('  sala-1 '), 'sala-1');
  assert.equal(sanitizeRoomId('sala/../etc'), 'salaetc');
  assert.equal(sanitizeRoomId('a'.repeat(80)).length, 40);
});

test('sanitizeRoomId recusa sala sem nome utilizável', () => {
  assert.equal(sanitizeRoomId('///'), null);
  assert.equal(sanitizeRoomId(''), null);
  assert.equal(sanitizeRoomId(undefined), null);
});

test('sanitizeNick apara o que iria bagunçar a tela alheia', () => {
  assert.equal(sanitizeNick('  Vini  '), 'Vini');
  assert.equal(sanitizeNick('Vi\u0000ni'), 'Vini');
  assert.equal(sanitizeNick('a'.repeat(50)).length, 24);
  assert.equal(sanitizeNick('\u202Eoborp'), 'oborp');
  assert.equal(sanitizeNick('espaço\u200bzero'), 'espaçozero');
  assert.equal(sanitizeNick(''), 'Convidado');
  assert.equal(sanitizeNick(undefined), 'Convidado');
});

test('quem entra recebe welcome com quem já estava', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });

  const ana = fakePeer(registry, 'sala', 'Ana', 'aaa');
  const bob = fakePeer(registry, 'sala', 'Bob', 'bbb');

  const welcome = bob.inbox[0];
  assert.equal(welcome.t, 'welcome');
  assert.equal(welcome.selfId, 'bbb');
  assert.equal(welcome.room, 'sala');
  assert.deepEqual(welcome.peers, [{ id: 'aaa', nick: 'Ana', sharing: false, cam: false }]);

  // Ana é avisada; ela mesma não recebe o próprio peer-join.
  assert.equal(ana.last().t, 'peer-join');
  assert.equal(ana.last().id, 'bbb');
  assert.equal(bob.inbox.filter((m) => m.t === 'peer-join').length, 0);
});

test('salas diferentes não se enxergam', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });

  fakePeer(registry, 'sala-a', 'Ana', 'aaa');
  const bob = fakePeer(registry, 'sala-b', 'Bob', 'bbb');

  assert.deepEqual(bob.inbox[0].peers, []);
  assert.equal(registry.roomCount, 2);
});

test('a sala cheia recusa o próximo com código próprio', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 2 });

  fakePeer(registry, 'sala', 'Ana', 'aaa');
  fakePeer(registry, 'sala', 'Bob', 'bbb');

  const terceiro = registry.join({ roomId: 'sala', nick: 'Caio', send: () => {} });

  assert.equal(terceiro.ok, false);
  assert.equal(terceiro.code, CLOSE_ROOM_FULL);
  assert.match(terceiro.message, /2 pessoas/);
  assert.equal(registry.peerCount, 2);
});

test('sair avisa os outros e libera vaga', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 2 });

  const ana = fakePeer(registry, 'sala', 'Ana', 'aaa');
  fakePeer(registry, 'sala', 'Bob', 'bbb');

  assert.equal(registry.leave('bbb'), true);
  assert.deepEqual(ana.last(), { t: 'peer-leave', id: 'bbb' });

  assert.equal(registry.join({ roomId: 'sala', nick: 'Caio', send: () => {} }).ok, true);
});

test('a sala some quando o último sai', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });

  fakePeer(registry, 'sala', 'Ana', 'aaa');
  assert.equal(registry.roomCount, 1);

  registry.leave('aaa');
  assert.equal(registry.roomCount, 0);
  assert.equal(registry.peerCount, 0);
});

test('sair duas vezes não quebra', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });

  fakePeer(registry, 'sala', 'Ana', 'aaa');
  assert.equal(registry.leave('aaa'), true);
  assert.equal(registry.leave('aaa'), false);
  assert.equal(registry.leave('nunca-existiu'), false);
});

test('o repasse entrega ao destinatário e a mais ninguém', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });

  const ana = fakePeer(registry, 'sala', 'Ana', 'aaa');
  const bob = fakePeer(registry, 'sala', 'Bob', 'bbb');
  const caio = fakePeer(registry, 'sala', 'Caio', 'ccc');

  ana.inbox.length = 0;
  bob.inbox.length = 0;
  caio.inbox.length = 0;

  assert.equal(registry.relay('aaa', 'bbb', { sdp: 'opaco' }), true);

  assert.deepEqual(bob.inbox, [{ t: 'signal', from: 'aaa', data: { sdp: 'opaco' } }]);
  assert.deepEqual(caio.inbox, []);
  assert.deepEqual(ana.inbox, []);
});

test('o repasse não atravessa salas', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });

  fakePeer(registry, 'sala-a', 'Ana', 'aaa');
  const bob = fakePeer(registry, 'sala-b', 'Bob', 'bbb');
  bob.inbox.length = 0;

  assert.equal(registry.relay('aaa', 'bbb', { sdp: 'x' }), false);
  assert.deepEqual(bob.inbox, []);
});

test('o repasse para um id inexistente falha em silêncio', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });

  fakePeer(registry, 'sala', 'Ana', 'aaa');
  assert.equal(registry.relay('aaa', 'fantasma', { sdp: 'x' }), false);
  assert.equal(registry.relay('fantasma', 'aaa', { sdp: 'x' }), false);
});

test('o estado de transmissão chega aos outros e entra no welcome de quem chega depois', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });

  const ana = fakePeer(registry, 'sala', 'Ana', 'aaa');
  const bob = fakePeer(registry, 'sala', 'Bob', 'bbb');
  bob.inbox.length = 0;

  registry.setState('aaa', { sharing: true, cam: false });

  assert.deepEqual(bob.inbox, [{ t: 'peer-state', id: 'aaa', sharing: true, cam: false }]);
  assert.equal(ana.inbox.filter((m) => m.t === 'peer-state').length, 0);

  const caio = fakePeer(registry, 'sala', 'Caio', 'ccc');
  const anaNoWelcome = caio.inbox[0].peers.find((p) => p.id === 'aaa');
  assert.equal(anaNoWelcome.sharing, true);
});

test('o apelido é higienizado na entrada, não só na exibição', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });

  fakePeer(registry, 'sala', 'Ana', 'aaa');
  fakePeer(registry, 'sala', '  Bob  ', 'bbb');

  const bobNaSala = registry.peersIn('sala').find((p) => p.id === 'bbb');
  assert.equal(bobNaSala.nick, 'Bob');
});
