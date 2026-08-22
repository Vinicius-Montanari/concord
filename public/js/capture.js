/**
 * Captura de tela e de câmera.
 *
 * Não conhece rede: só produz MediaStream com as características pedidas. O
 * seletor de "tela inteira / janela de app / aba" é nativo do navegador — não
 * construímos essa tela, o `getDisplayMedia` já a entrega.
 *
 * Resolução, taxa de quadros e bitrate são escolhas independentes de quem
 * transmite, sem teto imposto aqui. A banda é dele; o projeto informa o custo
 * e sai da frente.
 */

export const RESOLUTIONS = {
  original: { label: 'Original', width: null, height: null },
  '2160p': { label: '4K', width: 3840, height: 2160 },
  '1440p': { label: '1440p', width: 2560, height: 1440 },
  '1080p': { label: '1080p', width: 1920, height: 1080 },
  '720p': { label: '720p', width: 1280, height: 720 },
  '480p': { label: '480p', width: 854, height: 480 },
};

export const FRAME_RATES = [120, 60, 30, 24, 15];

/** `null` deixa o navegador decidir — cômodo, mas costuma render imagem tímida. */
export const BITRATES = [null, 2, 4, 6, 8, 12, 16, 20, 30, 50, 80];

/**
 * O que sacrificar quando a rede não sustenta o que foi pedido.
 *
 * Continua sendo uma escolha separada da taxa de quadros: dá para querer 60 fps
 * e ainda assim preferir que a nitidez caia por último.
 */
export const PRIORITIES = {
  motion: {
    label: 'Fluidez',
    contentHint: 'motion',
    degradationPreference: 'maintain-framerate',
  },
  detail: {
    label: 'Nitidez',
    contentHint: 'detail',
    degradationPreference: 'maintain-resolution',
  },
};

export const DEFAULTS = {
  resolution: '1080p',
  frameRate: 60,
  bitrateMbps: 8,
  priority: 'motion',
};

export function canShareScreen() {
  return typeof navigator.mediaDevices?.getDisplayMedia === 'function';
}

/**
 * O áudio do sistema só existe no Chromium, e mesmo lá só ao compartilhar aba
 * ou tela inteira — janela de app não traz som. Vale avisar antes, não depois.
 */
export function canCaptureSystemAudio() {
  const brands = navigator.userAgentData?.brands;
  if (Array.isArray(brands)) {
    return brands.some((brand) => /chromium/i.test(brand.brand));
  }
  return /Chrome|Chromium|Edg/i.test(navigator.userAgent) && !/Firefox|OPR/i.test(navigator.userAgent);
}

export class CaptureCancelled extends Error {}

/** Monta as restrições de vídeo. "Original" não pede tamanho nenhum. */
function videoConstraints(resolutionKey, frameRate) {
  const size = RESOLUTIONS[resolutionKey] ?? RESOLUTIONS[DEFAULTS.resolution];

  const constraints = { frameRate: { ideal: frameRate, max: frameRate } };

  if (size.width && size.height) {
    constraints.width = { ideal: size.width };
    constraints.height = { ideal: size.height };
  }

  return constraints;
}

export async function captureScreen({
  resolution = DEFAULTS.resolution,
  frameRate = DEFAULTS.frameRate,
  priority = DEFAULTS.priority,
} = {}) {
  const profile = PRIORITIES[priority] ?? PRIORITIES[DEFAULTS.priority];

  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: videoConstraints(resolution, frameRate),
      // Os três processamentos de voz destroem som de jogo e de música.
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
      },
    });
  } catch (error) {
    // Fechar o seletor sem escolher nada não é falha: é desistência.
    if (error.name === 'NotAllowedError' || error.name === 'AbortError') {
      throw new CaptureCancelled(error.message);
    }
    throw error;
  }

  const [video] = stream.getVideoTracks();
  if (video) video.contentHint = profile.contentHint;

  return stream;
}

/**
 * Reaplica resolução, taxa de quadros e prioridade na trilha que já está no ar.
 *
 * Evita reabrir o seletor do navegador no meio da transmissão, que faria a
 * pessoa escolher a janela de novo a cada ajuste.
 */
export async function retuneScreen(stream, { resolution, frameRate, priority }) {
  const [track] = stream?.getVideoTracks() ?? [];
  if (!track) return true;

  const profile = PRIORITIES[priority] ?? PRIORITIES[DEFAULTS.priority];
  track.contentHint = profile.contentHint;

  try {
    await track.applyConstraints(videoConstraints(resolution, frameRate));
    return true;
  } catch {
    return false;
  }
}

export async function captureCamera() {
  return navigator.mediaDevices.getUserMedia({
    video: {
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30 },
    },
    audio: false,
  });
}

export function stopStream(stream) {
  if (!stream) return;
  for (const track of stream.getTracks()) track.stop();
}

/** O navegador tem a própria barra de "parar compartilhamento" — ela avisa aqui. */
export function onStreamEnded(stream, callback) {
  const [video] = stream.getVideoTracks();
  if (video) video.addEventListener('ended', callback, { once: true });
}

export function formatBitrate(mbps) {
  return mbps === null ? 'Auto' : `${mbps} Mb/s`;
}

/**
 * Estimativa de upload no mesh: uma cópia da tela por pessoa, mais a webcam.
 *
 * É informação, não trava. Com bitrate automático não há número a mostrar,
 * porque quem decide é o navegador.
 */
export function estimatedUploadMbps({ bitrateMbps, peers, camera }) {
  if (bitrateMbps === null || peers < 1) return null;
  return Math.round((bitrateMbps + (camera ? 1 : 0)) * peers);
}
