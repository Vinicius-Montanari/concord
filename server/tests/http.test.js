/**
 * Rotas HTTP novas: login lembrado, lista de salas e atualizações do app.
 *
 * Servidor de verdade numa porta efêmera, `fetch` de verdade. O que se testa é
 * o contrato que o navegador e o app desktop enxergam — cabeçalhos, códigos e
 * corpo —, não os detalhes de dentro.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createApp } from '../index.js';
import { loadConfig } from '../config.js';
import { COOKIE_NAME, signSession, verifySession } from '../auth.js';

const SECRET = 'segredo-http';
const DAY_MS = 24 * 60 * 60 * 1000;

async function startApp(env = {}, { rooms = () => [], thumb = () => null } = {}) {
  const releasesDir = mkdtempSync(path.join(tmpdir(), 'concord-releases-'));
  const config = loadConfig({
    ACCESS_PASSWORD: 'abacaxi',
    SESSION_SECRET: SECRET,
    NODE_ENV: 'development',
    DESKTOP_RELEASES_DIR: releasesDir,
    ...env,
  });

  const server = createServer(createApp(config, { rooms, thumb }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  return {
    base,
    releasesDir,
    async stop() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      rmSync(releasesDir, { recursive: true, force: true });
    },
  };
}

function cookieFrom(response) {
  const header = response.headers.get('set-cookie') ?? '';
  return {
    header,
    token: /concord_session=([^;]*)/.exec(header)?.[1] ?? null,
    maxAge: Number(/Max-Age=(\d+)/.exec(header)?.[1] ?? NaN),
  };
}

function login(base, body) {
  return fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/* --------------------------------------------------------- login lembrado */

test('marcar "manter conectado" emite cookie de longa duração', async () => {
  const app = await startApp();
  try {
    const response = await login(app.base, { password: 'abacaxi', remember: true });
    assert.equal(response.status, 200);

    const cookie = cookieFrom(response);
    assert.equal(cookie.maxAge, 365 * 24 * 60 * 60);
    assert.equal(verifySession(cookie.token, SECRET).rem, true);
  } finally {
    await app.stop();
  }
});

test('sem "manter conectado" o cookie morre ao fechar o navegador', async () => {
  const app = await startApp();
  try {
    const response = await login(app.base, { password: 'abacaxi', remember: false });
    const cookie = cookieFrom(response);

    assert.ok(cookie.token, 'o cookie de sessão continua existindo');
    assert.ok(Number.isNaN(cookie.maxAge), 'sem Max-Age o navegador descarta ao fechar');
    assert.notEqual(verifySession(cookie.token, SECRET).rem, true);
  } finally {
    await app.stop();
  }
});

test('a duração lembrada vem de REMEMBER_TTL_DAYS', async () => {
  const app = await startApp({ REMEMBER_TTL_DAYS: '30' });
  try {
    const cookie = cookieFrom(await login(app.base, { password: 'abacaxi', remember: true }));
    assert.equal(cookie.maxAge, 30 * 24 * 60 * 60);
  } finally {
    await app.stop();
  }
});

test('quem usa com frequência nunca é deslogado: o login lembrado se renova', async () => {
  const app = await startApp();
  try {
    // Faltando 10 dias de 365: passou da metade, renova.
    const quaseVencido = signSession(SECRET, {
      ttlDays: 365,
      remember: true,
      now: Date.now() - 355 * DAY_MS,
    });
    const response = await fetch(`${app.base}/api/session`, {
      headers: { cookie: `${COOKIE_NAME}=${quaseVencido}` },
    });

    assert.deepEqual(await response.json(), { authenticated: true });
    const renovado = cookieFrom(response);
    assert.ok(renovado.token, 'deveria ter emitido cookie novo');
    assert.ok(verifySession(renovado.token, SECRET).exp > Date.now() + 360 * DAY_MS);
  } finally {
    await app.stop();
  }
});

test('login recente não é reemitido a cada pedido', async () => {
  const app = await startApp();
  try {
    const novo = signSession(SECRET, { ttlDays: 365, remember: true });
    const response = await fetch(`${app.base}/api/session`, {
      headers: { cookie: `${COOKIE_NAME}=${novo}` },
    });
    assert.equal(response.headers.get('set-cookie'), null);
  } finally {
    await app.stop();
  }
});

test('login não lembrado não se renova sozinho', async () => {
  const app = await startApp();
  try {
    const curto = signSession(SECRET, { ttlDays: 7, now: Date.now() - 6 * DAY_MS });
    const response = await fetch(`${app.base}/api/session`, {
      headers: { cookie: `${COOKIE_NAME}=${curto}` },
    });
    assert.equal(response.headers.get('set-cookie'), null);
  } finally {
    await app.stop();
  }
});

/* ------------------------------------------------------------ lista de salas */

test('a lista de salas exige login', async () => {
  const app = await startApp();
  try {
    const response = await fetch(`${app.base}/api/rooms`);
    assert.equal(response.status, 401);
  } finally {
    await app.stop();
  }
});

test('a lista de salas mostra quem está em cada uma, as mais cheias primeiro', async () => {
  const app = await startApp({}, {
    rooms: () => [
      { id: 'lol', people: 1, sharing: 0 },
      { id: 'cs', people: 3, sharing: 1 },
    ],
  });
  try {
    const response = await fetch(`${app.base}/api/rooms`, {
      headers: { cookie: `${COOKIE_NAME}=${signSession(SECRET)}` },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      rooms: [
        { id: 'cs', people: 3, sharing: 1, thumbAt: null },
        { id: 'lol', people: 1, sharing: 0, thumbAt: null },
      ],
    });
  } finally {
    await app.stop();
  }
});

/* ------------------------------------------------- atualizações do app desktop */

const TOKEN = 'token-de-publicacao-bem-comprido-123';

function upload(base, name, body, token = TOKEN) {
  return fetch(`${base}/api/desktop/releases/${name}`, {
    method: 'PUT',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body,
  });
}

test('sem nada publicado, o app ouve 404 e segue a vida', async () => {
  const app = await startApp({ DESKTOP_UPLOAD_TOKEN: TOKEN });
  try {
    const response = await fetch(`${app.base}/desktop/latest.yml`);
    assert.equal(response.status, 404);
  } finally {
    await app.stop();
  }
});

test('publicar exige o token, e sem token configurado ninguém publica', async () => {
  const semToken = await startApp();
  try {
    const response = await upload(semToken.base, 'latest.yml', 'version: 9.9.9');
    assert.equal(response.status, 404);
  } finally {
    await semToken.stop();
  }

  const app = await startApp({ DESKTOP_UPLOAD_TOKEN: TOKEN });
  try {
    assert.equal((await upload(app.base, 'latest.yml', 'x', null)).status, 401);
    assert.equal((await upload(app.base, 'latest.yml', 'x', 'errado')).status, 401);
    assert.equal(readdirSync(app.releasesDir).length, 0, 'nada pode ter sido gravado');
  } finally {
    await app.stop();
  }
});

test('o que foi publicado é servido ao app, sem login', async () => {
  const app = await startApp({ DESKTOP_UPLOAD_TOKEN: TOKEN });
  try {
    const conteudo = 'version: 1.1.0\npath: Concord-Setup-1.1.0.exe\n';
    assert.equal((await upload(app.base, 'latest.yml', conteudo)).status, 201);

    const instalador = Buffer.alloc(300_000, 7);
    assert.equal((await upload(app.base, 'Concord-Setup-1.1.0.exe', instalador)).status, 201);

    const yml = await fetch(`${app.base}/desktop/latest.yml`);
    assert.equal(yml.status, 200);
    assert.equal(await yml.text(), conteudo);
    // O app pergunta toda vez que abre; cache velho esconderia a versão nova.
    assert.match(yml.headers.get('cache-control') ?? '', /no-cache/);

    const exe = await fetch(`${app.base}/desktop/Concord-Setup-1.1.0.exe`);
    assert.equal(exe.status, 200);
    assert.equal(Buffer.from(await exe.arrayBuffer()).length, instalador.length);
  } finally {
    await app.stop();
  }
});

test('nome de arquivo fora do formato de release é recusado', async () => {
  const app = await startApp({ DESKTOP_UPLOAD_TOKEN: TOKEN });
  try {
    for (const nome of ['..%2Fsenha.yml', 'script.sh', 'index.html', '.latest.yml', 'a%5Cb.exe']) {
      const response = await upload(app.base, nome, 'x');
      assert.equal(response.status, 400, `deveria recusar ${nome}`);
    }
    assert.equal(readdirSync(app.releasesDir).length, 0);
    assert.equal(existsSync(path.join(app.releasesDir, '..', 'senha.yml')), false);
  } finally {
    await app.stop();
  }
});

test('publicação interrompida não deixa arquivo pela metade', async () => {
  const app = await startApp({ DESKTOP_UPLOAD_TOKEN: TOKEN, DESKTOP_MAX_UPLOAD_MB: '1' });
  try {
    // Acima do limite: o servidor corta, e o nome final nunca aparece.
    const response = await upload(app.base, 'Concord-Setup-2.0.0.exe', Buffer.alloc(2 * 1024 * 1024, 1));
    assert.equal(response.status, 413);
    assert.deepEqual(readdirSync(app.releasesDir), []);
  } finally {
    await app.stop();
  }
});

test('o arquivo já publicado continua lá até o novo chegar inteiro', async () => {
  const app = await startApp({ DESKTOP_UPLOAD_TOKEN: TOKEN, DESKTOP_MAX_UPLOAD_MB: '1' });
  try {
    writeFileSync(path.join(app.releasesDir, 'latest.yml'), 'version: 1.0.0\n');
    await upload(app.base, 'latest.yml', Buffer.alloc(2 * 1024 * 1024, 1));

    const yml = await fetch(`${app.base}/desktop/latest.yml`);
    assert.equal(await yml.text(), 'version: 1.0.0\n');
  } finally {
    await app.stop();
  }
});

function uploadParte(base, name, body, inicio, total, token = TOKEN) {
  return fetch(`${base}/api/desktop/releases/${name}?inicio=${inicio}&total=${total}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}` },
    body,
  });
}

test('o instalador grande chega em partes e só aparece inteiro', async () => {
  const app = await startApp({ DESKTOP_UPLOAD_TOKEN: TOKEN });
  try {
    const inteiro = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
    const partes = [inteiro.subarray(0, 400), inteiro.subarray(400, 800), inteiro.subarray(800)];

    let r = await uploadParte(app.base, 'Concord-Setup-2.0.0.exe', partes[0], 0, 1000);
    assert.equal(r.status, 202);
    assert.equal((await r.json()).recebido, 400);
    assert.equal((await fetch(`${app.base}/desktop/Concord-Setup-2.0.0.exe`)).status, 404, 'pela metade não aparece');

    r = await uploadParte(app.base, 'Concord-Setup-2.0.0.exe', partes[1], 400, 1000);
    assert.equal(r.status, 202);

    r = await uploadParte(app.base, 'Concord-Setup-2.0.0.exe', partes[2], 800, 1000);
    assert.equal(r.status, 201);

    const baixado = Buffer.from(await (await fetch(`${app.base}/desktop/Concord-Setup-2.0.0.exe`)).arrayBuffer());
    assert.deepEqual(baixado, inteiro);
    assert.deepEqual(readdirSync(app.releasesDir), ['Concord-Setup-2.0.0.exe'], 'nada de sobra');
  } finally {
    await app.stop();
  }
});

test('parte fora de ordem é recusada e diz de onde continuar', async () => {
  const app = await startApp({ DESKTOP_UPLOAD_TOKEN: TOKEN });
  try {
    await uploadParte(app.base, 'Concord-Setup-2.0.0.exe', Buffer.alloc(300, 1), 0, 900);
    const r = await uploadParte(app.base, 'Concord-Setup-2.0.0.exe', Buffer.alloc(300, 2), 600, 900);
    assert.equal(r.status, 409);
    assert.equal((await r.json()).recebido, 300);
  } finally {
    await app.stop();
  }
});

test('em partes, o total ainda respeita o limite e o token', async () => {
  const app = await startApp({ DESKTOP_UPLOAD_TOKEN: TOKEN, DESKTOP_MAX_UPLOAD_MB: '1' });
  try {
    const grande = await uploadParte(app.base, 'Concord-Setup-2.0.0.exe', Buffer.alloc(10, 1), 0, 2 * 1024 * 1024);
    assert.equal(grande.status, 413);
    const semToken = await uploadParte(app.base, 'Concord-Setup-2.0.0.exe', Buffer.alloc(10, 1), 0, 10, 'errado-errado-errado-errado');
    assert.equal(semToken.status, 401);
    assert.deepEqual(readdirSync(app.releasesDir), []);
  } finally {
    await app.stop();
  }
});

/* ------------------------------------------------------- prévia das salas */

test('a prévia de uma sala exige login e chega como JPEG sem cache', async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
  const app = await startApp({}, {
    thumb: (id) => (id === 'cs' ? { data: jpeg, at: 1 } : null),
  });
  try {
    assert.equal((await fetch(`${app.base}/api/rooms/cs/thumb`)).status, 401);

    const cookie = { cookie: `${COOKIE_NAME}=${signSession(SECRET)}` };
    assert.equal((await fetch(`${app.base}/api/rooms/lol/thumb`, { headers: cookie })).status, 404);

    const response = await fetch(`${app.base}/api/rooms/cs/thumb`, { headers: cookie });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/jpeg');
    assert.match(response.headers.get('cache-control') ?? '', /no-store/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), jpeg);
  } finally {
    await app.stop();
  }
});
