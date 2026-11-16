/**
 * Tradução de `getStats()` para o que se lê no cabeçalho de cada tile.
 *
 * Não conhece DOM. O bitrate não vem pronto do WebRTC: é a diferença de bytes
 * entre duas leituras, então o medidor guarda a amostra anterior por chave.
 */

export function createRateMeter() {
  const previous = new Map();

  /**
   * @param {RTCStatsReport} report — de `sender.getStats()` ou `receiver.getStats()`
   * @param {string} key — identifica a série entre chamadas
   */
  return function measure(report, key) {
    let rtp = null;

    report.forEach((entry) => {
      const isVideoRtp =
        (entry.type === 'outbound-rtp' || entry.type === 'inbound-rtp') && entry.kind === 'video';
      if (isVideoRtp) rtp = entry;
    });

    if (!rtp) return null;

    const bytes = rtp.bytesSent ?? rtp.bytesReceived ?? 0;
    const timestamp = rtp.timestamp;

    const before = previous.get(key);
    previous.set(key, { bytes, timestamp });

    // A primeira leitura não tem com o que comparar; o bitrate aparece na segunda.
    let kbps = null;
    if (before && timestamp > before.timestamp) {
      const bits = (bytes - before.bytes) * 8;
      kbps = Math.max(0, Math.round(bits / (timestamp - before.timestamp)));
    }

    // Qual codec está no ar e se a placa de vídeo é que codifica. Responde
    // "travado pela CPU" antes de qualquer palpite: codificação em software
    // de 1440p60 é o caminho mais curto para o navegador derrubar a imagem.
    const codecEntry = rtp.codecId ? report.get?.(rtp.codecId) : null;
    const codec = codecEntry?.mimeType?.split('/')[1]?.toUpperCase() ?? null;
    const efficient = rtp.powerEfficientEncoder ?? rtp.powerEfficientDecoder;

    return {
      kbps,
      codec,
      hardware: typeof efficient === 'boolean' ? efficient : null,
      implementation: rtp.encoderImplementation ?? rtp.decoderImplementation ?? null,
      fps: typeof rtp.framesPerSecond === 'number' ? Math.round(rtp.framesPerSecond) : null,
      width: rtp.frameWidth ?? null,
      height: rtp.frameHeight ?? null,
      // Por que o navegador derrubou a qualidade. É a resposta direta para
      // "pedi 1440p60 e recebi 15 fps", e distingue as duas causas possíveis:
      // máquina sem fôlego para codificar, ou rede sem espaço para enviar.
      limit: rtp.qualityLimitationReason ?? null,
    };
  };
}


/** Tradução do motivo da degradação para algo que se leia de relance. */
const LIMITES = {
  cpu: 'travado pela CPU',
  bandwidth: 'travado pela rede',
  other: 'travado',
};

export function formatStats(sample) {
  if (!sample) return '';

  const parts = [];

  if (sample.codec) {
    const onde = sample.hardware === null ? '' : sample.hardware ? ' (hardware)' : ' (software)';
    parts.push(`${sample.codec}${onde}`);
  }

  if (sample.width && sample.height) parts.push(`${sample.width}×${sample.height}`);
  if (sample.fps !== null) parts.push(`${sample.fps} fps`);

  if (sample.kbps !== null) {
    parts.push(sample.kbps >= 1000 ? `${(sample.kbps / 1000).toFixed(1)} Mb/s` : `${sample.kbps} kb/s`);
  }

  const limite = LIMITES[sample.limit];
  if (limite) parts.push(limite);

  return parts.join(' · ');
}
