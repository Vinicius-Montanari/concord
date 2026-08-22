/**
 * Ponte com o app desktop, quando ele existe.
 *
 * O mesmo código roda no site e dentro do Concord Desktop. A diferença é só
 * esta: no app há `window.concordNative`, e com ela dá para listar os programas
 * abertos e escolher um sem passar pelo seletor do navegador.
 *
 * Tudo aqui degrada para "não disponível" em silêncio — o site precisa
 * continuar funcionando sem nada disso.
 */

const bridge = typeof window !== 'undefined' ? window.concordNative ?? null : null;

export function isDesktop() {
  return Boolean(bridge);
}

export function desktopVersion() {
  return bridge?.version ?? null;
}

/** Janelas e telas abertas, prontas para virar cartões no seletor. */
export async function listApps() {
  if (!bridge) return [];

  try {
    const sources = await bridge.listSources({ thumbnailWidth: 320 });
    // Telas primeiro: quem quer transmitir o monitor inteiro costuma querer
    // isso de cara, e a lista de janelas pode ser longa.
    return sources.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'screen' ? -1 : 1));
  } catch (error) {
    console.error('[concord] não foi possível listar os apps', error);
    return [];
  }
}

/**
 * Fixa a fonte da próxima captura.
 *
 * Depois disto, `getDisplayMedia` devolve exatamente esta janela sem abrir
 * seletor nenhum — é o que torna a escolha única.
 */
export async function selectApp(sourceId) {
  if (!bridge) return false;

  try {
    return await bridge.selectSource(sourceId);
  } catch (error) {
    console.error('[concord] não foi possível fixar a fonte', error);
    return false;
  }
}
