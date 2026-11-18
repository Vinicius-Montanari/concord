/**
 * A lógica da barra lateral de salas: histórico de recentes e montagem das
 * listas. Mora em public/js porque roda no navegador, mas não toca DOM.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_RECENTES,
  parseRecents,
  recordVisit,
  relativeTime,
  buildSidebar,
} from '../../public/js/rooms.js';

const MIN = 60_000;
const HORA = 60 * MIN;
const DIA = 24 * HORA;
const AGORA = Date.UTC(2026, 10, 17, 15, 0, 0);

test('visitar põe a sala no topo, sem repetir', () => {
  let lista = [];
  lista = recordVisit(lista, 'lol', AGORA - 2 * HORA);
  lista = recordVisit(lista, 'cs', AGORA - HORA);
  lista = recordVisit(lista, 'lol', AGORA);

  assert.deepEqual(lista, [
    { id: 'lol', at: AGORA },
    { id: 'cs', at: AGORA - HORA },
  ]);
});

test('guarda só as últimas salas', () => {
  let lista = [];
  for (let i = 0; i < MAX_RECENTES + 4; i += 1) lista = recordVisit(lista, `sala-${i}`, AGORA + i);
  assert.equal(lista.length, MAX_RECENTES);
  assert.equal(lista[0].id, `sala-${MAX_RECENTES + 3}`);
});

test('histórico corrompido ou adulterado vira lista limpa', () => {
  assert.deepEqual(parseRecents(null), []);
  assert.deepEqual(parseRecents('{lixo'), []);
  assert.deepEqual(parseRecents('{"id":"x"}'), []);
  assert.deepEqual(
    parseRecents(JSON.stringify([{ id: 'lol', at: 5 }, { id: '<script>', at: 6 }, { id: 'cs' }, 'x', { id: 'ok', at: 7 }])),
    [{ id: 'lol', at: 5 }, { id: 'ok', at: 7 }]
  );
});

test('tempo relativo em português', () => {
  assert.equal(relativeTime(AGORA - 20_000, AGORA), 'agora');
  assert.equal(relativeTime(AGORA - 5 * MIN, AGORA), 'há 5 min');
  assert.equal(relativeTime(AGORA - 2 * HORA, AGORA), 'há 2 h');
  assert.equal(relativeTime(AGORA - 1.2 * DIA, AGORA), 'ontem');
  assert.equal(relativeTime(AGORA - 3 * DIA, AGORA), 'há 3 dias');
  assert.equal(relativeTime(AGORA - 15 * DIA, AGORA), 'há 2 semanas');
  assert.equal(relativeTime(AGORA - 90 * DIA, AGORA), 'há 3 meses');
});

test('a barra lateral: salas com gente, a atual marcada, recentes sem repetir', () => {
  const live = [
    { id: 'lol', people: 4, sharing: 1, thumbAt: 99 },
    { id: 'cs', people: 2, sharing: 0, thumbAt: null },
  ];
  const recents = [
    { id: 'cs', at: AGORA - HORA },
    { id: 'valorant', at: AGORA - 2 * HORA },
    { id: 'filme', at: AGORA - DIA - HORA },
  ];

  const barra = buildSidebar({ live, recents, current: 'cs', query: '', now: AGORA });

  assert.deepEqual(barra.live.map((s) => [s.id, s.current]), [['lol', false], ['cs', true]]);
  assert.equal(barra.live[0].thumbAt, 99);
  // Quem já aparece com gente agora não se repete nas recentes.
  assert.deepEqual(barra.recent.map((s) => [s.id, s.quando]), [['valorant', 'há 2 h'], ['filme', 'ontem']]);
});

test('a sala atual aparece mesmo antes de a lista do servidor chegar', () => {
  const barra = buildSidebar({ live: [], recents: [], current: 'nova', query: '', now: AGORA });
  assert.deepEqual(barra.live, [{ id: 'nova', people: 1, sharing: 0, thumbAt: null, current: true }]);
});

test('a busca filtra as duas listas pelo nome', () => {
  const barra = buildSidebar({
    live: [{ id: 'lol', people: 2, sharing: 0, thumbAt: null }, { id: 'cs', people: 1, sharing: 0, thumbAt: null }],
    recents: [{ id: 'lol-2', at: AGORA }, { id: 'filme', at: AGORA }],
    current: 'cs',
    query: ' LoL ',
    now: AGORA,
  });

  assert.deepEqual(barra.live.map((s) => s.id), ['lol']);
  assert.deepEqual(barra.recent.map((s) => s.id), ['lol-2']);
});
