/**
 * O worker de mídia de verdade.
 *
 * `websocket.test.js` usa um dublê do SFU para testar o protocolo depressa.
 * Aqui a pergunta é outra: o mediasoup sobe nesta máquina, abre a porta e
 * devolve parâmetros que um navegador aceitaria? É o teste que pega binário
 * incompatível, porta ocupada e codec faltando — falhas que só aparecem no
 * deploy.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createSfu } from '../sfu.js';

const CONFIG = {
  // Porta alta e específica para não brigar com nada em uso na máquina.
  mediaPort: 45871,
  announcedIp: '127.0.0.1',
  initialBitrate: 12_000_000,
};

test('o worker sobe e o router oferece os codecs que o projeto usa', async () => {
  const sfu = await createSfu(CONFIG);

  try {
    const media = sfu.createPeerMedia('sala');
    const capabilities = await media.capabilities();

    const mimeTypes = capabilities.codecs.map((codec) => codec.mimeType.toLowerCase());

    // VP9 é o que faz diferença em conteúdo de tela; opus estéreo casa com o
    // que o capturador nativo entrega.
    assert.ok(mimeTypes.includes('video/vp9'), 'VP9 deveria estar disponível');
    assert.ok(mimeTypes.includes('video/vp8'), 'VP8 é a queda de segurança');
    assert.ok(mimeTypes.includes('audio/opus'), 'opus deveria estar disponível');

    media.close();
  } finally {
    await sfu.close();
  }
});

test('o VP9 oferecido é o perfil 0, o de 8 bits', async () => {
  const sfu = await createSfu(CONFIG);

  try {
    const media = sfu.createPeerMedia('sala');
    const { codecs } = await media.capabilities();

    const vp9 = codecs.filter((codec) => codec.mimeType.toLowerCase() === 'video/vp9');
    assert.ok(vp9.length > 0, 'VP9 deveria estar disponível');

    // O perfil 2 é o de 10 bits. O mediasoup-client casa o perfil do VP9 de
    // forma estrita, então oferecer só ele obriga o Chrome a codificar 10 bits
    // em software — e a captura de tela vive travada pela CPU.
    for (const codec of vp9) {
      assert.equal(codec.parameters['profile-id'] ?? 0, 0);
    }

    media.close();
  } finally {
    await sfu.close();
  }
});

test('há codecs com codificador de hardware comum: H.264 e AV1', async () => {
  const sfu = await createSfu(CONFIG);

  try {
    const media = sfu.createPeerMedia('sala');
    const { codecs } = await media.capabilities();

    const h264 = codecs.find((codec) => codec.mimeType.toLowerCase() === 'video/h264');
    assert.ok(h264, 'H.264 deveria estar disponível');
    // Sem isto o nível anunciado (3.1) limita o que o outro lado aceita
    // receber, e 1440p60 passa do teto do nível.
    assert.equal(h264.parameters['level-asymmetry-allowed'], 1);

    // O High é o perfil que o Chrome entrega à placa de vídeo (Media
    // Foundation); o baseline vai para o OpenH264, em software.
    assert.ok(
      codecs.some(
        (codec) =>
          codec.mimeType.toLowerCase() === 'video/h264' &&
          /^64/i.test(codec.parameters['profile-level-id'] ?? '')
      ),
      'H.264 High deveria estar disponível'
    );

    assert.ok(
      codecs.some((codec) => codec.mimeType.toLowerCase() === 'video/av1'),
      'AV1 deveria estar disponível'
    );

    media.close();
  } finally {
    await sfu.close();
  }
});

test('um transporte nasce com candidatos anunciando o endereço configurado', async () => {
  const sfu = await createSfu(CONFIG);

  try {
    const media = sfu.createPeerMedia('sala');
    const transport = await media.createTransport('send');

    assert.ok(transport.id);
    assert.ok(transport.iceParameters.usernameFragment);
    assert.ok(transport.dtlsParameters.fingerprints.length > 0);
    assert.ok(transport.iceCandidates.length > 0);

    // O endereço anunciado é o que o navegador vai tentar alcançar. Se sair
    // errado, a sala abre e o vídeo nunca aparece.
    for (const candidate of transport.iceCandidates) {
      assert.equal(candidate.address, '127.0.0.1');
      assert.equal(candidate.port, CONFIG.mediaPort);
    }

    media.close();
  } finally {
    await sfu.close();
  }
});

test('todos os transportes dividem a mesma porta', async () => {
  const sfu = await createSfu(CONFIG);

  try {
    const ana = sfu.createPeerMedia('sala');
    const bob = sfu.createPeerMedia('sala');

    const [envio, recepcao, outro] = await Promise.all([
      ana.createTransport('send'),
      ana.createTransport('recv'),
      bob.createTransport('recv'),
    ]);

    // É isto que transforma "exponha uma faixa de portas UDP" em "exponha uma
    // porta" — a diferença entre dar para configurar no Easypanel e não dar.
    const portas = new Set(
      [envio, recepcao, outro].flatMap((t) => t.iceCandidates.map((c) => c.port))
    );

    assert.deepEqual([...portas], [CONFIG.mediaPort]);

    ana.close();
    bob.close();
  } finally {
    await sfu.close();
  }
});

test('cada sala tem router próprio, e a sala vazia libera o dela', async () => {
  const sfu = await createSfu(CONFIG);

  try {
    const ana = sfu.createPeerMedia('sala-a');
    const bob = sfu.createPeerMedia('sala-b');

    await ana.capabilities();
    await bob.capabilities();
    assert.equal(sfu.roomCount, 2);

    sfu.closeRoom('sala-a');
    assert.equal(sfu.roomCount, 1);

    ana.close();
    bob.close();
  } finally {
    await sfu.close();
  }
});
