/**
 * A conexão com o SFU: um transporte de envio, um de recepção.
 *
 * Substitui o mesh — `peer.js` e `mesh.js`, com a negociação par a par. Agora
 * quem transmite manda **uma** cópia para o servidor, que a distribui. A
 * diferença é o que motivou a troca: antes, cinco pessoas na sala eram quatro
 * codificações simultâneas de 1440p60 na máquina de quem transmitia.
 *
 * Não conhece DOM. Entrega trilhas por posição — tela, áudio da tela, câmera —
 * e avisa quando elas chegam e somem.
 */

import { Device } from './vendor/mediasoup-client.js';

/**
 * Uma cópia por posição, e não por ordem de chegada.
 *
 * No mesh a posição vinha da ordem fixa dos transceivers; aqui cada trilha diz
 * a sua, então a interface sabe onde pendurá-la sem contar nada.
 */
export const SLOTS = {
  SCREEN_VIDEO: 'screen-video',
  SCREEN_AUDIO: 'screen-audio',
  CAMERA: 'camera',
};

export function createSfuClient({ request, onTrack, onTrackGone, onState }) {
  const device = new Device();

  // peerId -> { screen: MediaStream, camera: MediaStream }
  const streams = new Map();
  // consumerId -> { peerId, slot }
  const consumed = new Map();
  // slot -> producer
  const producers = new Map();

  /**
   * Guardamos a **promessa** de cada peça, não o resultado.
   *
   * Vídeo e áudio são anunciados juntos, então `consume` é chamado duas vezes
   * em sequência imediata. Guardando só o resultado, as duas chamadas veriam
   * "ainda não existe" antes de qualquer uma terminar e criariam um transporte
   * cada. O servidor entrega os consumidores no primeiro; o cliente fica com o
   * segundo, e a mídia simplesmente não chega — de forma intermitente, que é o
   * pior jeito de falhar.
   */
  let sendTransportPromise = null;
  let recvTransportPromise = null;
  let loadPromise = null;
  let closed = false;
  // O que a tela está produzindo agora, para poder refazer o codificador.
  let screenNow = null;

  function streamsFor(peerId) {
    let entry = streams.get(peerId);
    if (!entry) {
      entry = { screen: new MediaStream(), camera: new MediaStream() };
      streams.set(peerId, entry);
    }
    return entry;
  }

  function ensureLoaded() {
    loadPromise ??= (async () => {
      const { rtpCapabilities } = await request({ t: 'sfu-caps' });
      await device.load({ routerRtpCapabilities: rtpCapabilities });
    })();

    return loadPromise;
  }

  /**
   * Monta um transporte e liga os eventos que o mediasoup dispara quando
   * precisa falar com o servidor.
   *
   * `connect` e `produce` são chamados pela biblioteca no meio da negociação, e
   * ela fica esperando o callback — daí o par errback/callback em vez de
   * promessa.
   */
  async function createTransport(direction) {
    const params = await request({ t: 'sfu-transport', direction });

    const transport =
      direction === 'send'
        ? device.createSendTransport(params)
        : device.createRecvTransport(params);

    transport.on('connect', ({ dtlsParameters }, callback, errback) => {
      request({ t: 'sfu-connect', transportId: transport.id, dtlsParameters })
        .then(() => callback())
        .catch(errback);
    });

    transport.on('connectionstatechange', (state) => onState?.(direction, state));

    if (direction === 'send') {
      transport.on('produce', ({ kind, rtpParameters, appData }, callback, errback) => {
        request({
          t: 'sfu-produce',
          transportId: transport.id,
          kind,
          rtpParameters,
          slot: appData.slot,
        })
          .then(({ id }) => callback({ id }))
          .catch(errback);
      });
    }

    return transport;
  }

  function ensureSendTransport() {
    sendTransportPromise ??= ensureLoaded().then(() => createTransport('send'));
    return sendTransportPromise;
  }

  function ensureRecvTransport() {
    recvTransportPromise ??= ensureLoaded().then(() => createTransport('recv'));
    return recvTransportPromise;
  }

  async function produce(slot, track, encodings, codec = null) {
    if (!track) return;

    const transport = await ensureSendTransport();

    // Trocar a trilha de uma posição que já produz é mais barato que refazer o
    // produtor: não renegocia nada e o outro lado nem percebe. Trocar de codec
    // não tem esse atalho — aí o produtor é refeito, e quem assiste recebe a
    // trilha nova como recebe qualquer outra.
    const existing = producers.get(slot);
    if (existing && !existing.closed) {
      if (!codec || sameCodec(existing.appData.codec, codec)) {
        await existing.replaceTrack({ track });
        return;
      }
      await stopProducing(slot);
    }

    const producer = await transport.produce({
      track,
      // Quem para a captura é a sala (stopStream). Deixar o produtor parar a
      // trilha ao fechar mataria a tela no meio de uma troca de codec.
      stopTracks: false,
      appData: { slot, codec },
      ...(encodings ? { encodings } : {}),
      ...(codec ? { codec } : {}),
    });

    producers.set(slot, producer);
  }

  async function stopProducing(slot) {
    const producer = producers.get(slot);
    if (!producer) return;

    producers.delete(slot);
    if (!producer.closed) producer.close();

    await request({ t: 'sfu-close-producer', producerId: producer.id }).catch(() => {});
  }

  return {
    /** Consome uma trilha anunciada pelo servidor. */
    async consume({ producerId }) {
      if (closed) return;

      const transport = await ensureRecvTransport();

      const params = await request({
        t: 'sfu-consume',
        producerId,
        rtpCapabilities: device.rtpCapabilities,
      });

      const consumer = await transport.consume({
        id: params.id,
        producerId: params.producerId,
        kind: params.kind,
        rtpParameters: params.rtpParameters,
      });

      const alvo = streamsFor(params.peerId);
      const stream = params.slot === SLOTS.CAMERA ? alvo.camera : alvo.screen;

      for (const existente of stream.getTracks()) {
        if (existente.kind === consumer.track.kind) stream.removeTrack(existente);
      }
      stream.addTrack(consumer.track);

      consumed.set(consumer.id, { peerId: params.peerId, slot: params.slot, consumer });

      // O consumidor nasce pausado no servidor de propósito: retomá-lo só
      // agora evita perder os primeiros quadros-chave, cujo sintoma é a imagem
      // demorar a aparecer ou chegar quebrada.
      await request({ t: 'sfu-resume', consumerId: consumer.id });

      onTrack?.({ peerId: params.peerId, slot: params.slot, stream });
      return params.slot;
    },

    /** O dono fechou a trilha, ou saiu. */
    dropProducer(peerId, producerId) {
      for (const [consumerId, entry] of consumed) {
        if (entry.consumer.producerId !== producerId) continue;

        entry.consumer.close();
        consumed.delete(consumerId);
        onTrackGone?.({ peerId, slot: entry.slot });
      }
    },

    dropPeer(peerId) {
      for (const [consumerId, entry] of consumed) {
        if (entry.peerId !== peerId) continue;
        entry.consumer.close();
        consumed.delete(consumerId);
      }
      streams.delete(peerId);
    },

    /** Os codecs de vídeo que este navegador e o servidor têm em comum. */
    async videoCodecs() {
      await ensureLoaded();
      return device.rtpCapabilities.codecs.filter((codec) => codec.kind === 'video');
    },

    streamsOf(peerId) {
      return streamsFor(peerId);
    },

    async setScreen(stream, quality) {
      if (!stream) {
        screenNow = null;
        await stopProducing(SLOTS.SCREEN_VIDEO);
        await stopProducing(SLOTS.SCREEN_AUDIO);
        return;
      }

      const [video] = stream.getVideoTracks();
      const [audio] = stream.getAudioTracks();

      screenNow = { video, quality };
      await produce(SLOTS.SCREEN_VIDEO, video, encodingsFor(quality), quality?.codec ?? null);
      await produce(SLOTS.SCREEN_AUDIO, audio);
    },

    /**
     * Refaz o codificador da tela, com a mesma trilha e o mesmo codec.
     *
     * Quando o codificador da placa de vídeo falha no meio da transmissão (o
     * jogo apertando a placa, por exemplo), o navegador passa a codificar na
     * CPU e não volta mais sozinho. Um produtor novo é um codificador novo, que
     * tenta a placa de novo. Quem assiste recebe a trilha nova como qualquer
     * outra, com uma piscada.
     */
    async restartScreenVideo() {
      if (!screenNow) return false;
      const { video, quality } = screenNow;
      await stopProducing(SLOTS.SCREEN_VIDEO);
      await produce(SLOTS.SCREEN_VIDEO, video, encodingsFor(quality), quality?.codec ?? null);
      return true;
    },

    async setCamera(stream) {
      if (!stream) {
        await stopProducing(SLOTS.CAMERA);
        return;
      }
      await produce(SLOTS.CAMERA, stream.getVideoTracks()[0]);
    },

    /**
     * Aplica o teto de bitrate ao produtor de tela.
     *
     * No mesh isto ia em cada conexão; agora há uma só, e é ela que carrega a
     * qualidade escolhida para todo mundo.
     */
    async applyQuality(quality) {
      const producer = producers.get(SLOTS.SCREEN_VIDEO);
      if (!producer || producer.closed) return;

      try {
        const parameters = producer.rtpSender?.getParameters();
        if (!parameters?.encodings?.length) return;

        if (quality.maxBitrate === null) delete parameters.encodings[0].maxBitrate;
        else parameters.encodings[0].maxBitrate = quality.maxBitrate;

        parameters.degradationPreference = quality.degradationPreference;
        await producer.rtpSender.setParameters(parameters);
      } catch (error) {
        console.warn('[concord] não foi possível aplicar a qualidade', error);
      }
    },

    outboundStats(slot = SLOTS.SCREEN_VIDEO) {
      const producer = producers.get(slot);
      return producer && !producer.closed ? producer.getStats() : Promise.resolve(new Map());
    },

    inboundStats(peerId) {
      for (const entry of consumed.values()) {
        if (entry.peerId === peerId && entry.slot === SLOTS.SCREEN_VIDEO) {
          return entry.consumer.getStats();
        }
      }
      return Promise.resolve(new Map());
    },

    close() {
      closed = true;
      for (const entry of consumed.values()) entry.consumer.close();
      consumed.clear();
      producers.clear();
      streams.clear();
      sendTransportPromise?.then((t) => t.close()).catch(() => {});
      recvTransportPromise?.then((t) => t.close()).catch(() => {});
      sendTransportPromise = null;
      recvTransportPromise = null;
      loadPromise = null;
    },
  };
}

function sameCodec(a, b) {
  if (!a || !b) return a === b;
  return (
    a.mimeType.toLowerCase() === b.mimeType.toLowerCase() &&
    JSON.stringify(a.parameters ?? {}) === JSON.stringify(b.parameters ?? {})
  );
}

/** O teto escolhido vira a codificação única do produtor de tela. */
function encodingsFor(quality) {
  if (!quality || quality.maxBitrate === null) return null;
  return [{ maxBitrate: quality.maxBitrate }];
}
