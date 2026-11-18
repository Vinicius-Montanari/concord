/**
 * Senha, sessão assinada e limite de tentativas.
 *
 * Não conhece salas nem WebRTC. Todas as funções recebem `now` opcional para
 * que os testes controlem o tempo sem esperar relógio real.
 */

import { createHmac, createHash, timingSafeEqual, randomBytes } from 'node:crypto';

export const COOKIE_NAME = 'concord_session';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Comparação em tempo constante.
 *
 * Os dois lados passam por SHA-256 antes: `timingSafeEqual` exige buffers do
 * mesmo tamanho, e o digest normaliza qualquer comprimento de entrada sem
 * vazar o tamanho da senha real pelo tempo de resposta.
 */
export function verifyPassword(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string') return false;

  const a = createHash('sha256').update(candidate).digest();
  const b = createHash('sha256').update(expected).digest();

  return timingSafeEqual(a, b);
}

function sign(data, secret) {
  return createHmac('sha256', secret).update(data).digest('base64url');
}

/**
 * Emite o token de sessão: `<payload base64url>.<hmac base64url>`.
 *
 * O payload é legível por quem tem o cookie — de propósito, não há nada
 * sigiloso nele. A assinatura é o que impede forjar validade ou id.
 */
export function signSession(
  secret,
  { ttlDays = 7, now = Date.now(), sid = null, remember = false } = {}
) {
  const payload = {
    sid: sid ?? randomBytes(9).toString('base64url'),
    iat: now,
    exp: now + ttlDays * DAY_MS,
  };
  // "Manter conectado": o cookie sobrevive a fechar o navegador e se renova.
  if (remember) payload.rem = true;

  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${encoded}.${sign(encoded, secret)}`;
}

/**
 * Devolve o payload quando o token é autêntico e ainda vale; `null` em
 * qualquer outro caso. Nunca lança — entrada hostil é esperada aqui.
 */
export function verifySession(token, secret, now = Date.now()) {
  if (typeof token !== 'string' || token.length === 0 || token.length > 512) return null;

  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [encoded, providedSignature] = parts;
  const expectedSignature = sign(encoded, secret);

  const provided = Buffer.from(providedSignature, 'base64url');
  const expected = Buffer.from(expectedSignature, 'base64url');

  // Tamanhos diferentes já reprovam, e comparar antes evita o throw do
  // timingSafeEqual. Não vaza nada útil: o tamanho da assinatura é fixo.
  if (provided.length !== expected.length) return null;
  if (!timingSafeEqual(provided, expected)) return null;

  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (!payload || typeof payload.exp !== 'number' || payload.exp <= now) return null;

  return payload;
}

/** Lê o cabeçalho `Cookie` cru. Usado tanto no Express quanto no upgrade do WebSocket. */
export function parseCookies(header) {
  const jar = {};
  if (typeof header !== 'string') return jar;

  for (const piece of header.split(';')) {
    const index = piece.indexOf('=');
    if (index < 1) continue;

    const name = piece.slice(0, index).trim();
    const value = piece.slice(index + 1).trim();
    if (!name || name in jar) continue;

    try {
      jar[name] = decodeURIComponent(value);
    } catch {
      jar[name] = value;
    }
  }

  return jar;
}

/**
 * `persistent: false` sai sem Max-Age: o navegador apaga o cookie ao fechar.
 * É o login de computador emprestado, sem "manter conectado".
 */
export function sessionCookie(token, { secure, ttlDays = 7, persistent = true }) {
  const attributes = [`${COOKIE_NAME}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (persistent) attributes.push(`Max-Age=${Math.floor((ttlDays * DAY_MS) / 1000)}`);

  if (secure) attributes.push('Secure');

  return attributes.join('; ');
}

export function clearedCookie({ secure }) {
  const attributes = [`${COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) attributes.push('Secure');
  return attributes.join('; ');
}

/**
 * Limite de tentativas por chave (o IP) numa janela deslizante simples.
 *
 * A senha é única e compartilhada, exposta na internet: sem freio, força bruta
 * é questão de tempo. Estado em memória basta — reiniciar o container zerar os
 * contadores é aceitável, e um atacante não controla o restart.
 */
export function createRateLimiter({ max = 10, windowMs = 15 * 60 * 1000 } = {}) {
  const hits = new Map();

  function prune(now) {
    for (const [key, entry] of hits) {
      if (now >= entry.resetAt) hits.delete(key);
    }
  }

  return {
    /** Conta uma tentativa. Retorna se ela é permitida e quanto falta para liberar. */
    hit(key, now = Date.now()) {
      // A poda periódica impede que IPs de passagem acumulem para sempre.
      if (hits.size > 1000) prune(now);

      let entry = hits.get(key);
      if (!entry || now >= entry.resetAt) {
        entry = { count: 0, resetAt: now + windowMs };
        hits.set(key, entry);
      }

      entry.count += 1;

      const allowed = entry.count <= max;
      return {
        allowed,
        remaining: Math.max(0, max - entry.count),
        retryAfterMs: allowed ? 0 : entry.resetAt - now,
      };
    },

    /** Zera o contador depois de um login bem-sucedido. */
    reset(key) {
      hits.delete(key);
    },

    get size() {
      return hits.size;
    },
  };
}
