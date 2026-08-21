/**
 * Uma conexão WebRTC com um parceiro.
 *
 * Não conhece DOM nem os outros peers. Recebe um canal de saída (`sendSignal`)
 * e devolve dois MediaStream estáveis — tela e câmera — que a interface prende
 * uma vez só e nunca mais troca.
 *
 * Duas ideias sustentam este arquivo:
 *
 * 1. Perfect negotiation. Qualquer lado pode começar a transmitir a qualquer
 *    momento, então os dois podem ofertar junto e quebrar a conexão. Em cada
 *    par, um lado é "educado" e cede na colisão. A escolha sai da comparação
 *    dos ids: determinística, sem consultar o servidor.
 *
 * 2. Trilhas reservadas. Os três transceivers nascem com a conexão, na mesma
 *    ordem dos dois lados. Ligar e desligar a transmissão vira `replaceTrack`,
 *    sem renegociar nada — é o que faz o botão responder na hora em vez de
 *    disparar uma tempestade de SDP no mesh inteiro.
 */

const ICE_RESTART_COOLDOWN_MS = 5000;

/**
 * VP9 rende sensivelmente mais que VP8 em conteúdo de tela na mesma banda.
 * A preferência é uma dica: se o outro lado não tiver, a negociação escolhe
 * outro codec sozinha.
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

  const transceivers = {
    screenVideo: pc.addTransceiver('video', { direction: 'sendrecv' }),
    screenAudio: pc.addTransceiver('audio', { direction: 'sendrecv' }),
    camVideo: pc.addTransceiver('video', { direction: 'sendrecv' }),
  };

  preferScreenCodec(transceivers.screenVideo);

  // Criados vazios e entregues já: a interface prende o srcObject uma vez e as
  // trilhas entram neles conforme chegam.
  const screenStream = new MediaStream();
  const camStream = new MediaStream();

  let makingOffer = false;
  let ignoreOffer = false;
  let settingRemoteAnswer = false;
  let lastIceRestart = 0;
  let closed = false;

  function adopt(stream, track) {
    for (const existing of stream.getTracks()) {
      if (existing.kind === track.kind) stream.removeTrack(existing);
    }
    stream.addTrack(track);
  }

  pc.addEventListener('track', (event) => {
    const { transceiver, track } = event;

    if (transceiver === transceivers.camVideo) adopt(camStream, track);
    else if (transceiver === transceivers.screenVideo) adopt(screenStream, track);
    else if (transceiver === transceivers.screenAudio) adopt(screenStream, track);
  });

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

  async function setSender(transceiver, track) {
    try {
      await transceiver.sender.replaceTrack(track ?? null);
    } catch (error) {
      console.error('[concord] falha ao trocar trilha', error);
    }
  }

  return {
    peerId,
    polite,
    screenStream,
    camStream,

    handleSignal,

    async setScreen(stream) {
      await setSender(transceivers.screenVideo, stream?.getVideoTracks()[0] ?? null);
      await setSender(transceivers.screenAudio, stream?.getAudioTracks()[0] ?? null);
    },

    async setCamera(stream) {
      await setSender(transceivers.camVideo, stream?.getVideoTracks()[0] ?? null);
    },

    /**
     * Sem teto explícito o Chrome se acanha e manda imagem borrada. O
     * `degradationPreference` diz o que sacrificar quando a banda aperta.
     */
    async applyQuality({ maxBitrate, degradationPreference }) {
      const { sender } = transceivers.screenVideo;

      try {
        const parameters = sender.getParameters();
        if (!parameters.encodings || parameters.encodings.length === 0) return;

        parameters.encodings[0].maxBitrate = maxBitrate;
        parameters.degradationPreference = degradationPreference;

        await sender.setParameters(parameters);
      } catch (error) {
        console.warn('[concord] não foi possível aplicar a qualidade', error);
      }
    },

    outboundStats() {
      return transceivers.screenVideo.sender.getStats();
    },

    inboundStats() {
      return transceivers.screenVideo.receiver.getStats();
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
