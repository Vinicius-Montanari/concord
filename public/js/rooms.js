/**
 * A barra lateral de salas: as que têm gente agora e as que você abriu.
 *
 * As funções de cima são puras (testadas sem navegador); `createRoomsSidebar`
 * liga isso ao DOM, ao servidor e ao histórico guardado neste aparelho.
 */

/** Quantas salas o histórico guarda. */
export const MAX_RECENTES = 8;

const RECENTES_KEY = 'concord:recentes';
const ROOM_ID = /^[a-z0-9_-]{1,40}$/;
const POLL_MS = 5000;

const MIN = 60_000;
const HORA = 60 * MIN;
const DIA = 24 * HORA;

/** Lê o histórico salvo, descartando o que estiver quebrado ou adulterado. */
export function parseRecents(raw) {
  let lista;
  try {
    lista = JSON.parse(raw ?? '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(lista)) return [];

  return lista
    .filter((item) => item && ROOM_ID.test(item.id) && Number.isFinite(item.at))
    .map(({ id, at }) => ({ id, at }))
    .slice(0, MAX_RECENTES);
}

/** A sala aberta vai para o topo do histórico, sem repetir. */
export function recordVisit(recentes, id, now = Date.now()) {
  return [{ id, at: now }, ...recentes.filter((item) => item.id !== id)].slice(0, MAX_RECENTES);
}

/** "há 2 h", "ontem", "há 3 dias". */
export function relativeTime(at, now = Date.now()) {
  const passou = Math.max(0, now - at);

  if (passou < MIN) return 'agora';
  if (passou < HORA) return `há ${Math.floor(passou / MIN)} min`;
  if (passou < DIA) return `há ${Math.floor(passou / HORA)} h`;
  if (passou < 2 * DIA) return 'ontem';
  if (passou < 7 * DIA) return `há ${Math.floor(passou / DIA)} dias`;
  if (passou < 30 * DIA) {
    const semanas = Math.floor(passou / (7 * DIA));
    return semanas === 1 ? 'há 1 semana' : `há ${semanas} semanas`;
  }
  const meses = Math.floor(passou / (30 * DIA));
  return meses === 1 ? 'há 1 mês' : `há ${meses} meses`;
}

/**
 * Monta as duas listas da barra lateral.
 *
 * - **Agora**: as salas com gente, na ordem do servidor (mais cheias
 *   primeiro), com a atual marcada. A atual entra mesmo antes de o servidor
 *   responder, porque você já está nela.
 * - **Recentes**: o histórico deste aparelho, sem as que já aparecem em Agora.
 */
export function buildSidebar({ live, recents, current, query = '', now = Date.now() }) {
  const busca = query.trim().toLowerCase();
  const casa = (id) => !busca || id.includes(busca);

  const agora = live.map((sala) => ({
    id: sala.id,
    people: sala.people,
    sharing: sala.sharing,
    thumbAt: sala.thumbAt ?? null,
    current: sala.id === current,
  }));

  if (current && !agora.some((sala) => sala.id === current)) {
    agora.push({ id: current, people: 1, sharing: 0, thumbAt: null, current: true });
  }

  const comGente = new Set(agora.map((sala) => sala.id));

  return {
    live: agora.filter((sala) => casa(sala.id)),
    recent: recents
      .filter((item) => !comGente.has(item.id) && casa(item.id))
      .map((item) => ({ id: item.id, at: item.at, quando: relativeTime(item.at, now) })),
  };
}

/* ---------------------------------------------------------------- DOM */

function plural(n, um, varios) {
  return `${n} ${n === 1 ? um : varios}`;
}

function readRecents() {
  try {
    return parseRecents(localStorage.getItem(RECENTES_KEY));
  } catch {
    return [];
  }
}

function writeRecents(lista) {
  try {
    localStorage.setItem(RECENTES_KEY, JSON.stringify(lista));
  } catch {
    /* Sem armazenamento: só não lembra. */
  }
}

/**
 * Liga a barra lateral.
 *
 * @param {object} dom — `liveList`, `liveEmpty`, `recentList`, `recentEmpty`,
 *   `searchForm`, `searchInput`
 * @param {string} current — a sala aberta
 * @param {(id: string) => void} go — trocar de sala
 */
export function createRoomsSidebar({ dom, current, go, slugify }) {
  let live = [];
  let recents = recordVisit(readRecents(), current);
  writeRecents(recents);

  function item({ id, current: atual, meta, thumb, sharing, quando }) {
    const li = document.createElement('li');

    const botao = document.createElement('button');
    botao.type = 'button';
    botao.className = 'roomitem';
    botao.dataset.current = String(Boolean(atual));
    if (atual) botao.setAttribute('aria-current', 'page');
    botao.addEventListener('click', () => {
      if (!atual) go(id);
    });

    const prev = document.createElement('span');
    prev.className = 'roomitem__thumb';
    prev.dataset.live = String(sharing > 0);
    if (thumb) {
      const img = document.createElement('img');
      img.alt = '';
      img.src = thumb;
      prev.append(img);
    }

    const texto = document.createElement('span');
    texto.className = 'roomitem__text';

    const nome = document.createElement('span');
    nome.className = 'roomitem__name';
    nome.textContent = id;

    const sub = document.createElement('span');
    sub.className = 'roomitem__meta';
    sub.textContent = meta;

    texto.append(nome, sub);

    if (quando === undefined) botao.append(prev);
    botao.append(texto);

    if (quando !== undefined) {
      const tempo = document.createElement('span');
      tempo.className = 'roomitem__when';
      tempo.textContent = quando;
      botao.append(tempo);
    }

    li.append(botao);
    return li;
  }

  function render() {
    const barra = buildSidebar({ live, recents, current, query: dom.searchInput.value });

    dom.liveList.replaceChildren(
      ...barra.live.map((sala) => {
        const partes = [plural(sala.people, 'pessoa', 'pessoas')];
        if (sala.sharing > 0) partes.push(sala.sharing === 1 ? 'ao vivo' : `${sala.sharing} ao vivo`);
        if (sala.current) partes.push('você está aqui');

        return item({
          id: sala.id,
          current: sala.current,
          sharing: sala.sharing,
          meta: partes.join(' · '),
          // O carimbo de tempo vai na URL: a prévia muda, a URL também, e o
          // navegador não reaproveita a imagem velha.
          thumb: sala.thumbAt ? `/api/rooms/${encodeURIComponent(sala.id)}/thumb?t=${sala.thumbAt}` : null,
        });
      })
    );
    dom.liveEmpty.hidden = barra.live.length > 0;

    dom.recentList.replaceChildren(
      ...barra.recent.map((sala) => item({ id: sala.id, meta: 'sem ninguém agora', quando: sala.quando }))
    );
    dom.recentEmpty.hidden = barra.recent.length > 0;
  }

  async function refresh() {
    try {
      const response = await fetch('/api/rooms');
      if (!response.ok) return;
      ({ rooms: live } = await response.json());
      render();
    } catch {
      /* Sem lista: a busca continua funcionando. */
    }
  }

  dom.searchInput.addEventListener('input', render);

  dom.searchForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const destino = slugify(dom.searchInput.value);
    if (!destino) return;
    if (destino === current) {
      dom.searchInput.value = '';
      render();
      return;
    }
    go(destino);
  });

  // Ctrl+K (ou Cmd+K) de qualquer lugar da sala; Esc limpa e sai da busca.
  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      dom.searchInput.focus();
      dom.searchInput.select();
    }
  });
  dom.searchInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    dom.searchInput.value = '';
    render();
    dom.searchInput.blur();
  });

  render();
  refresh();
  const timer = window.setInterval(() => {
    // Aba escondida não precisa de lista atualizada; volta a pedir ao aparecer.
    if (document.visibilityState === 'visible') refresh();
  }, POLL_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refresh();
  });

  return { refresh, stop: () => window.clearInterval(timer) };
}
