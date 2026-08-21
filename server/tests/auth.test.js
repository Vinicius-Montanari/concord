import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COOKIE_NAME,
  clearedCookie,
  createRateLimiter,
  parseCookies,
  sessionCookie,
  signSession,
  verifyPassword,
  verifySession,
} from '../auth.js';

const SECRET = 'segredo-de-teste-nao-usar-em-producao';

test('verifyPassword aceita a senha certa e recusa variações', () => {
  assert.equal(verifyPassword('abacaxi', 'abacaxi'), true);
  assert.equal(verifyPassword('abacaxI', 'abacaxi'), false);
  assert.equal(verifyPassword('abacax', 'abacaxi'), false);
  assert.equal(verifyPassword('', 'abacaxi'), false);
  assert.equal(verifyPassword('abacaxi ', 'abacaxi'), false);
});

test('verifyPassword não quebra com entrada que não é string', () => {
  assert.equal(verifyPassword(undefined, 'abacaxi'), false);
  assert.equal(verifyPassword(null, 'abacaxi'), false);
  assert.equal(verifyPassword(42, 'abacaxi'), false);
});

test('sessão assinada volta a ser lida', () => {
  const now = 1_700_000_000_000;
  const token = signSession(SECRET, { ttlDays: 7, now });
  const payload = verifySession(token, SECRET, now + 1000);

  assert.ok(payload);
  assert.equal(payload.iat, now);
  assert.equal(payload.exp, now + 7 * 24 * 60 * 60 * 1000);
  assert.equal(typeof payload.sid, 'string');
});

test('sessão expirada é recusada', () => {
  const now = 1_700_000_000_000;
  const token = signSession(SECRET, { ttlDays: 1, now });

  assert.ok(verifySession(token, SECRET, now + 23 * 60 * 60 * 1000));
  assert.equal(verifySession(token, SECRET, now + 25 * 60 * 60 * 1000), null);
});

test('sessão assinada com outro segredo é recusada', () => {
  const token = signSession(SECRET, {});
  assert.equal(verifySession(token, 'outro-segredo'), null);
});

test('payload adulterado invalida a assinatura', () => {
  const now = 1_700_000_000_000;
  const token = signSession(SECRET, { ttlDays: 1, now });
  const [, signature] = token.split('.');

  const forged = Buffer.from(
    JSON.stringify({ sid: 'x', iat: now, exp: now + 10 ** 12 })
  ).toString('base64url');

  assert.equal(verifySession(`${forged}.${signature}`, SECRET, now), null);
});

test('tokens malformados nunca lançam', () => {
  for (const bad of ['', 'sem-ponto', 'a.b.c', '.', 'a.', '.b', 'x'.repeat(600), null, 42, {}]) {
    assert.equal(verifySession(bad, SECRET), null);
  }
});

test('parseCookies lê o cabeçalho e ignora lixo', () => {
  const jar = parseCookies(`${COOKIE_NAME}=abc123; outro=valor; quebrado; =semNome`);

  assert.equal(jar[COOKIE_NAME], 'abc123');
  assert.equal(jar.outro, 'valor');
  assert.equal(jar.quebrado, undefined);
  assert.deepEqual(parseCookies(undefined), {});
});

test('parseCookies mantém a primeira ocorrência de um nome repetido', () => {
  const jar = parseCookies(`${COOKIE_NAME}=primeiro; ${COOKIE_NAME}=segundo`);
  assert.equal(jar[COOKIE_NAME], 'primeiro');
});

test('cookie recebe Secure só em produção', () => {
  assert.match(sessionCookie('t', { secure: true, ttlDays: 7 }), /; Secure$/);
  assert.doesNotMatch(sessionCookie('t', { secure: false, ttlDays: 7 }), /Secure/);

  const cookie = sessionCookie('t', { secure: true, ttlDays: 7 });
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Max-Age=604800/);
});

test('cookie de logout expira na hora', () => {
  assert.match(clearedCookie({ secure: true }), /Max-Age=0/);
});

test('rate limit libera até o teto e barra depois', () => {
  const limiter = createRateLimiter({ max: 3, windowMs: 1000 });
  const now = 1000;

  assert.equal(limiter.hit('1.2.3.4', now).allowed, true);
  assert.equal(limiter.hit('1.2.3.4', now).allowed, true);

  const last = limiter.hit('1.2.3.4', now);
  assert.equal(last.allowed, true);
  assert.equal(last.remaining, 0);

  const blocked = limiter.hit('1.2.3.4', now);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterMs > 0);
});

test('rate limit isola cada IP', () => {
  const limiter = createRateLimiter({ max: 1, windowMs: 1000 });

  assert.equal(limiter.hit('1.1.1.1', 0).allowed, true);
  assert.equal(limiter.hit('1.1.1.1', 0).allowed, false);
  assert.equal(limiter.hit('2.2.2.2', 0).allowed, true);
});

test('a janela do rate limit reabre depois do prazo', () => {
  const limiter = createRateLimiter({ max: 1, windowMs: 1000 });

  assert.equal(limiter.hit('1.1.1.1', 0).allowed, true);
  assert.equal(limiter.hit('1.1.1.1', 500).allowed, false);
  assert.equal(limiter.hit('1.1.1.1', 1001).allowed, true);
});

test('login bem-sucedido zera o contador', () => {
  const limiter = createRateLimiter({ max: 2, windowMs: 1000 });

  limiter.hit('1.1.1.1', 0);
  limiter.reset('1.1.1.1');

  assert.equal(limiter.hit('1.1.1.1', 0).remaining, 1);
});
