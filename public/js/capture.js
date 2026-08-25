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
  balanced: {
    label: 'Equilíbrio',
    // Sem dica de conteúdo: quem escolhe equilíbrio não está dizendo se o que
    // transmite é jogo ou texto, então forçar um dos dois seria chutar por ele.
    contentHint: '',
    degradationPreference: 'balanced',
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

/**
 * Monta as restrições de vídeo. "Original" não pede tamanho nenhum.
 *
 * Só a **altura** é restringida, nunca a largura. Pedir as duas faz o navegador
 * encolher a imagem até caber nos dois limites, e numa tela ultrawide isso
 * mutila o quadro: 3440×1440 pedindo "2560×1440" vira 2560×1072 — perde 368
 * linhas para caber numa largura que não era a dele.
 *
 * A letra "p" sempre significou linhas. Restringindo só a altura, a ultrawide
 * sai 3440×1440 e o monitor 16:9 sai 2560×1440, cada um no formato que tem.
 */
function videoConstraints(resolutionKey, frameRate) {
  const size = RESOLUTIONS[resolutionKey] ?? RESOLUTIONS[DEFAULTS.resolution];

  const constraints = { frameRate: { ideal: frameRate, max: frameRate } };
  if (size.height) constraints.height = { ideal: size.height };

  return constraints;
}

/**
 * O que cada tipo de fonte faz com o áudio.
 *
 * Não é detalhe de implementação: é a diferença entre transmitir só o jogo e
 * transmitir a conversa do Discord junto. A interface mostra isso na hora da
 * escolha, e não depois.
 */
export const SURFACES = {
  monitor: {
    label: 'Tela inteira',
    hint: 'Tudo que aparece no monitor.',
    audio: 'Leva o som de tudo que toca no computador — Discord e notificações inclusive.',
    audioKind: 'sistema',
  },
  window: {
    label: 'Janela de app',
    hint: 'Uma janela só, mesmo que outras fiquem na frente.',
    audio: 'Sem áudio. O navegador não captura som de janela de app.',
    audioKind: 'nenhum',
  },
  browser: {
    label: 'Aba do navegador',
    hint: 'Uma aba do Chrome ou Edge.',
    audio: 'Leva só o som daquela aba. É a única forma de áudio isolado.',
    audioKind: 'isolado',
  },
};

export async function captureScreen({
  resolution = DEFAULTS.resolution,
  frameRate = DEFAULTS.frameRate,
  priority = DEFAULTS.priority,
  surface = null,
} = {}) {
  const profile = PRIORITIES[priority] ?? PRIORITIES[DEFAULTS.priority];

  const constraints = videoConstraints(resolution, frameRate);
  // Abre o seletor do navegador já na aba certa. Continua sendo uma dica: quem
  // quiser escolher outro tipo ali dentro, escolhe.
  if (surface && SURFACES[surface]) constraints.displaySurface = surface;

  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: constraints,
      // Os três processamentos de voz destroem som de jogo e de música.
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
      },
      // A própria aba do Concord sai da lista: escolhê-la só produz o efeito
      // túnel de espelho.
      selfBrowserSurface: 'exclude',
      // Põe o botão de trocar a fonte dentro da barra do navegador, para mudar
      // o que está sendo transmitido sem derrubar a conexão.
      surfaceSwitching: 'include',
      systemAudio: 'include',
      monitorTypeSurfaces: 'include',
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

/**
 * Dispositivos de entrada de áudio, para transmitir uma fonte específica em vez
 * da mixagem do sistema.
 *
 * É o que torna possível o áudio isolado de um jogo nativo: com um cabo de
 * áudio virtual, a saída do jogo vira um dispositivo de entrada, e a voz do
 * Discord — que continua no dispositivo padrão — nunca passa por aqui.
 *
 * Os nomes dos dispositivos só aparecem depois de uma permissão de microfone;
 * sem ela o navegador devolve a lista com rótulos vazios.
 */
export async function listAudioInputs() {
  if (!navigator.mediaDevices?.enumerateDevices) return { devices: [], named: false };

  let devices = (await navigator.mediaDevices.enumerateDevices()).filter(
    (device) => device.kind === 'audioinput'
  );

  const named = devices.every((device) => Boolean(device.label));
  if (named || devices.length === 0) return { devices, named };

  // Sem rótulo a lista é inútil — "Dispositivo 2" não diz nada. A permissão é
  // pedida uma vez e liberada em seguida.
  try {
    const permission = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of permission.getTracks()) track.stop();

    devices = (await navigator.mediaDevices.enumerateDevices()).filter(
      (device) => device.kind === 'audioinput'
    );
    return { devices, named: devices.every((device) => Boolean(device.label)) };
  } catch {
    return { devices, named: false };
  }
}

/** Captura um dispositivo de áudio cru: sem eco, sem ruído, sem ganho automático. */
export async function captureAudioInput(deviceId) {
  return navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: { exact: deviceId },
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 2,
    },
    video: false,
  });
}

/** Troca o áudio da captura de tela pelo de um dispositivo escolhido. */
export function swapAudioTrack(stream, track) {
  for (const existing of stream.getAudioTracks()) {
    stream.removeTrack(existing);
    existing.stop();
  }
  if (track) stream.addTrack(track);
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
 * Upload de quem transmite.
 *
 * Com o SFU é uma cópia só, independentemente de quantas pessoas assistem —
 * quem multiplica é o servidor. No mesh isto era multiplicado pelo número de
 * pessoas, e continuar assim depois da migração passaria a assustar à toa.
 */
export function estimatedUploadMbps({ bitrateMbps, camera }) {
  if (bitrateMbps === null) return null;
  return Math.round(bitrateMbps + (camera ? 1 : 0));
}

/**
 * Bitrate que a resolução e a taxa de quadros escolhidas pedem.
 *
 * Sai da conta de pixels por segundo, calibrada em 1080p60 a 8 Mb/s para
 * conteúdo de tela com VP9. É referência, não regra: quem quiser mandar menos
 * manda, e vê a imagem ficar mais mole; quem mandar mais só gasta banda.
 *
 * Existe porque a falha silenciosa é cruel — pedir 1440p60 com orçamento de
 * 1080p faz o navegador **derrubar a resolução** para segurar os quadros, e a
 * pessoa jura que escolheu 1440p.
 */
const BITS_POR_PIXEL = 8_000_000 / (1920 * 1080 * 60);

export function recommendedBitrateMbps(resolutionKey, frameRate, medida = null) {
  // Com a transmissão no ar, o tamanho real vale mais que o nominal: numa
  // ultrawide são 34% mais pixels que a conta 16:9 sugeriria.
  const size = medida?.width && medida?.height ? medida : RESOLUTIONS[resolutionKey];

  // Sem transmitir, "Original" depende do monitor e não há o que calcular.
  if (!size?.width || !size?.height) return null;

  const bruto = (size.width * size.height * frameRate * BITS_POR_PIXEL) / 1_000_000;

  // Aproxima para uma das opções oferecidas, para o número dado bater com algo
  // que a pessoa consegue escolher.
  const opcoes = BITRATES.filter((v) => v !== null);
  return opcoes.reduce((melhor, atual) =>
    Math.abs(atual - bruto) < Math.abs(melhor - bruto) ? atual : melhor
  );
}
