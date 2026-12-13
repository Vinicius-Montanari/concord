/**
 * As peças puras do cliente que decidem o codec e contam qual está no ar.
 *
 * Moram em public/js porque rodam no navegador, mas não tocam DOM nem rede:
 * dá para exercitá-las aqui sem navegador.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { pickCodec, hardwareFromSenderCodecs } from '../../public/js/capture.js';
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
const H264_HIGH = {
  kind: 'video',
  mimeType: 'video/H264',
  parameters: { 'profile-level-id': '640032', 'packetization-mode': 1 },
};
const AV1 = { kind: 'video', mimeType: 'video/AV1', parameters: {} };
const VP8 = { kind: 'video', mimeType: 'video/VP8', parameters: {} };
const RTX = { kind: 'video', mimeType: 'video/rtx', parameters: { apt: 101 } };
const OPUS = { kind: 'audio', mimeType: 'audio/opus', parameters: {} };

const DEVICE = [OPUS, VP9, RTX, H264_CB, H264_MAIN, H264_HIGH, AV1, VP8];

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

/* ------------------------------------------- H.264 High pela placa de vídeo */

test('com codificador de hardware de H.264 High, o auto escolhe o High', () => {
  assert.equal(pickCodec('auto', DEVICE, new Set(['h264-high'])), H264_HIGH);
});

test('o High vence até um VP9 com hardware: é o caminho medido na placa', () => {
  assert.equal(pickCodec('auto', DEVICE, new Set(['h264-high', 'vp9'])), H264_HIGH);
});

test('sem o sinal de hardware o High nunca é escolhido, nem com H.264 pedido à mão', () => {
  // O receptor sempre decodifica High, então ele aparece nas capacidades da
  // sala mesmo em máquina sem codificador de hardware. Mandar High ali deixaria
  // o navegador sem codificador nenhum para o perfil, e a tela sairia preta.
  assert.equal(pickCodec('auto', DEVICE, new Set()), H264_CB);
  assert.equal(pickCodec('h264', DEVICE, new Set()), H264_CB);
});

test('H.264 pedido à mão usa o High quando há hardware', () => {
  assert.equal(pickCodec('h264', DEVICE, new Set(['h264-high'])), H264_HIGH);
});

test('o High só conta como hardware se o navegador sabe ENVIAR High', () => {
  const envio = [
    { mimeType: 'video/VP8' },
    { mimeType: 'video/H264', sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f' },
    { mimeType: 'video/H264', sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640032' },
  ];
  assert.deepEqual([...hardwareFromSenderCodecs(envio)], ['h264-high']);

  const soSoftware = envio.slice(0, 2);
  assert.deepEqual([...hardwareFromSenderCodecs(soSoftware)], []);
  assert.deepEqual([...hardwareFromSenderCodecs(undefined)], []);
});

/* ------------------------------------------- dica de conteúdo da captura */

import { DEFAULTS, PRIORITIES, chromiumMajor, screenContentHint } from '../../public/js/capture.js';

const UA = (versao) => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${versao}.0.0.0 Safari/537.36`;

test('a versão do Chromium sai do user agent, no navegador e no app', () => {
  assert.equal(chromiumMajor(UA(157)), 157);
  assert.equal(chromiumMajor('Mozilla/5.0 (Windows NT 10.0) concord-desktop/1.4.0 Chrome/156.0.8078.1 Electron/45.3.2 Safari/537.36'), 156);
  assert.equal(chromiumMajor('Mozilla/5.0 (Windows NT 10.0; rv:140.0) Gecko/20100101 Firefox/140.0'), null);
  assert.equal(chromiumMajor(undefined), null);
});

test('a dica "motion" só vai onde foi medida funcionando na placa', () => {
  // Sem ela, com a banda estimada por baixo, o Chrome corta quadros em vez de
  // resolução: 1 a 4 fps numa ultrawide com o jogo mexendo. Com ela no Chromium
  // 130 (Electron 33), a tela ia para o OpenH264, na CPU.
  assert.equal(screenContentHint(PRIORITIES.motion, { chromium: 156 }), 'motion');
  assert.equal(screenContentHint(PRIORITIES.motion, { chromium: 157 }), 'motion');
  assert.equal(screenContentHint(PRIORITIES.motion, { chromium: 130 }), '');
  assert.equal(screenContentHint(PRIORITIES.motion, { chromium: null }), '');
});

test('a dica "motion" não volta depois de a codificação cair para a CPU', () => {
  assert.equal(screenContentHint(PRIORITIES.motion, { chromium: 156, recusada: true }), '');
});

test('as outras prioridades mantêm a própria dica', () => {
  assert.equal(screenContentHint(PRIORITIES.balanced, { chromium: 156 }), '');
  assert.equal(screenContentHint(PRIORITIES.detail, { chromium: 156 }), 'detail');
  assert.equal(PRIORITIES[DEFAULTS.priority], PRIORITIES.motion);
});

/* ------------------------------------------------------- bitrate em Auto */

import { autoBitrateMbps, formatBitrate } from '../../public/js/capture.js';

test('Auto calcula o bitrate pelo tamanho e quadros reais da captura', () => {
  // Sem teto, o navegador começava em ~2 Mb/s e o codificador descartava
  // quadros: 4 a 25 fps oscilando, medido com espectador na mesma máquina.
  assert.equal(autoBitrateMbps('original', 60, { width: 3440, height: 1440 }), 20);
  assert.equal(autoBitrateMbps('1080p', 60, { width: 1920, height: 1080 }), 8);
  assert.equal(autoBitrateMbps('1080p', 30, null), 4);
});

test('Auto sem medida nem tamanho nominal cai num valor seguro', () => {
  assert.equal(autoBitrateMbps('original', 60, null), 12);
});

test('Auto aparece como Auto na lista', () => {
  assert.equal(formatBitrate(null), 'Auto');
});
