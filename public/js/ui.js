/**
 * Interface da sala.
 *
 * Não conhece WebRTC: recebe MediaStream prontos e strings de estado. Os
 * streams são presos ao elemento uma vez e nunca trocados — quem transmite
 * troca a trilha por baixo, e o `<video>` nem percebe.
 */

const TOAST_MS = 6000;

/**
 * A política de autoplay do Chrome só libera som depois de uma interação com o
 * domínio. Login e entrada na sala costumam bastar, mas quando não bastam a
 * saída é destravar tudo no primeiro clique seguinte.
 */
function playSafely(video, onBlocked) {
  video.play().catch(() => onBlocked?.(video));
}

export function createUI({ stage, nosignal, filmstrip, toasts, blocker }) {
  const tiles = new Map();
  const cams = new Map();
  const blockedVideos = new Set();

  let focused = null;

  function onAutoplayBlocked(video) {
    if (blockedVideos.size === 0) {
      api.toast('Clique em qualquer lugar da página para liberar o áudio.', 'warn');

      document.addEventListener(
        'click',
        () => {
          for (const blocked of blockedVideos) blocked.play().catch(() => {});
          blockedVideos.clear();
        },
        { once: true }
      );
    }

    blockedVideos.add(video);
  }

  function refreshStage() {
    stage.dataset.count = String(tiles.size);
    nosignal.hidden = tiles.size > 0;
  }

  function setFocus(peerId) {
    focused = focused === peerId ? null : peerId;
    stage.dataset.focus = focused ? 'true' : 'false';

    for (const [id, tile] of tiles) {
      tile.root.dataset.focused = String(id === focused);
      tile.expand.textContent = id === focused ? 'Reduzir' : 'Ampliar';
    }
  }

  const api = {
    /** Cria o tile de tela de alguém, ou devolve o que já existe. */
    ensureTile(peerId, nick, stream, { muted = false } = {}) {
      const existing = tiles.get(peerId);
      if (existing) return existing;

      const root = document.createElement('article');
      root.className = 'tile';
      root.dataset.peer = peerId;
      root.dataset.live = 'false';
      root.dataset.focused = 'false';

      const head = document.createElement('header');
      head.className = 'tile__head';

      const tally = document.createElement('span');
      tally.className = 'tally';
      tally.dataset.state = 'live';

      const name = document.createElement('span');
      name.className = 'tile__nick';
      name.textContent = nick;

      const stats = document.createElement('span');
      stats.className = 'tile__stats';

      head.append(tally, name, stats);

      const body = document.createElement('div');
      body.className = 'tile__body';

      const video = document.createElement('video');
      video.className = 'tile__video';
      video.autoplay = true;
      video.playsInline = true;
      // O próprio vídeo entra mudo: ouvir o som do próprio jogo em eco é ruim.
      video.muted = muted;
      video.srcObject = stream;

      const expand = document.createElement('button');
      expand.className = 'tile__expand';
      expand.type = 'button';
      expand.textContent = 'Ampliar';
      expand.addEventListener('click', () => setFocus(peerId));

      body.append(video, expand);
      root.append(head, body);
      stage.append(root);

      playSafely(video, onAutoplayBlocked);

      const tile = { root, video, stats, name, expand };
      tiles.set(peerId, tile);
      refreshStage();

      return tile;
    },

    removeTile(peerId) {
      const tile = tiles.get(peerId);
      if (!tile) return;

      tile.video.srcObject = null;
      tile.root.remove();
      tiles.delete(peerId);

      if (focused === peerId) {
        focused = null;
        stage.dataset.focus = 'false';
      }

      refreshStage();
    },

    setTileStats(peerId, text) {
      const tile = tiles.get(peerId);
      if (tile) tile.stats.textContent = text;
    },

    renameTile(peerId, nick) {
      const tile = tiles.get(peerId);
      if (tile) tile.name.textContent = nick;
    },

    hasTile(peerId) {
      return tiles.has(peerId);
    },

    ensureCam(peerId, nick, stream, { self = false } = {}) {
      if (cams.has(peerId)) return;

      const root = document.createElement('div');
      root.className = self ? 'cam cam--self' : 'cam';
      root.dataset.peer = peerId;

      const video = document.createElement('video');
      video.className = 'cam__video';
      video.autoplay = true;
      video.playsInline = true;
      video.muted = true; // A câmera nunca carrega áudio neste projeto.
      video.srcObject = stream;

      const name = document.createElement('span');
      name.className = 'cam__nick';
      name.textContent = self ? `${nick} (você)` : nick;

      root.append(video, name);
      filmstrip.append(root);
      cams.set(peerId, { root, video, name });

      playSafely(video, onAutoplayBlocked);
    },

    removeCam(peerId) {
      const cam = cams.get(peerId);
      if (!cam) return;

      cam.video.srcObject = null;
      cam.root.remove();
      cams.delete(peerId);
    },

    hasCam(peerId) {
      return cams.has(peerId);
    },

    toast(message, kind = 'info') {
      const node = document.createElement('div');
      node.className = 'toast';
      node.dataset.kind = kind;
      node.textContent = message;
      toasts.append(node);

      window.setTimeout(() => node.remove(), TOAST_MS);
      return node;
    },

    block(title, text) {
      blocker.querySelector('#blocker-title').textContent = title;
      blocker.querySelector('#blocker-text').textContent = text;
      blocker.hidden = false;
    },
  };

  return api;
}
