/**
 * As peças puras do cliente que decidem o codec e contam qual está no ar.
 *
 * Moram em public/js porque rodam no navegador, mas não tocam DOM nem rede:
 * dá para exercitá-las aqui sem navegador.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { pickCodec } from '../../public/js/capture.js';
import { createRateMeter, formatStats } from '../../public/js/stats.js';

const VP9 = { kind: 'video', mimeType: 'video/VP9', parameters: { 'profile-id': 0 } };
const H264_CB = {
  kind: 'video',
  mimeType: 'video/H264',
  parameters: { 'profile-level-id': '42e01f', 'packetization-mode': 1 },
};
const H264_MAIN = {
  kind: 'video',
  mimeType: 'video/H264',
  parameters: { 'profile-level-id': '4d0032', 'packetization-mode': 1 },
};
const AV1 = { kind: 'video', mimeType: 'video/AV1', parameters: {} };
const VP8 = { kind: 'video', mimeType: 'video/VP8', parameters: {} };
const RTX = { kind: 'video', mimeType: 'video/rtx', parameters: { apt: 101 } };
const OPUS = { kind: 'audio', mimeType: 'audio/opus', parameters: {} };

const DEVICE = [OPUS, VP9, RTX, H264_CB, H264_MAIN, AV1, VP8];

test('escolha explícita devolve aquele codec', () => {
  assert.equal(pickCodec('vp9', DEVICE, new Set()), VP9);
  assert.equal(pickCodec('av1', DEVICE, new Set()), AV1);
  assert.equal(pickCodec('vp8', DEVICE, new Set()), VP8);
});

test('H.264 explícito prefere o perfil baseline, o que todo hardware codifica', () => {
  assert.equal(pickCodec('h264', DEVICE, new Set()), H264_CB);
});

test('auto prefere o que a máquina codifica em hardware', () => {
  assert.equal(pickCodec('auto', DEVICE, new Set(['vp9'])), VP9);
  assert.equal(pickCodec('auto', DEVICE, new Set(['av1'])), AV1);
});

test('auto com vários em hardware fica com H.264, que todo mundo decodifica em hardware', () => {
  assert.equal(pickCodec('auto', DEVICE, new Set(['av1', 'vp9', 'h264'])), H264_CB);
});

test('auto sem hardware nenhum cai no H.264, o mais leve em software', () => {
  assert.equal(pickCodec('auto', DEVICE, new Set()), H264_CB);
});

test('codec que o navegador não tem é ignorado, sem quebrar', () => {
  const semAv1 = [OPUS, VP9, VP8];
  assert.equal(pickCodec('av1', semAv1, new Set()), VP9);
  assert.equal(pickCodec('auto', semAv1, new Set(['av1'])), VP9);
  assert.equal(pickCodec('auto', [], new Set()), null);
});

/** Um RTCStatsReport mínimo: Map com as entradas que o Chrome devolve. */
function report(entries) {
  return new Map(entries.map((entry) => [entry.id, entry]));
}

test('as estatísticas contam o codec e se o codificador é de hardware', () => {
  const measure = createRateMeter();

  const sample = measure(
    report([
      { id: 'c1', type: 'codec', mimeType: 'video/H264' },
      {
        id: 'o1',
        type: 'outbound-rtp',
        kind: 'video',
        codecId: 'c1',
        bytesSent: 0,
        timestamp: 0,
        framesPerSecond: 60,
        frameWidth: 2560,
        frameHeight: 1440,
        encoderImplementation: 'MediaFoundationVideoEncodeAccelerator',
        powerEfficientEncoder: true,
        qualityLimitationReason: 'none',
      },
    ]),
    'out'
  );

  assert.equal(sample.codec, 'H264');
  assert.equal(sample.hardware, true);
  assert.match(formatStats(sample), /H264 \(hardware\)/);
});

test('codificador em software aparece como tal', () => {
  const measure = createRateMeter();

  const sample = measure(
    report([
      { id: 'c1', type: 'codec', mimeType: 'video/VP9' },
      {
        id: 'o1',
        type: 'outbound-rtp',
        kind: 'video',
        codecId: 'c1',
        bytesSent: 0,
        timestamp: 0,
        encoderImplementation: 'libvpx',
        powerEfficientEncoder: false,
        qualityLimitationReason: 'cpu',
      },
    ]),
    'out'
  );

  assert.equal(sample.hardware, false);
  assert.match(formatStats(sample), /VP9 \(software\)/);
  assert.match(formatStats(sample), /travado pela CPU/);
});

test('sem saber se é hardware, mostra só o codec', () => {
  const measure = createRateMeter();

  const sample = measure(
    report([
      { id: 'c1', type: 'codec', mimeType: 'video/AV1' },
      { id: 'i1', type: 'inbound-rtp', kind: 'video', codecId: 'c1', bytesReceived: 0, timestamp: 0 },
    ]),
    'in'
  );

  assert.equal(sample.hardware, null);
  assert.equal(formatStats(sample), 'AV1');
});
