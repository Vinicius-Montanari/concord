/**
 * Uma conexão WebRTC com um parceiro.
 *
 * Não conhece DOM nem os outros peers. Recebe um canal de saída (`sendSignal`)
 * e devolve dois MediaStream estáveis — tela e câmera — que a interface prende
 * uma vez só e nunca mais troca.
 *
 * Três ideias sustentam este arquivo:
 *
 * 1. Perfect negotiation. Qualquer lado pode começar a transmitir a qualquer
 *    momento, então os dois podem ofertar junto e quebrar a conexão. Em cada
 *    par, um lado é "educado" e cede na colisão. A escolha sai da comparação
 *    dos ids: determinística, sem consultar o servidor.
 *
 * 2. **Só um lado cria as m-lines.** Se os dois chamarem `addTransceiver`, o
 *    navegador do lado que responde NÃO reaproveita os que ele criou: deixa os
 *    três órfãos (`mid` nulo, nunca negociados) e fabrica outros três em
 *    `recvonly` para a oferta. O resultado é uma conexão de mão única — quem
 *    responde não reconhece o que recebe e não consegue transmitir nada. Por
 *    isso quem cria é sempre o lado impolido; o educado adota os transceivers
 *    que a oferta trouxe e os vira para `sendrecv` antes de responder.
 *
 * 3. Trilhas reservadas. Com as três posições fixas — tela, áudio da tela,
 *    câmera — ligar e desligar a transmissão vira `replaceTrack`, sem
 *    renegociar nada. É o que faz o botão responder na hora em vez de disparar
 *    uma tempestade de SDP no mesh inteiro.
 */

const ICE_RESTART_COOLDOWN_MS = 5000;

/**
 * VP9 rende sensivelmente mais que VP8 em conteúdo de tela na mesma banda.
 *
 * Aplicado só no lado que oferta, que é onde a preferência de fato ordena a
 * negociação. É uma dica: sem VP9 do outro lado, a negociação escolhe sozinha.
 */
function preferScreenCodec(transceiver) {
  try {
    const capabilities = RTCRtpSender.getCapabilities('video');
    if (!capabilities || typeof transceiver.setCodecPreferences !== 'function') return;

    const preferred = capabilities.codecs.filter((codec) => /vp9/i.test(codec.mimeType));
    if (preferred.length === 0) return;

    const rest = capabilities.codecs.filter((codec) => !/vp9/i.test(codec.mimeType));
    transceiver.setCodecPreferences([...preferred, ...rest]);
  } catch {
    /* Navegador sem suporte a preferência de codec: segue no padrão dele. */
  }
}

export function createPeer({ peerId, selfId, iceServers, sendSignal, onConnectionState }) {
  // Um lado precisa ceder na colisão, e os dois precisam concordar sobre qual.
  const polite = selfId > peerId;

  const pc = new RTCPeerConnection({
    iceServers,
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
  });

  // Criados vazios e entregues já: a interface prende o srcObject uma vez e as
  // trilhas entram neles quando as posições ficam conhecidas.
  const screenStream = new MediaStream();
  const camStream = new MediaStream();

  // As posições só existem depois da oferta no lado educado, então o que se
  // quer transmitir fica guardado aqui e é aplicado assim que der.
  const desired = { screen: null, camera: null, quality: null };

  let slots = null;
  let makingOffer = false;
  let ignoreOffer = false;
  let settingRemoteAnswer = false;
  let lastIceRestart = 0;
  let closed = false;

  function adopt(stream, track) {
    if (!track) return;
    for (const existing of stream.getTracks()) {
      if (existing.kind === track.kind) stream.removeTrack(existing);
    }
    stream.addTrack(track);
  }

  async function setSender(transceiver, track) {
    try {
      await transceiver.sender.replaceTrack(track ?? null);
    } catch (error) {
      console.error('[concord] falha ao trocar trilha', error);
    }
  }

  async function applyDesired() {
    if (!slots || closed) return;

    await setSender(slots.screenVideo, desired.screen?.getVideoTracks()[0] ?? null);
    await setSender(slots.screenAudio, desired.screen?.getAudioTracks()[0] ?? null);
    await setSender(slots.camVideo, desired.camera?.getVideoTracks()[0] ?? null);

    if (desired.quality && desired.screen) await applyQuality(desired.quality);
  }

  /**
   * Empurra o estado desejado para as posições, uma execução por vez.
   *
   * A fila importa: as posições ficam prontas e o usuário aperta "compartilhar"
   * em momentos independentes, então duas execuções podem se sobrepor lendo o
   * mesmo objeto mutável. Serializadas, a última sempre ganha.
   */
  let pushing = Promise.resolve();

  function pushDesired() {
    pushing = pushing.then(applyDesired, applyDesired);
    return pushing;
  }

  /**
   * Fixa as três posições e prende as trilhas de recepção.
   *
   * `receiver.track` já existe assim que o transceiver nasce, muda antes de
   * qualquer quadro chegar — prendê-lo cedo é seguro e evita depender de
   * `ontrack`, cujo evento chega no meio do `setRemoteDescription`.
   */
  function useSlots(screenVideo, screenAudio, camVideo) {
    slots = { screenVideo, screenAudio, camVideo };

    adopt(screenStream, screenVideo.receiver.track);
    adopt(screenStream, screenAudio.receiver.track);
    adopt(camStream, camVideo.receiver.track);

    pushDesired();
  }

  // O lado impolido abre as m-lines; o educado espera a oferta.
  if (!polite) {
    const screenVideo = pc.addTransceiver('video', { direction: 'sendrecv' });
    const screenAudio = pc.addTransceiver('audio', { direction: 'sendrecv' });
    const camVideo = pc.addTransceiver('video', { direction: 'sendrecv' });

    preferScreenCodec(screenVideo);
    useSlots(screenVideo, screenAudio, camVideo);
  }

  /**
   * Adota as posições que a oferta criou, na ordem das m-lines.
   *
   * Elas chegam em `recvonly` porque este lado ainda não tinha nada a enviar.
   * Virar para `sendrecv` antes de responder é o que abre o caminho de volta.
   */
  function adoptOfferedSlots() {
    const transceivers = pc.getTransceivers();
    if (transceivers.length < 3) return;

    const [screenVideo, screenAudio, camVideo] = transceivers;

    for (const transceiver of [screenVideo, screenAudio, camVideo]) {
      if (transceiver.direction !== 'sendrecv') transceiver.direction = 'sendrecv';
    }

    useSlots(screenVideo, screenAudio, camVideo);
  }

  pc.addEventListener('negotiationneeded', async () => {
    if (closed) return;

    try {
      makingOffer = true;
      await pc.setLocalDescription();
      sendSignal({ description: pc.localDescription });
    } catch (error) {
      console.error('[concord] falha ao ofertar', error);
    } finally {
      makingOffer = false;
    }
  });

  pc.addEventListener('icecandidate', ({ candidate }) => {
    if (candidate) sendSignal({ candidate });
  });

  pc.addEventListener('connectionstatechange', () => {
    onConnectionState?.(pc.connectionState);

    if (pc.connectionState !== 'failed' || closed) return;

    // Sem espaçamento, uma rede instável viraria um laço de renegociação.
    const now = Date.now();
    if (now - lastIceRestart < ICE_RESTART_COOLDOWN_MS) return;

    lastIceRestart = now;
    pc.restartIce();
  });

  async function applyQuality({ maxBitrate, degradationPreference }) {
    if (!slots) return;

    const { sender } = slots.screenVideo;

    try {
      const parameters = sender.getParameters();
      if (!parameters.encodings || parameters.encodings.length === 0) return;

      // `null` é a escolha explícita de não impor teto: o navegador estima a
      // banda sozinho — cômodo, mas costuma render imagem tímida. Com um teto,
      // ele usa o que foi pedido.
      if (maxBitrate === null || maxBitrate === undefined) {
        delete parameters.encodings[0].maxBitrate;
      } else {
        parameters.encodings[0].maxBitrate = maxBitrate;
      }

      // Diz o que sacrificar quando a rede não sustenta o que foi pedido.
      parameters.degradationPreference = degradationPreference;

      await sender.setParameters(parameters);
    } catch (error) {
      console.warn('[concord] não foi possível aplicar a qualidade', error);
    }
  }

  /** Implementação canônica de perfect negotiation (padrão do WebRTC). */
  async function handleSignal({ description, candidate }) {
    if (closed) return;

    try {
      if (description) {
        const readyForOffer =
          !makingOffer && (pc.signalingState === 'stable' || settingRemoteAnswer);
        const collision = description.type === 'offer' && !readyForOffer;

        ignoreOffer = !polite && collision;
        if (ignoreOffer) return;

        settingRemoteAnswer = description.type === 'answer';
        await pc.setRemoteDescription(description);
        settingRemoteAnswer = false;

        // Precisa vir antes da resposta: é o que faz a resposta dizer sendrecv
        // em vez de recvonly.
        if (!slots) adoptOfferedSlots();

        if (description.type === 'offer') {
          await pc.setLocalDescription();
          sendSignal({ description: pc.localDescription });
        }
        return;
      }

      if (candidate) {
        try {
          await pc.addIceCandidate(candidate);
        } catch (error) {
          // Candidato de uma oferta que decidimos ignorar chega atrasado e não
          // encaixa em lugar nenhum. Só relança se a oferta era legítima.
          if (!ignoreOffer) throw error;
        }
      }
    } catch (error) {
      console.error('[concord] falha ao processar sinalização', error);
    }
  }

  return {
    peerId,
    polite,
    screenStream,
    camStream,

    handleSignal,

    async setScreen(stream) {
      desired.screen = stream ?? null;
      await pushDesired();
    },

    async setCamera(stream) {
      desired.camera = stream ?? null;
      await pushDesired();
    },

    async applyQuality(quality) {
      desired.quality = quality;
      await applyQuality(quality);
    },

    outboundStats() {
      return slots ? slots.screenVideo.sender.getStats() : Promise.resolve(new Map());
    },

    inboundStats() {
      return slots ? slots.screenVideo.receiver.getStats() : Promise.resolve(new Map());
    },

    get connectionState() {
      return pc.connectionState;
    },

    close() {
      closed = true;
      try {
        pc.close();
      } catch {
        /* Já fechada. */
      }
    },
  };
}
