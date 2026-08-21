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

    return {
      kbps,
      fps: typeof rtp.framesPerSecond === 'number' ? Math.round(rtp.framesPerSecond) : null,
      width: rtp.frameWidth ?? null,
      height: rtp.frameHeight ?? null,
    };
  };
}

export function formatStats(sample) {
  if (!sample) return '';

  const parts = [];

  if (sample.width && sample.height) parts.push(`${sample.width}×${sample.height}`);
  if (sample.fps !== null) parts.push(`${sample.fps} fps`);

  if (sample.kbps !== null) {
    parts.push(sample.kbps >= 1000 ? `${(sample.kbps / 1000).toFixed(1)} Mb/s` : `${sample.kbps} kb/s`);
  }

  return parts.join(' · ');
}
