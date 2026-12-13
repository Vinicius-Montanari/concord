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
    // A dica "motion" não fica fixa aqui: depende do navegador. Ver
    // screenContentHint.
    contentHint: '',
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

/**
 * O primeiro Chromium em que a dica "motion" foi medida codificando a tela na
 * placa (Electron 45). No 130 (Electron 33) ela mandava para o OpenH264, na CPU.
 */
const CHROMIUM_COM_MOTION = 156;

/** A versão do Chromium no user agent, ou `null` fora dele. */
export function chromiumMajor(userAgent) {
  const versao = /\bChrom(?:e|ium)\/(\d+)/.exec(userAgent ?? '')?.[1];
  return versao ? Number(versao) : null;
}

/**
 * A dica de conteúdo da captura de tela.
 *
 * Sem "motion" o Chrome trata a tela como apresentação: quando falta banda,
 * mantém a resolução e corta quadros. Numa ultrawide com o jogo mexendo, cada
 * quadro pesa ~100 KB; com a banda estimada em 5 Mb/s saíam 2 a 4 fps, e
 * mandando tão pouco a estimativa não subia mais, mesmo com internet de sobra.
 * Com "motion" ele baixa a resolução por um tempo e mantém os quadros.
 *
 * @param {{contentHint: string, degradationPreference: string}} profile — item de PRIORITIES
 * @param {{chromium: number|null, recusada?: boolean}} onde — `recusada`: a
 *   codificação já caiu para a CPU com a dica nesta página
 */
export function screenContentHint(profile, { chromium, recusada = false }) {
  const podeMotion = profile === PRIORITIES.motion && !recusada && (chromium ?? 0) >= CHROMIUM_COM_MOTION;
  return podeMotion ? 'motion' : profile.contentHint;
}

let motionRecusada = false;

function currentHint(profile) {
  return screenContentHint(profile, { chromium: chromiumMajor(navigator.userAgent), recusada: motionRecusada });
}

/**
 * Desiste da dica "motion" até a página recarregar. A trilha no ar muda na
 * hora, mas o codificador só a obedece quando é refeito.
 *
 * @returns {boolean} se havia dica para tirar
 */
export function dropMotionHint(stream) {
  motionRecusada = true;
  const [track] = stream?.getVideoTracks() ?? [];
  if (track?.contentHint !== 'motion') return false;
  track.contentHint = '';
  return true;
}

/**
 * O codec da transmissão de tela.
 *
 * Em "Auto" o Concord pergunta ao navegador o que esta máquina codifica em
 * **hardware** e usa isso. É a diferença entre a placa de vídeo codificar
 * 1440p60 sem esforço e o processador engasgar — o "travado pela CPU" que faz
 * o navegador derrubar resolução e quadros com banda sobrando.
 */
export const CODECS = {
  auto: { label: 'Codec auto', mime: null },
  h264: { label: 'H.264', mime: 'video/h264', contentType: 'video/H264' },
  vp9: { label: 'VP9', mime: 'video/vp9', contentType: 'video/VP9' },
  av1: { label: 'AV1', mime: 'video/av1', contentType: 'video/AV1' },
  vp8: { label: 'VP8', mime: 'video/vp8', contentType: 'video/VP8' },
};

/**
 * Ordem de preferência do "Auto" entre os que a máquina codifica em hardware.
 *
 * H.264 vem primeiro porque **todo mundo decodifica H.264 em hardware** — quem
 * assiste também paga a conta, e AV1 decodificado em software numa máquina
 * fraca reintroduz o engasgo, só que do outro lado. Sem hardware nenhum, H.264
 * ainda é o mais leve de codificar em software.
 *
 * `h264-high` é o H.264 High pela placa de vídeo, e vem antes de tudo: é o
 * único caminho que a medição mostrou chegando de fato ao hardware no Chrome.
 */
const AUTO_ORDER = ['h264-high', 'h264', 'vp9', 'av1'];
const FALLBACK_ORDER = ['h264', 'vp9', 'vp8'];

const profileOf = (codec) => (codec.parameters?.['profile-level-id'] ?? '').toLowerCase();

function findCodec(key, deviceCodecs, hardware = new Set()) {
  if (key === 'h264-high') {
    return (
      deviceCodecs.find(
        (codec) =>
          codec.kind === 'video' &&
          codec.mimeType.toLowerCase() === 'video/h264' &&
          profileOf(codec).startsWith('64')
      ) ?? null
    );
  }

  const mime = CODECS[key]?.mime;
  if (!mime) return null;

  const matches = deviceCodecs.filter(
    (codec) => codec.kind === 'video' && codec.mimeType.toLowerCase() === mime
  );
  if (key !== 'h264') return matches[0] ?? null;

  // Com codificador de hardware, H.264 é o High — o baseline iria para o
  // OpenH264, em software. Sem ele, nunca o High: quem recebe sempre
  // decodifica High, então ele aparece na sala mesmo onde ninguém o codifica,
  // e escolhê-lo deixaria a tela preta.
  if (hardware.has('h264-high')) {
    const high = findCodec('h264-high', deviceCodecs);
    if (high) return high;
  }

  // Baseline restrito é o perfil que todo codificador aceita.
  return (
    matches.find((codec) => profileOf(codec).startsWith('42e0')) ??
    matches.find((codec) => !profileOf(codec).startsWith('64')) ??
    null
  );
}

/**
 * Lê nas capacidades de **envio** do navegador quais codecs têm hardware.
 *
 * O Chrome só oferece H.264 High para enviar quando existe um codificador de
 * hardware que o aceite; o codificador de software dele (OpenH264) só faz
 * baseline. É um sinal mais confiável que o `powerEfficient` do
 * `encodingInfo`, que respondeu "software" para tudo na máquina onde o High
 * foi medido indo para a placa.
 *
 * @param {Array<{mimeType: string, sdpFmtpLine?: string}>} senderCodecs —
 *   `RTCRtpSender.getCapabilities('video').codecs`
 */
export function hardwareFromSenderCodecs(senderCodecs) {
  const hardware = new Set();

  for (const codec of senderCodecs ?? []) {
    if (codec.mimeType?.toLowerCase() !== 'video/h264') continue;
    const profile = /profile-level-id=([0-9a-f]{6})/i.exec(codec.sdpFmtpLine ?? '')?.[1] ?? '';
    if (profile.toLowerCase().startsWith('64')) hardware.add('h264-high');
  }

  return hardware;
}

/**
 * Escolhe o codec do produtor de tela.
 *
 * @param {string} choice — chave de CODECS
 * @param {object[]} deviceCodecs — `device.rtpCapabilities.codecs`
 * @param {Set<string>} hardware — chaves que a máquina codifica em hardware
 * @returns o codec a passar ao `produce`, ou `null` para o padrão do servidor
 */
export function pickCodec(choice, deviceCodecs, hardware) {
  if (choice && choice !== 'auto') {
    const explicit = findCodec(choice, deviceCodecs, hardware);
    if (explicit) return explicit;
  }

  for (const key of AUTO_ORDER) {
    if (!hardware.has(key)) continue;
    const codec = findCodec(key, deviceCodecs, hardware);
    if (codec) return codec;
  }

  for (const key of FALLBACK_ORDER) {
    const codec = findCodec(key, deviceCodecs);
    if (codec) return codec;
  }

  return null;
}

/**
 * Quais codecs esta máquina codifica em hardware, no tamanho e quadros reais.
 *
 * `powerEfficient` é como o navegador diz "tenho codificador de hardware para
 * isto". Navegador sem a API devolve o conjunto vazio, e o "Auto" cai na ordem
 * de software.
 */
export async function probeHardwareCodecs({ width, height, frameRate, bitrate }) {
  let senderCodecs = [];
  try {
    senderCodecs = RTCRtpSender.getCapabilities?.('video')?.codecs ?? [];
  } catch {
    /* Navegador sem a API: fica só a pergunta abaixo. */
  }
  const hardware = hardwareFromSenderCodecs(senderCodecs);

  const encodingInfo = navigator.mediaCapabilities?.encodingInfo;
  if (typeof encodingInfo !== 'function') return hardware;

  await Promise.all(
    ['h264', 'vp9', 'av1'].map(async (key) => {
      try {
        const info = await navigator.mediaCapabilities.encodingInfo({
          type: 'webrtc',
          video: {
            contentType: CODECS[key].contentType,
            width: width || 1920,
            height: height || 1080,
            framerate: frameRate || 60,
            bitrate: bitrate || 8_000_000,
          },
        });
        if (info.supported && info.powerEfficient) hardware.add(key);
      } catch {
        /* Configuração recusada: conta como sem hardware. */
      }
    })
  );

  return hardware;
}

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
  if (video) video.contentHint = currentHint(profile);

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
  track.contentHint = currentHint(profile);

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

/* ------------------------------------------------- vigia do codificador */

const ENCODER_RETRIES = 3;
const ENCODER_RETRY_GAP_MS = 20_000;

/**
 * Começa a vigiar o codificador da tela, se ela começou na placa de vídeo.
 *
 * O codificador da placa pode falhar no meio da transmissão — o jogo
 * apertando a placa, por exemplo — e o navegador passa a codificar na CPU sem
 * avisar e sem voltar. É o "travado pela CPU" que derruba o FPS do jogo.
 */
export function createEncoderWatch(codec, now = Date.now()) {
  const placa = /^64/.test(codec?.parameters?.['profile-level-id'] ?? '');
  return placa ? { tentativas: 0, ultima: now, avisou: false } : null;
}

/**
 * O que fazer com a amostra de estatística da própria transmissão.
 *
 * @returns {{ acao: 'nada'|'refazer'|'avisar', primeira?: boolean, watch: object|null }}
 *   'refazer' pede um codificador novo (que tenta a placa de novo), até 3
 *   vezes com 20 s entre elas; esgotadas, 'avisar' uma vez e parar.
 */
export function decideEncoder(watch, sample, now = Date.now()) {
  if (!watch || sample?.hardware !== false) return { acao: 'nada', watch };
  if (now - watch.ultima < ENCODER_RETRY_GAP_MS) return { acao: 'nada', watch };

  if (watch.tentativas < ENCODER_RETRIES) {
    const proximo = { ...watch, tentativas: watch.tentativas + 1, ultima: now };
    return { acao: 'refazer', primeira: watch.tentativas === 0, watch: proximo };
  }

  if (!watch.avisou) return { acao: 'avisar', watch: { ...watch, avisou: true } };
  return { acao: 'nada', watch };
}

/** O que o Auto usa quando não sabe o tamanho (Original antes de capturar). */
const AUTO_SEM_MEDIDA_MBPS = 12;

/**
 * O bitrate do "Auto": calculado pelo tamanho e quadros reais da captura.
 *
 * Antes o Auto deixava o navegador decidir, sem teto. Na captura de tela ele
 * começava em uns 2 Mb/s e o codificador descartava quadros para caber: medido
 * com um espectador na mesma máquina, 4 a 25 fps oscilando e imagem travando.
 * Com um teto explícito do tamanho certo, os mesmos 3440x1440 ficaram em 55
 * fps estáveis. O Auto passa a ser esse teto, escolhido pela conta de pixels.
 */
export function autoBitrateMbps(resolutionKey, frameRate, medida = null) {
  return recommendedBitrateMbps(resolutionKey, frameRate, medida) ?? AUTO_SEM_MEDIDA_MBPS;
}
