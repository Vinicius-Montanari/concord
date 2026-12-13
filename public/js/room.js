/**
 * Ponto de entrada da sala: liga sinalização, sfu, captura e interface.
 *
 * Toda a lógica de verdade mora nos módulos; aqui só se decide quem chama
 * quem e em que ordem.
 */

import { createSignaling } from './signaling.js';
import { createSfuClient } from './sfu.js';
import { createUI } from './ui.js';
import { createRateMeter, formatStats } from './stats.js';
import { createRoomsSidebar } from './rooms.js';
import { createThemeSwitch } from './theme.js';
import {
  canCheckUpdates,
  canOpenClipSettings,
  canStreamNatively,
  createNativePreview,
  startNativeStream,
  canSaveClip,
  checkForUpdates,
  clipStatus,
  createAppAudioTrack,
  onClip,
  openClipSettings,
  saveClip,
  isDesktop,
  listApps,
  selectApp,
  stopAppAudio,
} from './native.js';
import {
  BITRATES,
  autoBitrateMbps,
  CaptureCancelled,
  DEFAULTS,
  FRAME_RATES,
  PRIORITIES,
  RESOLUTIONS,
  SURFACES,
  canCaptureSystemAudio,
  canShareScreen,
  createEncoderWatch,
  decideEncoder,
  dropMotionHint,
  captureAudioInput,
  captureCamera,
  captureScreen,
  estimatedUploadMbps,
  formatBitrate,
  recommendedBitrateMbps,
  listAudioInputs,
  onStreamEnded,
  pickCodec,
  probeHardwareCodecs,
  retuneScreen,
  stopStream,
  swapAudioTrack,
} from './capture.js';

const SELF = 'self';
const STATS_INTERVAL_MS = 2000;

const dom = {
  stage: document.getElementById('stage'),
  nosignal: document.getElementById('nosignal'),
  filmstrip: document.getElementById('filmstrip'),
  toasts: document.getElementById('toasts'),
  blocker: document.getElementById('blocker'),
  roomName: document.getElementById('room-name'),
  copyLink: document.getElementById('copy-link'),
  appUpdate: document.getElementById('app-update'),
  roomSearch: document.getElementById('room-search'),
  roomSearchInput: document.getElementById('room-search-input'),
  liveRooms: document.getElementById('live-rooms'),
  liveEmpty: document.getElementById('live-empty'),
  recentRooms: document.getElementById('recent-rooms'),
  recentEmpty: document.getElementById('recent-empty'),
  meNick: document.getElementById('me-nick'),
  meAvatar: document.getElementById('me-avatar'),
  themeSwitch: document.getElementById('theme-switch'),
  roomLive: document.getElementById('room-live'),
  clipControls: document.getElementById('clip-controls'),
  clipSave: document.getElementById('clip-save'),
  clipHotkey: document.getElementById('clip-hotkey'),
  clipSettings: document.getElementById('deviant-settings'),
  connStatus: document.getElementById('conn-status'),
  people: document.getElementById('people'),
  peoplePanel: document.getElementById('people-panel'),
  selfTally: document.getElementById('self-tally'),
  share: document.getElementById('share'),
  shareTally: document.getElementById('share-tally'),
  shareLabel: document.getElementById('share-label'),
  resolution: document.getElementById('resolution'),
  framerate: document.getElementById('framerate'),
  bitrate: document.getElementById('bitrate'),
  camera: document.getElementById('camera'),
  picker: document.getElementById('picker'),
  pickerOptions: document.getElementById('picker-options'),
  pickerQuality: document.getElementById('picker-quality'),
  pickerCancel: document.getElementById('picker-cancel'),
  audioSource: document.getElementById('audio-source'),
  audioNote: document.getElementById('audio-note'),
  hint: document.getElementById('hint'),
};

const ui = createUI(dom);

const roomId = decodeURIComponent(window.location.pathname.split('/')[2] ?? '');
const nick = (localStorage.getItem('concord:nick') ?? '').trim();

const nicks = new Map();
// O estado de cada pessoa chega por mensagem própria, e pode chegar antes da
// trilha correspondente. Guardá-lo evita que quem já transmitia apareça vazio.
const states = new Map();
const meter = createRateMeter();

let sfu = null;
// Quantas outras pessoas estão na sala. Vem da presença anunciada pelo
// servidor, e não de conexões abertas: agora há uma só, com o SFU.
let peerCount = 0;
let signaling = null;
let selfId = null;
let screenStream = null;
// A transmissão pela placa, quando é ela que está no ar (screenStream vira só a prévia).
let nativeStream = null;
let nativeStats = '';
let cameraStream = null;

dom.roomName.textContent = roomId || '—';

/* ------------------------------------------------------------- controles */

const PREFS_KEY = 'concord:qualidade';

function fillSelect(select, entries, chosen) {
  select.replaceChildren();

  for (const [value, label] of entries) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    if (value === String(chosen)) option.selected = true;
    select.append(option);
  }
}

/** As opções saem de capture.js para não existirem duas listas para manter. */
function buildControls() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}');
  } catch {
    /* Preferência corrompida: os padrões resolvem. */
  }

  const escolhas = { ...DEFAULTS, ...saved };

  fillSelect(
    dom.resolution,
    Object.entries(RESOLUTIONS).map(([key, res]) => [key, res.label]),
    escolhas.resolution
  );
  fillSelect(
    dom.framerate,
    FRAME_RATES.map((fps) => [String(fps), `${fps} fps`]),
    escolhas.frameRate
  );
  fillSelect(
    dom.bitrate,
    BITRATES.map((mbps) => [mbps === null ? 'auto' : String(mbps), formatBitrate(mbps)]),
    escolhas.bitrateMbps === null ? 'auto' : escolhas.bitrateMbps
  );
}

function currentBitrateMbps() {
  return dom.bitrate.value === 'auto' ? null : Number(dom.bitrate.value);
}

/**
 * Prioridade e codec não são escolha de ninguém: a prioridade é sempre fluidez
 * (segura os quadros, a nitidez cai primeiro se a rede apertar) e o codec é
 * sempre o que a placa de vídeo codifica.
 */
function currentChoices() {
  return {
    resolution: dom.resolution.value,
    frameRate: Number(dom.framerate.value),
    bitrateMbps: currentBitrateMbps(),
    priority: DEFAULTS.priority,
  };
}

function rememberChoices() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(currentChoices()));
  } catch {
    /* Sem armazenamento: só não lembra na próxima. */
  }
}

/** O tamanho real da captura, quando já há transmissão. */
function capturedSize() {
  return screenStream?.getVideoTracks()[0]?.getSettings() ?? null;
}

/**
 * O teto de bitrate em vigor. No Auto, é calculado pelo tamanho e quadros
 * reais (autoBitrateMbps): sem teto, o navegador derrubava o vídeo para uns
 * 2 Mb/s e poucos quadros por segundo.
 */
function effectiveBitrateMbps() {
  const escolhido = currentBitrateMbps();
  if (escolhido !== null) return escolhido;
  return autoBitrateMbps(dom.resolution.value, Number(dom.framerate.value), capturedSize());
}

function currentQuality() {
  const priority = PRIORITIES[DEFAULTS.priority];

  return {
    maxBitrate: effectiveBitrateMbps() * 1_000_000,
    degradationPreference: priority.degradationPreference,
  };
}

/**
 * O codec da tela, decidido com a trilha já capturada.
 *
 * Esperar a captura importa: o que a placa de vídeo codifica em hardware
 * depende do tamanho e dos quadros reais, e numa ultrawide o tamanho real não
 * é o nominal.
 */
async function screenCodec() {
  const settings = screenStream?.getVideoTracks()[0]?.getSettings() ?? {};
  const choices = currentChoices();

  const hardware = await probeHardwareCodecs({
    width: settings.width,
    height: settings.height,
    frameRate: Math.round(settings.frameRate ?? choices.frameRate),
    bitrate: currentQuality().maxBitrate ?? undefined,
  });

  const codec = pickCodec('auto', await sfu.videoCodecs(), hardware);
  console.info(
    `[concord] codec da tela: ${codec?.mimeType ?? 'padrão do servidor'}`,
    `(hardware: ${[...hardware].join(', ') || 'nenhum'})`
  );
  return codec;
}

/**
 * Custo de upload e, quando faz falta, o bitrate que a escolha pede.
 *
 * O aviso de bitrate insuficiente é o mais útil dos dois: pedir 1440p60 com
 * orçamento de 1080p não dá erro — o navegador derruba a resolução para segurar
 * os quadros, e a pessoa jura que escolheu 1440p.
 */
function updateHint() {
  const escolhido = currentBitrateMbps();
  const partes = [];

  const upload = estimatedUploadMbps({ bitrateMbps: effectiveBitrateMbps(), camera: Boolean(cameraStream) });
  partes.push(escolhido === null ? `Auto: ≈ ${upload} Mb/s de upload` : `≈ ${upload} Mb/s de upload`);

  // Transmitindo, a medida real manda: numa tela ultrawide são bem mais pixels
  // do que o nome da resolução sugere, e a conta nominal subestimaria.
  const medida = screenStream?.getVideoTracks()[0]?.getSettings() ?? null;
  const recomendado = recommendedBitrateMbps(
    dom.resolution.value,
    Number(dom.framerate.value),
    medida
  );

  if (recomendado !== null && escolhido !== null && escolhido < recomendado) {
    const nome =
      medida?.width && medida?.height
        ? `${medida.width}×${medida.height}`
        : (RESOLUTIONS[dom.resolution.value]?.label ?? dom.resolution.value);

    partes.push(`${nome} a ${dom.framerate.value} fps pede ~${recomendado} Mb/s`);
  }

  dom.hint.textContent = partes.join(' · ');
}

/* ------------------------------------------------------------------ estado */

function updatePeerCount() {
  const total = peerCount + 1;
  dom.people.textContent = total === 1 ? 'só você' : `${total} na sala`;
  refreshPeople();
  updateHint();
}

/** A lista de quem está na sala, montada do que já sabemos por presença. */
function refreshPeople() {
  const pessoas = [{ nick, sharing: Boolean(screenStream), cam: Boolean(cameraStream), self: true }];

  for (const [id, apelido] of nicks) {
    const estado = states.get(id) ?? { sharing: false, cam: false };
    pessoas.push({ nick: apelido, sharing: estado.sharing, cam: estado.cam, self: false });
  }

  ui.setPeople(pessoas);

  // O selo "Ao vivo" do cabeçalho: alguém nesta sala está transmitindo.
  dom.roomLive.hidden = !pessoas.some((pessoa) => pessoa.sharing);
}

function announceState() {
  signaling?.send({ t: 'state', sharing: Boolean(screenStream), cam: Boolean(cameraStream) });
  refreshPeople();
}

function applyPeerState(peerId) {
  const { sharing, cam } = states.get(peerId) ?? { sharing: false, cam: false };
  const name = nicks.get(peerId) ?? 'Convidado';
  const streams = sfu?.streamsOf(peerId);
  if (!streams) return;

  if (sharing) ui.ensureTile(peerId, name, streams.screen);
  else ui.removeTile(peerId);

  if (cam) ui.ensureCam(peerId, name, streams.camera);
  else ui.removeCam(peerId);

  refreshPeople();
}

/* ------------------------------------------------------- prévia da sala */

const THUMB_EVERY_MS = 8000;
const THUMB_WIDTH = 320;
let thumbTimer = null;

/**
 * Manda uma miniatura do que está sendo transmitido, para a lista de salas.
 *
 * Sai do próprio tile de quem transmite: um quadro desenhado num canvas de
 * 320px, em JPEG. Uns 10 KB a cada 8 s — nada perto do custo do vídeo.
 */
function sendThumb(video) {
  if (!video?.videoWidth || !signaling) return;

  const canvas = document.createElement('canvas');
  canvas.width = THUMB_WIDTH;
  canvas.height = Math.min(200, Math.round((THUMB_WIDTH * video.videoHeight) / video.videoWidth));
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);

  const data = canvas.toDataURL('image/jpeg', 0.6);
  // O servidor recusa acima de 48 KB; nem vale mandar.
  if (data.length < 60_000) signaling.send({ t: 'thumb', data });
}

function startThumbs(video) {
  stopThumbs();
  window.setTimeout(() => sendThumb(video), 1500);
  thumbTimer = window.setInterval(() => sendThumb(video), THUMB_EVERY_MS);
}

function stopThumbs() {
  window.clearInterval(thumbTimer);
  thumbTimer = null;
}

/* --------------------------------------------------------- compartilhamento */

async function startSharing(surface, nativo = null) {
  // Janela de programa com o som dele isolado: o app transmite sozinho, pela placa.
  if (nativo?.kind === 'window' && nativo.audio === 'processo' && (await canStreamNatively())) {
    if (await startNativeSharing(nativo)) return;

    // Não deu: segue pelo navegador. O capturador de som foi desligado para o
    // app usar o dele, então a escolha é refeita.
    const deNovo = await selectApp(nativo.sourceId);
    if (!deNovo.ok) {
      ui.toast('Esse programa não está mais aberto.', 'warn');
      return;
    }
    nativo = { ...nativo, ...deNovo };
  }

  try {
    screenStream = await captureScreen({ ...currentChoices(), surface });
  } catch (error) {
    // No app, escolher o programa já ligou o capturador de áudio dele. Sem
    // transmissão, ele ficaria rodando à toa até o app fechar.
    if (nativo) await stopAppAudio();
    if (error instanceof CaptureCancelled) return;

    ui.toast(`Não foi possível capturar a tela: ${error.message}`, 'error');
    return;
  }

  // No app desktop o áudio do processo escolhido chega por fora, como PCM
  // cru, e substitui o som da captura. É o que mantém a voz do Discord fora da
  // transmissão sem depender de cabo virtual nenhum.
  if (nativo?.audio === 'processo') {
    const track = await createAppAudioTrack();
    if (track) {
      swapAudioTrack(screenStream, track);
      ui.toast('Áudio isolado deste programa — a voz do Discord não entra.', 'info');
    }
  } else if (nativo) {
    ui.toast(
      `Sem áudio isolado (${nativo.motivo ?? 'motivo desconhecido'}). Vai o som do sistema.`,
      'warn'
    );
  }

  // Fora do app desktop, um dispositivo escolhido à mão substitui o áudio da
  // captura — o caminho do cabo de áudio virtual.
  const deviceId = nativo?.audio === 'processo' ? '' : dom.audioSource.value;
  if (deviceId) {
    try {
      const audio = await captureAudioInput(deviceId);
      swapAudioTrack(screenStream, audio.getAudioTracks()[0]);
    } catch (error) {
      ui.toast(`Não foi possível usar essa fonte de áudio: ${error.message}`, 'error');
    }
  }

  if (screenStream.getAudioTracks().length === 0 && canCaptureSystemAudio()) {
    ui.toast(
      'Sem áudio nesta transmissão. O navegador só captura som de aba ou de tela inteira — ' +
        'janela de app não traz.',
      'warn'
    );
  }

  // A barra nativa de "parar compartilhamento" também encerra por aqui.
  onStreamEnded(screenStream, () => stopSharing());

  const codec = await screenCodec();
  await sfu.setScreen(screenStream, { ...currentQuality(), codec });
  watchEncoder(codec);

  // A prévia mostra a transmissão como ela sai, no mesmo fps. Já foi um clone
  // a 10 fps para aliviar o jogo, e aí quem transmitia via a própria live
  // travando (10 quadros na tela, 50 no número do tile) enquanto quem assistia
  // recebia lisa. Com a janela do Concord coberta pelo jogo, o Windows nem
  // desenha a prévia.
  const meuTile = ui.ensureTile(SELF, `${nick} (você)`, screenStream, { muted: true });
  startThumbs(meuTile.video);

  dom.share.dataset.active = 'true';
  dom.shareTally.dataset.state = 'live';
  dom.selfTally.dataset.state = 'live';
  dom.shareLabel.textContent = 'Parar transmissão';

  announceState();
  updateHint();
}

/**
 * A transmissão pela placa: o app captura a janela e o som do programa e manda
 * direto ao servidor. Devolve false se não deu, para cair no navegador.
 */
async function startNativeSharing(nativo) {
  // O app captura o som do programa por conta própria.
  await stopAppAudio();

  try {
    nativeStream = await startNativeStream({
      request: (message) => signaling.request(message),
      sourceId: nativo.sourceId,
      fps: currentChoices().frameRate,
      mbps: effectiveBitrateMbps(),
      largura: RESOLUTIONS[dom.resolution.value]?.width ?? null,
      altura: RESOLUTIONS[dom.resolution.value]?.height ?? null,
      onEvent: handleNativeEvent,
    });
  } catch (error) {
    nativeStream = null;
    console.warn('[concord] a transmissão pela placa não começou; indo pelo navegador', error);
    ui.toast('Não deu para transmitir pela placa; indo pelo navegador.', 'warn');
    return false;
  }

  screenStream = createNativePreview(nativo.sourceId, nativo.thumbnail);
  const meuTile = ui.ensureTile(SELF, `${nick} (você)`, screenStream, { muted: true });
  startThumbs(meuTile.video);
  ui.toast('Transmitindo pela placa, com o áudio só deste programa.', 'info');

  dom.share.dataset.active = 'true';
  dom.shareTally.dataset.state = 'live';
  dom.selfTally.dataset.state = 'live';
  dom.shareLabel.textContent = 'Parar transmissão';

  announceState();
  updateHint();
  return true;
}

function handleNativeEvent(evento) {
  if (evento.tipo === 'inicio') {
    console.info(`[concord] transmissão pela placa: ${evento.codificador}, ${evento.largura}×${evento.altura}`);
  } else if (evento.tipo === 'estado') {
    const partes = ['H264 (placa, pelo app)'];
    if (evento.largura && evento.altura) partes.push(`${evento.largura}×${evento.altura}`);
    partes.push(`${Math.round(evento.fps)} fps`, `${evento.mbps.toFixed(1)} Mb/s`);
    nativeStats = partes.join(' · ');
  } else if (evento.tipo === 'aviso') {
    console.warn('[concord] transmissão pela placa:', evento);
  } else if (evento.tipo === 'parou' && nativeStream && evento.motivo !== 'parada pedida') {
    ui.toast(
      evento.motivo === 'janela fechou' ? 'A janela transmitida fechou.' : `A transmissão pela placa parou (${evento.motivo}).`,
      'warn'
    );
    stopSharing();
  }
}

async function stopSharing() {
  if (!screenStream) return;

  const nativa = nativeStream;
  nativeStream = null;
  nativeStats = '';

  stopStream(screenStream);
  screenStream = null;
  encoderWatch = null;

  if (nativa) await nativa.stop();

  stopThumbs();
  await stopAppAudio();
  await sfu.setScreen(null);
  ui.removeTile(SELF);

  dom.share.dataset.active = 'false';
  dom.shareTally.dataset.state = 'off';
  dom.selfTally.dataset.state = 'ready';
  dom.shareLabel.textContent = 'Compartilhar tela';

  announceState();
  updateHint();
}

async function toggleCamera() {
  if (cameraStream) {
    stopStream(cameraStream);
    cameraStream = null;

    await sfu.setCamera(null);
    ui.removeCam(SELF);
    dom.camera.dataset.active = 'false';
    announceState();
    updateHint();
    return;
  }

  try {
    cameraStream = await captureCamera();
  } catch (error) {
    const negada = error.name === 'NotAllowedError';
    ui.toast(
      negada ? 'Permissão de câmera negada pelo navegador.' : `Câmera indisponível: ${error.message}`,
      'error'
    );
    return;
  }

  await sfu.setCamera(cameraStream);
  ui.ensureCam(SELF, nick, cameraStream, { self: true });
  dom.camera.dataset.active = 'true';
  announceState();
  updateHint();
}

/** Mexer nos controles no meio da transmissão não reabre o seletor do navegador. */
async function applyChoices() {
  rememberChoices();
  updateHint();

  if (!screenStream) return;

  if (nativeStream) {
    ui.toast('Na transmissão pela placa, a qualidade nova vale a partir da próxima vez.', 'info');
    return;
  }

  const aceitou = await retuneScreen(screenStream, currentChoices());
  if (!aceitou) {
    ui.toast('A fonte não aceitou esse formato. O bitrate foi ajustado assim mesmo.', 'warn');
  }

  // O codec é decidido uma vez, ao começar a transmitir; aqui só muda o teto.
  await sfu.applyQuality(currentQuality());
}

/* -------------------------------------------------- tela de transmissão */

/**
 * O seletor de janelas do navegador é obrigatório e vem depois desta tela.
 * O que esta resolve é escolher o TIPO de fonte já sabendo o que acontece com
 * o áudio — a diferença entre transmitir só o jogo e transmitir a conversa do
 * Discord junto.
 */
function buildSurfacePicker() {
  dom.pickerOptions.replaceChildren();

  for (const [key, surface] of Object.entries(SURFACES)) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'source';
    card.dataset.surface = key;

    const name = document.createElement('span');
    name.className = 'source__name';
    name.textContent = surface.label;

    const hint = document.createElement('span');
    hint.className = 'source__hint';
    hint.textContent = surface.hint;

    const audio = document.createElement('span');
    audio.className = 'source__audio';
    audio.dataset.kind = surface.audioKind;
    audio.textContent = surface.audio;

    card.append(name, hint, audio);
    card.addEventListener('click', () => {
      closePicker();
      startSharing(key);
    });

    dom.pickerOptions.append(card);
  }
}

/**
 * No app desktop a lista é de programas de verdade, com miniatura ao vivo.
 *
 * Clicar num cartão fixa a fonte no processo principal, então a captura que
 * vem em seguida já sai direto naquela janela — sem o seletor do navegador.
 */
async function buildAppPicker() {
  dom.pickerOptions.replaceChildren();

  const loading = document.createElement('p');
  loading.className = 'picker__note';
  loading.textContent = 'Procurando programas abertos…';
  dom.pickerOptions.append(loading);

  const apps = await listApps();

  const grid = document.createElement('div');
  grid.className = 'apps';

  if (apps.length === 0) {
    loading.textContent = 'Nenhum programa encontrado.';
    return;
  }

  for (const app of apps) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'app';
    card.dataset.kind = app.kind;

    const thumb = document.createElement('div');
    thumb.className = 'app__thumb';
    if (app.thumbnail) {
      const image = document.createElement('img');
      image.src = app.thumbnail;
      image.alt = '';
      thumb.append(image);
    }

    const name = document.createElement('span');
    name.className = 'app__name';

    if (app.icon) {
      const icon = document.createElement('img');
      icon.className = 'app__icon';
      icon.src = app.icon;
      icon.alt = '';
      name.append(icon);
    }
    name.append(document.createTextNode(app.name));

    card.append(thumb, name);
    card.addEventListener('click', async () => {
      const escolha = await selectApp(app.id);
      if (!escolha.ok) {
        ui.toast('Esse programa não está mais aberto.', 'warn');
        buildAppPicker();
        return;
      }
      closePicker();
      startSharing(null, { ...escolha, sourceId: app.id, kind: app.kind, thumbnail: app.thumbnail });
    });

    grid.append(card);
  }

  dom.pickerOptions.replaceChildren(grid);
}

function buildPicker() {
  if (isDesktop()) return buildAppPicker();
  return buildSurfacePicker();
}

/** Rótulos de dispositivo exigem permissão de microfone; só pedimos ao abrir. */
async function buildAudioSources() {
  const { devices, named } = await listAudioInputs();

  const opcoes = [['', 'Áudio da própria captura']];
  for (const device of devices) {
    opcoes.push([device.deviceId, device.label || 'Dispositivo sem nome']);
  }

  const anterior = dom.audioSource.value;
  fillSelect(dom.audioSource, opcoes, anterior);

  dom.audioNote.textContent = named
    ? 'Escolher um dispositivo substitui o som da captura. É assim que se transmite só o áudio de um jogo, com um cabo de áudio virtual.'
    : 'Permita o microfone uma vez para o navegador revelar os nomes dos dispositivos.';
}

function openPicker() {
  const { resolution, frameRate, bitrateMbps } = currentChoices();
  dom.pickerQuality.textContent = [
    RESOLUTIONS[resolution]?.label ?? resolution,
    `${frameRate} fps`,
    formatBitrate(bitrateMbps),
  ].join(' · ');

  dom.picker.hidden = false;
  buildPicker();
  buildAudioSources();
  dom.pickerOptions.querySelector('.source, .app')?.focus();
}

function closePicker() {
  dom.picker.hidden = true;
  dom.share.focus();
}

/* ------------------------------------------------------------------- sinais */

function handleMessage(message) {
  switch (message.t) {
    case 'welcome': {
      selfId = message.selfId;
      peerCount = message.peers.length;

      for (const peer of message.peers) {
        nicks.set(peer.id, peer.nick);
        states.set(peer.id, { sharing: peer.sharing, cam: peer.cam });

        // Quem chega precisa pedir o que já está no ar; sem isto só veria
        // quem começasse a transmitir depois.
        for (const producer of peer.producers) {
          consumir(peer.id, producer.id);
        }

        applyPeerState(peer.id);
      }

      updatePeerCount();
      break;
    }

    case 'peer-join': {
      nicks.set(message.id, message.nick);
      states.set(message.id, { sharing: message.sharing, cam: message.cam });
      peerCount += 1;
      applyPeerState(message.id);
      updatePeerCount();
      ui.toast(`${message.nick} entrou.`, 'info');
      break;
    }

    case 'peer-leave': {
      const name = nicks.get(message.id);
      sfu.dropPeer(message.id);
      ui.removeTile(message.id);
      ui.removeCam(message.id);
      nicks.delete(message.id);
      states.delete(message.id);
      peerCount = Math.max(0, peerCount - 1);
      updatePeerCount();
      if (name) ui.toast(`${name} saiu.`, 'info');
      break;
    }

    case 'new-producer':
      consumir(message.peerId, message.id);
      break;

    case 'producer-closed':
      sfu.dropProducer(message.peerId, message.id);
      applyPeerState(message.peerId);
      break;

    case 'peer-state':
      states.set(message.id, { sharing: message.sharing, cam: message.cam });
      applyPeerState(message.id);
      break;

    case 'error':
      ui.toast(message.message, 'error');
      break;

    default:
      break;
  }
}

/** Pede uma trilha ao servidor e pendura o resultado na interface. */
function consumir(peerId, producerId) {
  sfu
    .consume({ producerId })
    .then((slot) => {
      // Quando alguém disser "não tem som", o console diz se a trilha sequer
      // chegou a ser pedida. É a janela para a mídia depois do deploy.
      console.info(`[concord] recebendo ${slot} de ${nicks.get(peerId) ?? peerId}`);
      applyPeerState(peerId);
    })
    .catch((error) => {
      console.error('[concord] não foi possível receber uma trilha', error);
      ui.toast(`Não foi possível receber a transmissão: ${error.message}`, 'error');
    });
}

function handleStatus(status, detail) {
  switch (status) {
    case 'connecting':
      dom.connStatus.textContent = 'conectando…';
      break;

    case 'online':
      dom.connStatus.textContent = 'conectado';
      signaling.send({ t: 'join', room: roomId, nick });
      break;

    case 'reconnecting':
      dom.connStatus.textContent = `reconectando em ${Math.round((detail.inMs ?? 0) / 1000)}s`;
      break;

    case 'offline': {
      dom.connStatus.textContent = 'desconectado';

      // Os ids do servidor não sobrevivem à queda, e os transportes morrem
      // com ela: tudo é remontado do zero no 'online' seguinte.
      for (const peerId of nicks.keys()) {
        ui.removeTile(peerId);
        ui.removeCam(peerId);
      }
      sfu?.close();
      nicks.clear();
      states.clear();
      peerCount = 0;
      updatePeerCount();
      break;
    }

    case 'fatal':
      ui.block(
        detail.code === 4002 ? 'Sala cheia' : 'Conexão recusada',
        detail.reason || 'O servidor encerrou a conexão. Volte ao início e tente de novo.'
      );
      break;

    default:
      break;
  }
}

/* ------------------------------------------------- vigia do codificador */


/** Ver createEncoderWatch e decideEncoder em capture.js. */
let encoderWatch = null;
let lastEncoder = null;

function watchEncoder(codec) {
  encoderWatch = createEncoderWatch(codec);
  lastEncoder = null;
}

async function checkEncoder(sample) {
  // Quem codifica fica no console: é a primeira pergunta quando o jogo engasga.
  if (sample?.implementation && sample.implementation !== lastEncoder) {
    lastEncoder = sample.implementation;
    console.info(`[concord] codificador da tela: ${sample.implementation} (${sample.hardware ? 'placa' : 'CPU'})`);
  }

  const decisao = decideEncoder(encoderWatch, sample);
  encoderWatch = decisao.watch;

  if (decisao.acao === 'refazer') {
    console.warn('[concord] a placa parou de codificar; refazendo o codificador');
    if (decisao.primeira) {
      ui.toast('A placa de vídeo parou de codificar a transmissão. Religando o codificador.', 'warn');
    } else if (dropMotionHint(screenStream)) {
      // Religar uma vez não bastou: a dica pode ser o que manda para a CPU.
      console.warn('[concord] tirando a dica "motion" da captura');
    }
    await sfu.restartScreenVideo();
    await sfu.applyQuality(currentQuality());
  } else if (decisao.acao === 'avisar') {
    ui.toast(
      'A transmissão está sendo codificada pela CPU: a placa recusou o codificador. ' +
        'Baixar a resolução ou fechar outro programa que grava a tela (como o replay da NVIDIA) costuma resolver.',
      'warn'
    );
  }
}

/* ------------------------------------------------------------- estatísticas */

async function sampleStats() {
  if (!sfu) return;

  if (screenStream && nativeStream) {
    ui.setTileStats(SELF, nativeStats);
  } else if (screenStream) {
    const sample = meter(await sfu.outboundStats(), 'out');
    ui.setTileStats(SELF, formatStats(sample));
    await checkEncoder(sample);
  }

  await Promise.all(
    [...nicks.keys()].map(async (peerId) => {
      if (!ui.hasTile(peerId)) return;
      const sample = meter(await sfu.inboundStats(peerId), `in:${peerId}`);
      ui.setTileStats(peerId, formatStats(sample));
    })
  );
}

/* ------------------------------------------------------------------ arranque */

async function boot() {
  // A sessão ainda é conferida aqui: se o cookie expirou, é melhor voltar ao
  // início do que abrir uma sala que não vai conectar.
  try {
    const response = await fetch('/api/session');
    const { authenticated } = await response.json();
    if (!authenticated) throw new Error('sessão expirada');
  } catch {
    window.location.href = '/';
    return;
  }

  signaling = createSignaling({ onMessage: handleMessage, onStatus: handleStatus });

  sfu = createSfuClient({
    request: (message) => signaling.request(message),
    onState: (direction, state) => {
      // Quando alguém disser que "não aparece nada", o console conta em que
      // ponto o transporte parou. É a janela para a mídia depois do deploy.
      console.info(`[concord] transporte de ${direction}: ${state}`);

      if (state === 'failed') {
        ui.toast(
          direction === 'send'
            ? 'A transmissão não conseguiu alcançar o servidor.'
            : 'Não foi possível receber a transmissão do servidor.',
          'error'
        );
      }
    },
  });

  window.setInterval(sampleStats, STATS_INTERVAL_MS);
  updatePeerCount();
}

/* -------------------------------------------------------------- pré-voo e UI */

buildControls();

if (!canShareScreen()) {
  ui.block(
    'Navegador sem suporte',
    'Este navegador não consegue compartilhar tela. Use Chrome ou Edge no computador.'
  );
  dom.share.disabled = true;
} else if (!canCaptureSystemAudio()) {
  ui.toast('Este navegador não captura o áudio do sistema. Use Chrome ou Edge para o som ir junto.', 'warn');
}

if (!isDesktop()) buildPicker();

dom.share.addEventListener('click', () => (screenStream ? stopSharing() : openPicker()));
dom.pickerCancel.addEventListener('click', closePicker);

dom.picker.addEventListener('click', (event) => {
  if (event.target === dom.picker) closePicker();
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;

  if (!dom.picker.hidden) closePicker();
  else if (!dom.peoplePanel.hidden) {
    dom.peoplePanel.hidden = true;
    dom.people.setAttribute('aria-expanded', 'false');
  }
});
dom.camera.addEventListener('click', toggleCamera);

for (const control of [dom.resolution, dom.framerate, dom.bitrate]) {
  control.addEventListener('change', applyChoices);
}

dom.people.addEventListener('click', (event) => {
  event.stopPropagation();
  const abrindo = dom.peoplePanel.hidden;
  dom.peoplePanel.hidden = !abrindo;
  dom.people.setAttribute('aria-expanded', String(abrindo));
});

// Clicar fora fecha: um painel que só fecha no próprio botão vira estorvo.
document.addEventListener('click', (event) => {
  if (dom.peoplePanel.hidden) return;
  if (dom.peoplePanel.contains(event.target)) return;

  dom.peoplePanel.hidden = true;
  dom.people.setAttribute('aria-expanded', 'false');
});

/* ------------------------------------------------------ atualização do app */

const UPDATE_MESSAGES = {
  atualizado: (r) => [`O app já está na versão mais nova${r.version ? ` (${r.version})` : ''}.`, 'info'],
  baixando: (r) => [`Baixando a versão ${r.version ?? 'nova'}. O app avisa quando der para instalar.`, 'info'],
  pronta: (r) => [`A versão ${r.version ?? 'nova'} está pronta: reinicie o app para instalar.`, 'info'],
  indisponivel: () => ['Este app não se atualiza sozinho (versão de desenvolvimento).', 'warn'],
  erro: (r) => [`Não foi possível procurar atualização: ${r.message ?? 'erro desconhecido'}.`, 'error'],
};

if (canCheckUpdates()) {
  dom.appUpdate.hidden = false;

  dom.appUpdate.addEventListener('click', async () => {
    dom.appUpdate.disabled = true;
    try {
      const resultado = await checkForUpdates();
      const montar = UPDATE_MESSAGES[resultado?.status] ?? UPDATE_MESSAGES.erro;
      ui.toast(...montar(resultado ?? {}));
    } finally {
      dom.appUpdate.disabled = false;
    }
  });
}

/* ------------------------------------------------------- barra lateral */

const ROOM_KEY = 'concord:room';

/** Mesma regra do servidor e da tela de entrada. */
function slugify(raw) {
  return raw.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-_]/g, '').slice(0, 40);
}

createThemeSwitch(dom.themeSwitch);

dom.meNick.textContent = nick;
dom.meAvatar.textContent = (nick.trim()[0] ?? '?').toUpperCase();

if (roomId && nick) {
  createRoomsSidebar({
    dom: {
      liveList: dom.liveRooms,
      liveEmpty: dom.liveEmpty,
      recentList: dom.recentRooms,
      recentEmpty: dom.recentEmpty,
      searchForm: dom.roomSearch,
      searchInput: dom.roomSearchInput,
    },
    current: roomId,
    slugify,
    // Sair pela navegação fecha a transmissão e a conexão pelo beforeunload,
    // como sair pelo botão.
    go: (destino) => {
      window.location.href = `/s/${encodeURIComponent(destino)}`;
    },
  });
}

/* ------------------------------------------------------------------ Clip */

const CLIP_TOAST = {
  salvo: (e) => [`Clip salvo${e.jogo ? ` · ${e.jogo}` : ''}`, 'clip'],
  falhou: (e) => [e.mensagem ?? 'Não foi possível salvar o clip.', 'error'],
};

/** O botão mostra a tecla e diz se o Clip está ligado. */
function paintClip(estado) {
  if (!estado) return;
  const ligado = Boolean(estado.ligado);

  dom.clipSave.dataset.state = ligado ? estado.estado : 'desligado';
  dom.clipSave.title = ligado
    ? `Salvar os últimos segundos${estado.jogo ? ` de ${estado.jogo}` : ' do jogo'}`
    : 'O Clip está desligado. Clique para abrir as configurações.';
  dom.clipHotkey.hidden = !ligado || !estado.hotkey;
  dom.clipHotkey.textContent = estado.hotkey ?? '';
}

let clipLigado = false;

if (canOpenClipSettings()) {
  dom.clipControls.hidden = false;
  dom.clipSettings.addEventListener('click', openClipSettings);

  if (canSaveClip()) {
    dom.clipSave.hidden = false;

    clipStatus().then((estado) => {
      clipLigado = Boolean(estado?.ligado);
      paintClip(estado);
    });

    dom.clipSave.addEventListener('click', async () => {
      // Desligado, o botão leva às configurações em vez de falhar.
      if (!clipLigado) {
        openClipSettings();
        return;
      }

      dom.clipSave.disabled = true;
      try {
        const resultado = await saveClip();
        // O sucesso chega também como evento 'salvo'; só a falha é dita aqui.
        if (!resultado.ok && resultado.motivo !== 'ocupado') {
          ui.toast(resultado.mensagem ?? 'Não foi possível salvar o clip.', 'warn');
        }
      } finally {
        dom.clipSave.disabled = false;
      }
    });

    onClip((evento) => {
      if (evento?.tipo === 'estado') {
        clipLigado = Boolean(evento.ligado);
        paintClip(evento);
        return;
      }
      const montar = CLIP_TOAST[evento?.tipo];
      if (montar) ui.toast(...montar(evento));
    });
  }
}

dom.copyLink.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(window.location.href);
    ui.toast('Link da sala copiado.', 'info');
  } catch {
    ui.toast(window.location.href, 'info');
  }
});

window.addEventListener('beforeunload', () => {
  stopStream(screenStream);
  stopStream(cameraStream);
  signaling?.close();
});

// A sala aberta por último é para onde o Concord leva na próxima vez, venha
// ela de um link, da busca ou da tela de entrada. Quem chega por link sem ter
// apelido também: a tela de entrada já a mostra preenchida.
if (roomId) {
  try {
    localStorage.setItem(ROOM_KEY, roomId);
  } catch {
    /* Sem armazenamento: só não lembra. */
  }
}

if (!roomId || !nick) window.location.href = '/';

if (roomId && nick && canShareScreen()) {
  boot();
}
