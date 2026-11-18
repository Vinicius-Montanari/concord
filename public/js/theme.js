/**
 * O tema da interface: Cyberpunk (o atual) ou Padrão (o visual original do
 * Concord). A escolha fica neste aparelho.
 *
 * Quem pinta é o CSS: \`:root[data-theme='padrao']\` troca as variáveis de cor,
 * fonte e canto. Um script mínimo no <head> de cada página aplica o tema salvo
 * antes de desenhar, para não piscar o tema errado ao abrir.
 */

export const THEMES = { cyberpunk: 'Cyberpunk', padrao: 'Padrão' };

const KEY = 'concord:tema';
const TROCA_MS = 320;

export function normalizeTheme(valor) {
  return typeof valor === 'string' && Object.hasOwn(THEMES, valor) ? valor : 'cyberpunk';
}

export function savedTheme() {
  try {
    return normalizeTheme(localStorage.getItem(KEY));
  } catch {
    return 'cyberpunk';
  }
}

/** Aplica o tema; com \`suave\`, as cores deslizam em vez de trocar de uma vez. */
export function applyTheme(nome, { suave = false } = {}) {
  const raiz = document.documentElement;
  const tema = normalizeTheme(nome);

  if (suave) {
    raiz.classList.add('trocando-tema');
    window.setTimeout(() => raiz.classList.remove('trocando-tema'), TROCA_MS);
  }
  raiz.dataset.theme = tema;

  try {
    localStorage.setItem(KEY, tema);
  } catch {
    /* Sem armazenamento: vale só até fechar. */
  }
  return tema;
}

/** O seletor: um botão por tema, o atual marcado. */
export function createThemeSwitch(container) {
  const botoes = Object.entries(THEMES).map(([id, nome]) => {
    const botao = document.createElement('button');
    botao.type = 'button';
    botao.className = 'theme__option';
    botao.dataset.tema = id;
    botao.textContent = nome;
    botao.addEventListener('click', () => marcar(applyTheme(id, { suave: true })));
    return botao;
  });

  function marcar(atual) {
    for (const botao of botoes) botao.setAttribute('aria-pressed', String(botao.dataset.tema === atual));
  }

  container.replaceChildren(...botoes);
  marcar(savedTheme());
}
