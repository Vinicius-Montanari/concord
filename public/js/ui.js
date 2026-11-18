/**
 * Interface da sala.
 *
 * Não conhece WebRTC: recebe MediaStream prontos e strings de estado. Os
 * streams são presos ao elemento uma vez e nunca trocados — quem transmite
 * troca a trilha por baixo, e o `<video>` nem percebe.
 */

const TOAST_MS = 6000;

/** Quanto as animações de saída levam (style.css: `sai` e `toast-sai`). */
const SAIDA_MS = 200;

/**
 * Tira um elemento da tela depois da animação de saída. Quem pede menos
 * movimento no sistema não tem animação, e o elemento sai na hora.
 */
function removerSuave(no, depois = () => {}) {
  const semMovimento = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  if (semMovimento) {
    no.remove();
    depois();
    return;
  }
  no.dataset.saindo = 'true';
  window.setTimeout(() => {
    no.remove();
    depois();
  }, SAIDA_MS);
}

const ICONE_SOM =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z"/><path d="M16 9a4 4 0 0 1 0 6M18.5 6.5a7.5 7.5 0 0 1 0 11"/></svg>';
const ICONE_MUDO =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z"/><path d="M16.5 9.5l5 5M21.5 9.5l-5 5"/></svg>';

/**
 * A política de autoplay do Chrome só libera som depois de uma interação com o
 * domínio. Login e entrada na sala costumam bastar, mas quando não bastam a
 * saída é destravar tudo no primeiro clique seguinte.
 */
function playSafely(video, onBlocked) {
  video.play().catch(() => onBlocked?.(video));
}

export function createUI({ stage, nosignal, filmstrip, toasts, blocker, peoplePanel }) {
  const tiles = new Map();
  const cams = new Map();
  const blockedVideos = new Set();

  /**
   * Volume escolhido para cada pessoa, guardado fora do tile.
   *
   * O tile é destruído e recriado toda vez que alguém para e recomeça a
   * transmitir. Sem guardar aqui, o volume voltaria ao máximo a cada retomada e
   * a pessoa teria que baixar de novo.
   */
  const volumes = new Map();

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

  /**
   * Volume por pessoa, aplicado só aqui.
   *
   * Mexer nisto não muda nada para os outros: é o volume do elemento de vídeo
   * desta máquina, e não a transmissão.
   */
  function buildVolume(peerId, video) {
    const wrap = document.createElement('div');
    wrap.className = 'tile__volume';

    const guardado = volumes.get(peerId) ?? 1;
    video.volume = guardado;
    video.muted = guardado === 0;

    const botao = document.createElement('button');
    botao.type = 'button';
    botao.className = 'tile__mute';
    botao.title = 'Silenciar só para você';

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.className = 'tile__slider';
    slider.min = '0';
    slider.max = '1';
    slider.step = '0.05';
    slider.value = String(guardado);
    slider.title = 'Volume desta transmissão, só para você';

    const pintar = () => {
      const mudo = video.muted || video.volume === 0;
      // Ícones de traço em texto fixo, sem emoji: o visual é o do resto da sala.
      botao.innerHTML = mudo ? ICONE_MUDO : ICONE_SOM;
      botao.dataset.muted = String(mudo);
      botao.setAttribute('aria-label', mudo ? 'Ativar som' : 'Silenciar');
    };

    botao.addEventListener('click', () => {
      video.muted = !video.muted;
      // Desmutar com o slider no zero não produziria som nenhum, e a pessoa
      // acharia que o botão está quebrado.
      if (!video.muted && video.volume === 0) {
        video.volume = 0.5;
        slider.value = '0.5';
      }
      volumes.set(peerId, video.muted ? 0 : video.volume);
      pintar();
    });

    slider.addEventListener('input', () => {
      video.volume = Number(slider.value);
      video.muted = video.volume === 0;
      volumes.set(peerId, video.volume);
      pintar();
    });

    pintar();
    wrap.append(botao, slider);
    return wrap;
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

      const body = document.createElement('div');
      body.className = 'tile__body';

      const video = document.createElement('video');
      video.className = 'tile__video';
      video.autoplay = true;
      video.playsInline = true;
      // O próprio vídeo entra mudo: ouvir o som do próprio jogo em eco é ruim.
      video.muted = muted;
      video.srcObject = stream;

      head.append(tally, name);

      // O controle precisa do elemento de vídeo, então vem depois dele. E o
      // próprio tile já entra mudo: oferecer volume nele seria enganoso.
      if (!muted) head.append(buildVolume(peerId, video));

      head.append(stats);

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

      // Sai do mapa na hora (um tile novo da mesma pessoa pode entrar já), mas
      // o vídeo só solta a trilha quando a animação de saída termina.
      tiles.delete(peerId);
      removerSuave(tile.root, () => {
        tile.video.srcObject = null;
      });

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

      cams.delete(peerId);
      removerSuave(cam.root, () => {
        cam.video.srcObject = null;
      });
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

      window.setTimeout(() => removerSuave(node), TOAST_MS);
      return node;
    },

    /** Redesenha a lista de quem está na sala. */
    setPeople(pessoas) {
      if (!peoplePanel) return;

      peoplePanel.replaceChildren();

      for (const pessoa of pessoas) {
        const linha = document.createElement('div');
        linha.className = 'person';

        const tally = document.createElement('span');
        tally.className = 'tally';
        tally.dataset.state = pessoa.sharing ? 'live' : 'ready';

        const nick = document.createElement('span');
        nick.className = 'person__nick';
        nick.textContent = pessoa.self ? `${pessoa.nick} (você)` : pessoa.nick;

        const marcas = document.createElement('span');
        marcas.className = 'person__marks';

        const tela = document.createElement('span');
        tela.className = 'person__mark';
        tela.dataset.on = String(Boolean(pessoa.sharing));
        tela.textContent = 'tela';

        const cam = document.createElement('span');
        cam.className = 'person__mark';
        cam.dataset.on = String(Boolean(pessoa.cam));
        cam.textContent = 'cam';

        marcas.append(tela, cam);
        linha.append(tally, nick, marcas);
        peoplePanel.append(linha);
      }
    },

    block(title, text) {
      blocker.querySelector('#blocker-title').textContent = title;
      blocker.querySelector('#blocker-text').textContent = text;
      blocker.hidden = false;
    },
  };

  return api;
}
