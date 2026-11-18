/**
 * O SFU: recebe uma cópia da transmissão e a repassa para todos.
 *
 * É o que substitui o mesh. Antes, quem transmitia codificava uma vez por
 * espectador e subia uma cópia para cada um — com cinco pessoas, quatro
 * codificações de 1440p60 simultâneas na mesma máquina, e daí os 15 fps. Aqui a
 * máquina de quem transmite codifica **uma vez**, e o custo de multiplicar vira
 * banda do servidor.
 *
 * Não conhece HTTP, WebSocket nem autenticação. Recebe pedidos já validados e
 * devolve os parâmetros que o navegador precisa.
 */

import { createWorker, getSupportedRtpCapabilities } from 'mediasoup';

/**
 * Onde o codificador do Chrome começa, em kb/s.
 *
 * Sem isto ele parte de uns 300 kb/s e sobe provando devagar — a imagem leva
 * dezenas de segundos para chegar na resolução pedida, e quem está olhando jura
 * que o app "não puxa a internet". Começar já num patamar alto encurta essa
 * escalada.
 *
 * Não é um piso: se a rede não sustentar, a estimativa desce normalmente. Por
 * isso um valor ambicioso aqui é seguro, enquanto um piso forçado não seria.
 */
const START_BITRATE_KBPS = 4000;

/**
 * O cardápio de codecs. Quem escolhe qual usar é o navegador de quem transmite
 * (ver `pickCodec` em capture.js), conforme o que a máquina dele codifica em
 * hardware.
 *
 * VP9 é o **perfil 0**, o de 8 bits. Antes era o perfil 2 (10 bits), e como o
 * mediasoup-client casa o perfil do VP9 de forma estrita, o Chrome era obrigado
 * a codificar VP9 de 10 bits em software — 1440p60 assim trava qualquer CPU, e
 * o navegador derrubava resolução e quadros com banda sobrando.
 *
 * H.264 e AV1 entram porque são o que as placas de vídeo codificam em hardware
 * (NVENC, Quick Sync, AMF). O `level-asymmetry-allowed` deixa cada lado mandar
 * acima do nível anunciado; sem ele o 3.1 do `42e01f` vira teto de 720p30.
 *
 * O **High** (`640032`) é o que de fato chega à placa: no Chrome para
 * Windows o baseline vai para o OpenH264, em software, e só o High passa pela
 * Media Foundation. Medido numa RTX 3080 em 3440×1440: baseline ~25 fps,
 * High ~57 fps. Quem decide usá-lo é o cliente, e só quando a máquina tem o
 * codificador (ver `hardwareFromSenderCodecs` em capture.js).
 *
 * Opus estéreo a 48 kHz casa com o que o capturador nativo entrega, o que evita
 * reamostragem no caminho.
 */
const MEDIA_CODECS = [
  {
    kind: 'audio',
    mimeType: 'audio/opus',
    clockRate: 48000,
    channels: 2,
    parameters: { stereo: 1, useinbandfec: 1 },
  },
  {
    kind: 'video',
    mimeType: 'video/VP9',
    clockRate: 90000,
    parameters: { 'profile-id': 0, 'x-google-start-bitrate': START_BITRATE_KBPS },
  },
  {
    kind: 'video',
    mimeType: 'video/H264',
    clockRate: 90000,
    parameters: {
      'packetization-mode': 1,
      'profile-level-id': '42e01f',
      'level-asymmetry-allowed': 1,
      'x-google-start-bitrate': START_BITRATE_KBPS,
    },
  },
  {
    kind: 'video',
    mimeType: 'video/H264',
    clockRate: 90000,
    parameters: {
      'packetization-mode': 1,
      'profile-level-id': '4d0032',
      'level-asymmetry-allowed': 1,
      'x-google-start-bitrate': START_BITRATE_KBPS,
    },
  },
  {
    kind: 'video',
    mimeType: 'video/H264',
    clockRate: 90000,
    parameters: {
      'packetization-mode': 1,
      'profile-level-id': '640032',
      'level-asymmetry-allowed': 1,
      'x-google-start-bitrate': START_BITRATE_KBPS,
    },
  },
  {
    kind: 'video',
    mimeType: 'video/AV1',
    clockRate: 90000,
    parameters: { 'x-google-start-bitrate': START_BITRATE_KBPS },
  },
  {
    kind: 'video',
    mimeType: 'video/VP8',
    clockRate: 90000,
    parameters: { 'x-google-start-bitrate': START_BITRATE_KBPS },
  },
];

export function supportedCapabilities() {
  return getSupportedRtpCapabilities();
}

export async function createSfu(config) {
  const worker = await createWorker({
    logLevel: 'warn',
    logTags: ['info', 'ice', 'dtls', 'rtp', 'rtcp'],
  });

  // Um worker morto derruba a mídia de todo mundo em silêncio; melhor derrubar
  // o processo e deixar o orquestrador subir de novo.
  worker.on('died', () => {
    console.error('[concord] o worker de mídia morreu; encerrando para reiniciar limpo');
    process.exit(1);
  });

  /**
   * Todos os transportes compartilham uma porta UDP só.
   *
   * Sem isto o mediasoup aloca uma porta por participante, e expor uma faixa
   * inteira num painel de hospedagem costuma ser inviável. Com o WebRtcServer,
   * a exigência cai para uma porta.
   */
  const webRtcServer = await worker.createWebRtcServer({
    listenInfos: [
      {
        protocol: 'udp',
        ip: '0.0.0.0',
        announcedAddress: config.announcedIp,
        port: config.mediaPort,
      },
      {
        protocol: 'tcp',
        ip: '0.0.0.0',
        announcedAddress: config.announcedIp,
        port: config.mediaPort,
      },
    ],
  });

  const routers = new Map(); // roomId -> router

  async function routerFor(roomId) {
    const existing = routers.get(roomId);
    if (existing && !existing.closed) return existing;

    const router = await worker.createRouter({ mediaCodecs: MEDIA_CODECS });
    routers.set(roomId, router);
    return router;
  }

  function closeRoom(roomId) {
    const router = routers.get(roomId);
    if (!router) return;

    routers.delete(roomId);
    router.close();
  }

  /**
   * O estado de mídia de uma pessoa: dois transportes e o que ela produz e
   * consome. Fechar o transporte fecha em cascata tudo que pende dele, então
   * `close` não precisa varrer nada à mão.
   */
  function createPeerMedia(roomId) {
    const transports = new Map();
    const producers = new Map();
    const consumers = new Map();

    return {
      roomId,

      async capabilities() {
        const router = await routerFor(roomId);
        return router.rtpCapabilities;
      },

      async createTransport(direction) {
        const router = await routerFor(roomId);

        const transport = await router.createWebRtcTransport({
          webRtcServer,
          enableUdp: true,
          enableTcp: true,
          preferUdp: true,
          /**
           * Por onde a estimativa de banda começa ao distribuir para quem
           * assiste.
           *
           * Ela sobe provando aos poucos, então começar baixo faz a imagem
           * levar um tempo desconfortável para chegar à resolução pedida.
           * Começar alto demais também não presta — provoca perda de pacote
           * até o estimador se corrigir. Este valor cobre 1440p60 sem exagero.
           */
          initialAvailableOutgoingBitrate: config.initialBitrate,
        });

        transports.set(transport.id, transport);
        transport.appData.direction = direction;

        return {
          id: transport.id,
          iceParameters: transport.iceParameters,
          iceCandidates: transport.iceCandidates,
          dtlsParameters: transport.dtlsParameters,
        };
      },

      async connectTransport(transportId, dtlsParameters) {
        const transport = transports.get(transportId);
        if (!transport) return false;

        await transport.connect({ dtlsParameters });
        return true;
      },

      async produce(transportId, { kind, rtpParameters, slot }) {
        const transport = transports.get(transportId);
        if (!transport) return null;

        const producer = await transport.produce({
          kind,
          rtpParameters,
          appData: { slot },
        });

        producers.set(producer.id, producer);
        producer.on('transportclose', () => producers.delete(producer.id));

        return producer;
      },

      closeProducer(producerId) {
        const producer = producers.get(producerId);
        if (!producer) return null;

        producers.delete(producerId);
        producer.close();
        return producer;
      },

      /**
       * Cria o consumidor pausado de propósito.
       *
       * Retomá-lo só depois que o navegador confirmou evita perder os primeiros
       * quadros-chave — o sintoma clássico é a imagem demorar a aparecer ou
       * chegar quebrada.
       */
      async consume(producer, rtpCapabilities) {
        const router = await routerFor(roomId);

        if (!router.canConsume({ producerId: producer.id, rtpCapabilities })) {
          return null;
        }

        const recvTransport = [...transports.values()].find(
          (transport) => transport.appData.direction === 'recv'
        );
        if (!recvTransport) return null;

        const consumer = await recvTransport.consume({
          producerId: producer.id,
          rtpCapabilities,
          paused: true,
        });

        consumers.set(consumer.id, consumer);
        consumer.on('transportclose', () => consumers.delete(consumer.id));
        consumer.on('producerclose', () => consumers.delete(consumer.id));

        return consumer;
      },

      async resume(consumerId) {
        const consumer = consumers.get(consumerId);
        if (!consumer) return false;

        await consumer.resume();
        return true;
      },

      listProducers() {
        return [...producers.values()];
      },

      getProducer(producerId) {
        return producers.get(producerId) ?? null;
      },

      close() {
        for (const transport of transports.values()) transport.close();
        transports.clear();
        producers.clear();
        consumers.clear();
      },
    };
  }

  return {
    createPeerMedia,
    closeRoom,

    get roomCount() {
      return routers.size;
    },

    async close() {
      for (const router of routers.values()) router.close();
      routers.clear();
      worker.close();
    },
  };
}
