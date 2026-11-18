/**
 * O vigia do codificador: quando refazer, quando avisar, quando deixar quieto.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createEncoderWatch, decideEncoder } from '../../public/js/capture.js';

const HIGH = { mimeType: 'video/H264', parameters: { 'profile-level-id': '640032' } };
const BASE = { mimeType: 'video/H264', parameters: { 'profile-level-id': '42e01f' } };

test('só vigia quando a transmissão começou na placa', () => {
  assert.equal(createEncoderWatch(BASE, 0), null);
  assert.equal(createEncoderWatch(null, 0), null);
  assert.ok(createEncoderWatch(HIGH, 0));
});

test('na placa, nada a fazer', () => {
  const w = createEncoderWatch(HIGH, 0);
  assert.equal(decideEncoder(w, { hardware: true }, 60_000).acao, 'nada');
  assert.equal(decideEncoder(w, { hardware: null }, 60_000).acao, 'nada');
});

test('caiu para a CPU: refaz, mas espera entre uma tentativa e outra', () => {
  let w = createEncoderWatch(HIGH, 0);

  // Logo depois de começar, o codificador ainda está subindo: espera.
  assert.equal(decideEncoder(w, { hardware: false }, 5_000).acao, 'nada');

  let r = decideEncoder(w, { hardware: false }, 25_000);
  assert.equal(r.acao, 'refazer');
  assert.equal(r.primeira, true);
  w = r.watch;

  assert.equal(decideEncoder(w, { hardware: false }, 30_000).acao, 'nada');

  r = decideEncoder(w, { hardware: false }, 50_000);
  assert.equal(r.acao, 'refazer');
  assert.equal(r.primeira, false);
});

test('depois de 3 tentativas avisa uma vez e para de insistir', () => {
  let w = createEncoderWatch(HIGH, 0);
  let t = 0;
  for (let i = 0; i < 3; i += 1) {
    t += 25_000;
    const r = decideEncoder(w, { hardware: false }, t);
    assert.equal(r.acao, 'refazer');
    w = r.watch;
  }

  t += 25_000;
  let r = decideEncoder(w, { hardware: false }, t);
  assert.equal(r.acao, 'avisar');
  w = r.watch;

  r = decideEncoder(w, { hardware: false }, t + 60_000);
  assert.equal(r.acao, 'nada');
});
