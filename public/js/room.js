/**
 * Ponto de entrada da sala: liga sinalização, mesh, captura e interface.
 *
 * Toda a lógica de verdade mora nos módulos; aqui só se decide quem chama
 * quem e em que ordem.
 */

import { createSignaling } from './signaling.js';
import { createMesh } from './mesh.js';
import { createUI } from './ui.js';
import { createRateMeter, formatStats } from './stats.js';
import { createAppAudioTrack, isDesktop, listApps, selectApp, stopAppAudio } from './native.js';
import {
  BITRATES,
  CaptureCancelled,
  DEFAULTS,
  FRAME_RATES,
  PRIORITIES,
  RESOLUTIONS,
  SURFACES,
  canCaptureSystemAudio,
  canShareScreen,
  captureAudioInput,
  captureCamera,
  captureScreen,
  estimatedUploadMbps,
  formatBitrate,
  listAudioInputs,
  onStreamEnded,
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
  connStatus: document.getElementById('conn-status'),
  peerCount: document.getElementById('peer-count'),
  selfTally: document.getElementById('self-tally'),
  share: document.getElementById('share'),
  shareTally: document.getElementById('share-tally'),
  shareLabel: document.getElementById('share-label'),
  resolution: document.getElementById('resolution'),
  framerate: document.getElementById('framerate'),
  bitrate: document.getElementById('bitrate'),
  priority: document.getElementById('priority'),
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
// Um `peer-state` pode chegar antes de `mesh.add` terminar. Guardar o último
// estado conhecido evita que quem já estava transmitindo apareça vazio.
const states = new Map();
const meter = createRateMeter();

let mesh = null;
let signaling = null;
let selfId = null;
let screenStream = null;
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
  fillSelect(
    dom.priority,
    Object.entries(PRIORITIES).map(([key, p]) => [key, p.label]),
    escolhas.priority
  );
}

function currentBitrateMbps() {
  return dom.bitrate.value === 'auto' ? null : Number(dom.bitrate.value);
}

function currentChoices() {
  return {
    resolution: dom.resolution.value,
    frameRate: Number(dom.framerate.value),
    bitrateMbps: currentBitrateMbps(),
    priority: dom.priority.value,
  };
}

function rememberChoices() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(currentChoices()));
  } catch {
    /* Sem armazenamento: só não lembra na próxima. */
  }
}

function currentQuality() {
  const priority = PRIORITIES[dom.priority.value] ?? PRIORITIES[DEFAULTS.priority];
  const mbps = currentBitrateMbps();

  return {
    // `null` significa sem teto: quem decide passa a ser o navegador.
    maxBitrate: mbps === null ? null : mbps * 1_000_000,
    degradationPreference: priority.degradationPreference,
  };
}

/** Custo estimado de upload. Informação, não trava. */
function updateHint() {
  const peers = mesh?.size ?? 0;

  if (peers === 0) {
    dom.hint.textContent = '';
    return;
  }

  const upload = estimatedUploadMbps({
    bitrateMbps: currentBitrateMbps(),
    peers,
    camera: Boolean(cameraStream),
  });

  dom.hint.textContent =
    upload === null ? 'bitrate a cargo do navegador' : `≈ ${upload} Mb/s de upload`;
}

/* ------------------------------------------------------------------ estado */

function updatePeerCount() {
  const total = (mesh?.size ?? 0) + 1;
  dom.peerCount.textContent = total === 1 ? 'só você' : `${total} na sala`;
  updateHint();
}

function announceState() {
  signaling?.send({ t: 'state', sharing: Boolean(screenStream), cam: Boolean(cameraStream) });
}

function applyPeerState(peerId) {
  const peer = mesh?.get(peerId);
  if (!peer) return;

  const { sharing, cam } = states.get(peerId) ?? { sharing: false, cam: false };
  const name = nicks.get(peerId) ?? 'Convidado';

  if (sharing) ui.ensureTile(peerId, name, peer.screenStream);
  else ui.removeTile(peerId);

  if (cam) ui.ensureCam(peerId, name, peer.camStream);
  else ui.removeCam(peerId);
}

/* --------------------------------------------------------- compartilhamento */

async function startSharing(surface, nativo = null) {
  try {
    screenStream = await captureScreen({ ...currentChoices(), surface });
  } catch (error) {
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

  await mesh.setScreen(screenStream);
  await mesh.setQuality(currentQuality());

  ui.ensureTile(SELF, `${nick} (você)`, screenStream, { muted: true });

  dom.share.dataset.active = 'true';
  dom.shareTally.dataset.state = 'live';
  dom.selfTally.dataset.state = 'live';
  dom.shareLabel.textContent = 'Parar transmissão';

  announceState();
  updateHint();
}

async function stopSharing() {
  if (!screenStream) return;

  stopStream(screenStream);
  screenStream = null;

  await stopAppAudio();
  await mesh.setScreen(null);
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

    await mesh.setCamera(null);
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

  await mesh.setCamera(cameraStream);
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

  const aceitou = await retuneScreen(screenStream, currentChoices());
  if (!aceitou) {
    ui.toast('A fonte não aceitou esse formato. O bitrate foi ajustado assim mesmo.', 'warn');
  }

  await mesh.setQuality(currentQuality());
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
      startSharing(null, escolha);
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
  const { resolution, frameRate, bitrateMbps, priority } = currentChoices();
  dom.pickerQuality.textContent = [
    RESOLUTIONS[resolution]?.label ?? resolution,
    `${frameRate} fps`,
    formatBitrate(bitrateMbps),
    PRIORITIES[priority]?.label ?? priority,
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
      mesh.setSelfId(selfId);

      for (const peer of message.peers) {
        nicks.set(peer.id, peer.nick);
        states.set(peer.id, { sharing: peer.sharing, cam: peer.cam });
        mesh.add(peer.id, peer.nick).then(() => applyPeerState(peer.id));
      }

      updatePeerCount();
      break;
    }

    case 'peer-join': {
      nicks.set(message.id, message.nick);
      mesh.add(message.id, message.nick).then(() => {
        applyPeerState(message.id);
        updatePeerCount();
      });
      ui.toast(`${message.nick} entrou.`, 'info');
      break;
    }

    case 'peer-leave': {
      const name = nicks.get(message.id);
      mesh.remove(message.id);
      ui.removeTile(message.id);
      ui.removeCam(message.id);
      nicks.delete(message.id);
      states.delete(message.id);
      updatePeerCount();
      if (name) ui.toast(`${name} saiu.`, 'info');
      break;
    }

    case 'signal':
      mesh.handleSignal(message.from, message.data);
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

      // Os ids do servidor não sobrevivem à queda: o mesh inteiro é remontado
      // no 'online' seguinte.
      for (const peer of mesh.list()) {
        ui.removeTile(peer.peerId);
        ui.removeCam(peer.peerId);
      }
      mesh.reset();
      nicks.clear();
      states.clear();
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

/* ------------------------------------------------------------- estatísticas */

async function sampleStats() {
  if (!mesh) return;

  const peers = mesh.list();

  if (screenStream && peers.length > 0) {
    const sample = meter(await peers[0].outboundStats(), 'out');
    ui.setTileStats(SELF, formatStats(sample));
  }

  await Promise.all(
    peers.map(async (peer) => {
      if (!ui.hasTile(peer.peerId)) return;
      const sample = meter(await peer.inboundStats(), `in:${peer.peerId}`);
      ui.setTileStats(peer.peerId, formatStats(sample));
    })
  );
}

/* ------------------------------------------------------------------ arranque */

async function boot() {
  let ice;
  try {
    const response = await fetch('/api/ice');
    if (!response.ok) throw new Error('sessão expirada');
    ice = await response.json();
  } catch {
    window.location.href = '/';
    return;
  }

  mesh = createMesh({
    iceServers: ice.iceServers,
    send: (message) => signaling?.send(message),
    onPeerRemoved: () => updatePeerCount(),
    onConnectionState: (peerId, state) => {
      // Quando alguém reclamar que "não aparece nada", o console conta em que
      // ponto a conexão parou. É a única janela para o P2P depois do deploy.
      console.info(`[concord] ${nicks.get(peerId) ?? peerId}: ${state}`);

      if (state === 'failed') {
        ui.toast(`Conexão com ${nicks.get(peerId) ?? 'alguém'} caiu. Tentando de novo…`, 'warn');
      }
    },
  });

  signaling = createSignaling({ onMessage: handleMessage, onStatus: handleStatus });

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
  if (event.key === 'Escape' && !dom.picker.hidden) closePicker();
});
dom.camera.addEventListener('click', toggleCamera);

for (const control of [dom.resolution, dom.framerate, dom.bitrate, dom.priority]) {
  control.addEventListener('change', applyChoices);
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

if (!roomId || !nick) {
  window.location.href = '/';
} else if (canShareScreen()) {
  boot();
}
