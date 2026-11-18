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
  assert.deepEqual(welcome.peers, [
    { id: 'aaa', nick: 'Ana', sharing: false, cam: false, producers: [] },
  ]);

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

test('a sala some quando o último sai, e o router dela é fechado junto', () => {
  const fechadas = [];
  const registry = createRoomRegistry({ maxPeersPerRoom: 5, onRoomEmpty: (id) => fechadas.push(id) });

  fakePeer(registry, 'sala', 'Ana', 'aaa');
  assert.equal(registry.roomCount, 1);

  registry.leave('aaa');
  assert.equal(registry.roomCount, 0);
  assert.equal(registry.peerCount, 0);
  // Sem isto, o router segura memória do worker para sempre.
  assert.deepEqual(fechadas, ['sala']);
});

test('sair da sala fecha a mídia daquela pessoa', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });
  let fechou = false;

  registry.join({
    roomId: 'sala',
    nick: 'Ana',
    id: 'aaa',
    send: () => {},
    media: { close: () => { fechou = true; } },
  });

  registry.leave('aaa');
  assert.equal(fechou, true);
});

test('sair duas vezes não quebra', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });

  fakePeer(registry, 'sala', 'Ana', 'aaa');
  assert.equal(registry.leave('aaa'), true);
  assert.equal(registry.leave('aaa'), false);
  assert.equal(registry.leave('nunca-existiu'), false);
});

test('uma trilha nova é anunciada à sala, menos a quem a produz', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });

  const ana = fakePeer(registry, 'sala', 'Ana', 'aaa');
  const bob = fakePeer(registry, 'sala', 'Bob', 'bbb');
  ana.inbox.length = 0;
  bob.inbox.length = 0;

  registry.addProducer('aaa', { id: 'p1', slot: 'screen-video', kind: 'video' });

  assert.deepEqual(bob.inbox, [
    { t: 'new-producer', peerId: 'aaa', id: 'p1', slot: 'screen-video', kind: 'video' },
  ]);
  assert.deepEqual(ana.inbox, []);
});

test('quem chega depois já recebe as trilhas que estão no ar', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });

  fakePeer(registry, 'sala', 'Ana', 'aaa');
  registry.addProducer('aaa', { id: 'p1', slot: 'screen-video', kind: 'video' });
  registry.addProducer('aaa', { id: 'p2', slot: 'screen-audio', kind: 'audio' });

  const bob = fakePeer(registry, 'sala', 'Bob', 'bbb');
  const ana = bob.inbox[0].peers.find((p) => p.id === 'aaa');

  assert.deepEqual(ana.producers, [
    { id: 'p1', slot: 'screen-video', kind: 'video' },
    { id: 'p2', slot: 'screen-audio', kind: 'audio' },
  ]);
});

test('fechar uma trilha avisa a sala', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });

  fakePeer(registry, 'sala', 'Ana', 'aaa');
  const bob = fakePeer(registry, 'sala', 'Bob', 'bbb');
  registry.addProducer('aaa', { id: 'p1', slot: 'screen-video', kind: 'video' });
  bob.inbox.length = 0;

  assert.equal(registry.removeProducer('aaa', 'p1'), true);
  assert.deepEqual(bob.inbox, [{ t: 'producer-closed', peerId: 'aaa', id: 'p1' }]);

  // A segunda vez não anuncia nada: a trilha já não existia.
  assert.equal(registry.removeProducer('aaa', 'p1'), false);
});

test('o dono de uma trilha é encontrado dentro da sala, e só dentro dela', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });

  fakePeer(registry, 'sala-a', 'Ana', 'aaa');
  fakePeer(registry, 'sala-b', 'Bob', 'bbb');
  registry.addProducer('aaa', { id: 'p1', slot: 'screen-video', kind: 'video' });

  assert.equal(registry.ownerOfProducer('sala-a', 'p1')?.id, 'aaa');
  // Pedir de outra sala não pode encontrar nada — seria vazamento de mídia.
  assert.equal(registry.ownerOfProducer('sala-b', 'p1'), null);
  assert.equal(registry.ownerOfProducer('sala-a', 'fantasma'), null);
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
  assert.equal(caio.inbox[0].peers.find((p) => p.id === 'aaa').sharing, true);
});

test('o apelido é higienizado na entrada, não só na exibição', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });

  fakePeer(registry, 'sala', 'Ana', 'aaa');
  fakePeer(registry, 'sala', '  Bob  ', 'bbb');

  assert.equal(registry.peersIn('sala').find((p) => p.id === 'bbb').nick, 'Bob');
});

test('a lista de salas conta gente e transmissões, sem expor apelidos', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });
  registry.join({ roomId: 'cs', nick: 'Ana', id: 'a', send: () => {} });
  registry.join({ roomId: 'cs', nick: 'Bia', id: 'b', send: () => {} });
  registry.join({ roomId: 'lol', nick: 'Caio', id: 'c', send: () => {} });
  registry.setState('a', { sharing: true, cam: false });

  const salas = registry.listRooms().sort((x, y) => x.id.localeCompare(y.id));
  assert.deepEqual(salas, [
    { id: 'cs', people: 2, sharing: 1, thumbAt: null },
    { id: 'lol', people: 1, sharing: 0, thumbAt: null },
  ]);

  registry.leave('c');
  assert.deepEqual(registry.listRooms().map((sala) => sala.id), ['cs']);
});

/* ------------------------------------------------------- prévia das salas */

// Um JPEG mínimo de verdade: começa com FF D8 FF.
const JPEG = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]).toString('base64');

test('quem transmite deixa uma prévia da sala, e só quem transmite', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });
  registry.join({ roomId: 'cs', nick: 'Ana', id: 'a', send: () => {} });
  registry.join({ roomId: 'cs', nick: 'Bia', id: 'b', send: () => {} });

  assert.equal(registry.setThumb('a', JPEG, 1000), false, 'sem transmitir não há prévia');

  registry.setState('a', { sharing: true, cam: false });
  assert.equal(registry.setThumb('a', JPEG, 2000), true);

  const thumb = registry.thumbOf('cs');
  assert.equal(thumb.at, 2000);
  assert.equal(thumb.data[0], 0xff);
  assert.equal(registry.listRooms()[0].thumbAt, 2000);
});

test('prévia que não é JPEG pequeno é recusada', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });
  registry.join({ roomId: 'cs', nick: 'Ana', id: 'a', send: () => {} });
  registry.setState('a', { sharing: true, cam: false });

  const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50]).toString('base64');
  const disfarcado = 'data:image/jpeg;base64,' + Buffer.from('<svg/>').toString('base64');
  const grande = 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(80_000)]).toString('base64');

  for (const dado of [png, disfarcado, grande, 42, null]) {
    assert.equal(registry.setThumb('a', dado), false);
  }
  assert.equal(registry.thumbOf('cs'), null);
});

test('parar de transmitir ou sair apaga a prévia', () => {
  const registry = createRoomRegistry({ maxPeersPerRoom: 5 });
  registry.join({ roomId: 'cs', nick: 'Ana', id: 'a', send: () => {} });
  registry.join({ roomId: 'cs', nick: 'Bia', id: 'b', send: () => {} });

  registry.setState('a', { sharing: true, cam: false });
  registry.setThumb('a', JPEG);
  registry.setState('a', { sharing: false, cam: false });
  assert.equal(registry.thumbOf('cs'), null);
  assert.equal(registry.listRooms()[0].thumbAt, null);

  registry.setState('b', { sharing: true, cam: false });
  registry.setThumb('b', JPEG);
  registry.leave('b');
  assert.equal(registry.thumbOf('cs'), null);
});
