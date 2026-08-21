/**
 * Captura de tela e de câmera.
 *
 * Não conhece rede: só produz MediaStream com as características certas. O
 * seletor de "tela inteira / janela de app / aba" é nativo do navegador — não
 * construímos essa tela, o `getDisplayMedia` já a entrega.
 */

/**
 * O preset decide o que o navegador sacrifica quando a banda aperta.
 * Fluidez e nitidez puxam para lados opostos; escolher errado é a diferença
 * entre um jogo travado e um texto ilegível.
 */
export const PRESETS = {
  motion: {
    label: 'Jogo / Vídeo',
    contentHint: 'motion',
    frameRate: 60,
    degradationPreference: 'maintain-framerate',
  },
  detail: {
    label: 'Texto / Código',
    contentHint: 'detail',
    frameRate: 15,
    degradationPreference: 'maintain-resolution',
  },
};

export const RESOLUTIONS = {
  '1080p': { label: '1080p', width: 1920, height: 1080, maxBitrate: 4_000_000 },
  '720p': { label: '720p', width: 1280, height: 720, maxBitrate: 2_000_000 },
  '480p': { label: '480p', width: 854, height: 480, maxBitrate: 1_000_000 },
};

export const DEFAULT_PRESET = 'motion';
export const DEFAULT_RESOLUTION = '1080p';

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

export async function captureScreen({ preset = DEFAULT_PRESET, resolution = DEFAULT_RESOLUTION } = {}) {
  const profile = PRESETS[preset] ?? PRESETS[DEFAULT_PRESET];
  const size = RESOLUTIONS[resolution] ?? RESOLUTIONS[DEFAULT_RESOLUTION];

  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        width: { ideal: size.width },
        height: { ideal: size.height },
        frameRate: { ideal: profile.frameRate, max: profile.frameRate },
      },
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

/**
 * Acima de três pessoas o mesh manda cópias demais para o upload de um plano
 * comum aguentar 1080p. A sugestão aparece; a decisão continua sendo de quem
 * transmite.
 */
export function suggestedResolution(peerCount) {
  return peerCount > 3 ? '720p' : '1080p';
}
