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
import {
  CaptureCancelled,
  DEFAULT_PRESET,
  DEFAULT_RESOLUTION,
  PRESETS,
  RESOLUTIONS,
  canCaptureSystemAudio,
  canShareScreen,
  captureCamera,
  captureScreen,
  onStreamEnded,
  stopStream,
  suggestedResolution,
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
  preset: document.getElementById('preset'),
  resolution: document.getElementById('resolution'),
  shareLabel: document.getElementById('share-label'),
  camera: document.getElementById('camera'),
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
let suggestedOnce = false;

dom.roomName.textContent = roomId || '—';

/* ---------------------------------------------------------------- pré-voo */

if (!canShareScreen()) {
  ui.block(
    'Navegador sem suporte',
    'Este navegador não consegue compartilhar tela. Use Chrome ou Edge no computador.'
  );
  dom.share.disabled = true;
} else if (!canCaptureSystemAudio()) {
  dom.hint.textContent = 'sem áudio do sistema neste navegador';
}

if (!roomId) {
  window.location.href = '/';
} else if (!nick) {
  // Sem apelido não dá para entrar; a tela inicial resolve isso.
  window.location.href = '/';
}

/* ------------------------------------------------------------------ estado */

function currentQuality() {
  const preset = PRESETS[dom.preset.value] ?? PRESETS[DEFAULT_PRESET];
  const size = RESOLUTIONS[dom.resolution.value] ?? RESOLUTIONS[DEFAULT_RESOLUTION];

  return {
    maxBitrate: size.maxBitrate,
    degradationPreference: preset.degradationPreference,
  };
}

function updatePeerCount() {
  const total = (mesh?.size ?? 0) + 1;
  dom.peerCount.textContent = total === 1 ? 'só você' : `${total} na sala`;

  if (suggestedOnce || total < 3) return;

  // O aviso sai comparando bitrate, não o nome da resolução: assim continua
  // certo quando a escala mudar.
  const atual = RESOLUTIONS[dom.resolution.value] ?? RESOLUTIONS[DEFAULT_RESOLUTION];
  const sugerida = RESOLUTIONS[suggestedResolution(total)];
  if (atual.maxBitrate <= sugerida.maxBitrate) return;

  const upload = Math.round((atual.maxBitrate * (total - 1)) / 1_000_000);

  suggestedOnce = true;
  ui.toast(
    `Com ${total} pessoas, transmitir em ${atual.label} pede cerca de ${upload} Mbps ` +
      `de upload — uma cópia por pessoa. Se travar, ${sugerida.label} resolve.`,
    'warn'
  );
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

/* ---------------------------------------------------------- compartilhamento */

async function startSharing() {
  try {
    screenStream = await captureScreen({
      preset: dom.preset.value,
      resolution: dom.resolution.value,
    });
  } catch (error) {
    if (error instanceof CaptureCancelled) return;

    ui.toast(`Não foi possível capturar a tela: ${error.message}`, 'error');
    return;
  }

  if (screenStream.getAudioTracks().length === 0 && canCaptureSystemAudio()) {
    ui.toast(
      'Sem áudio nesta transmissão. O Chrome só captura som de aba ou de tela inteira — ' +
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
}

async function stopSharing() {
  if (!screenStream) return;

  stopStream(screenStream);
  screenStream = null;

  await mesh.setScreen(null);
  ui.removeTile(SELF);

  dom.share.dataset.active = 'false';
  dom.shareTally.dataset.state = 'off';
  dom.selfTally.dataset.state = 'ready';
  dom.shareLabel.textContent = 'Compartilhar tela';

  announceState();
}

async function toggleCamera() {
  if (cameraStream) {
    stopStream(cameraStream);
    cameraStream = null;

    await mesh.setCamera(null);
    ui.removeCam(SELF);
    dom.camera.dataset.active = 'false';
    announceState();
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
}

/** Trocar preset ou resolução no meio da transmissão não reabre o seletor. */
async function retuneLiveStream() {
  if (!screenStream) return;

  const preset = PRESETS[dom.preset.value] ?? PRESETS[DEFAULT_PRESET];
  const size = RESOLUTIONS[dom.resolution.value] ?? RESOLUTIONS[DEFAULT_RESOLUTION];
  const [track] = screenStream.getVideoTracks();

  if (track) {
    track.contentHint = preset.contentHint;
    try {
      await track.applyConstraints({
        width: { ideal: size.width },
        height: { ideal: size.height },
        frameRate: { ideal: preset.frameRate, max: preset.frameRate },
      });
    } catch {
      ui.toast('A fonte não aceitou essa resolução. O bitrate foi ajustado assim mesmo.', 'warn');
    }
  }

  await mesh.setQuality(currentQuality());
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

dom.share.addEventListener('click', () => (screenStream ? stopSharing() : startSharing()));
dom.camera.addEventListener('click', toggleCamera);
dom.preset.addEventListener('change', retuneLiveStream);
dom.resolution.addEventListener('change', retuneLiveStream);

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

if (roomId && nick && canShareScreen()) boot();
