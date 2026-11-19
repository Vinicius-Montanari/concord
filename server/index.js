/**
 * Express, arquivos estáticos e rotas.
 *
 * Não implementa regra de auth nem de sala — delega para `auth.js` e
 * `signaling.js`. O que mora aqui é o transporte.
 */

import { createServer } from 'node:http';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import express from 'express';

import { loadConfig, loadDotEnv, ConfigError } from './config.js';
import {
  COOKIE_NAME,
  clearedCookie,
  createRateLimiter,
  parseCookies,
  sessionCookie,
  signSession,
  verifyPassword,
  verifySession,
} from './auth.js';
import { attachSignaling, sanitizeRoomId } from './signaling.js';
import { createSfu } from './sfu.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(here, '..', 'public');
const VIEWS_DIR = path.join(here, 'views');

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Nomes que um release do app pode ter: o latest.yml que o app consulta, o
 * instalador e o mapa de blocos da atualização diferencial. Nada de barra,
 * nada começando por ponto — o nome vira caminho no disco.
 */
const RELEASE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}.(yml|exe|blockmap)$/;

/**
 * @param {object} config
 * @param {{
 *   rooms?: () => Array<{id: string, people: number, sharing: number, thumbAt: number|null}>,
 *   thumb?: (roomId: string) => {data: Buffer, at: number} | null,
 * }} deps
 *   `rooms` e `thumb` leem as salas vivas da sinalização, que nasce depois do app.
 */
export function createApp(config, { rooms = () => [], thumb = () => null } = {}) {
  const app = express();

  // Atrás do Traefik do Easypanel, sem isto `req.ip` seria sempre o IP do
  // proxy — e um único abusador bloquearia o login de todo mundo.
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  const loginLimiter = createRateLimiter({ max: 10, windowMs: 15 * 60 * 1000 });

  app.use(express.json({ limit: '4kb' }));

  function currentSession(req) {
    const cookies = parseCookies(req.headers.cookie);
    return verifySession(cookies[COOKIE_NAME], config.sessionSecret);
  }

  /**
   * Página sem sessão vai para o início; endpoint sem sessão recebe 401.
   *
   * São dois middlewares em vez de um esperto porque o cabeçalho `Accept` não
   * decide isso: quase todo cliente manda o coringa, e um `fetch` que segue um
   * 302 até o HTML do login quebra de um jeito difícil de diagnosticar.
   */
  function requireAuthPage(req, res, next) {
    const session = currentSession(req);
    if (!session) return res.redirect('/');
    req.session = session;
    next();
  }

  function requireAuthApi(req, res, next) {
    const session = currentSession(req);
    if (!session) return res.status(401).json({ error: 'Não autenticado.' });
    req.session = session;
    next();
  }

  // Healthcheck fica antes de tudo e sem auth: é o Docker quem chama.
  //
  // A versão vai junto para resolver a pergunta "o deploy pegou?" com um fato
  // em vez de suposição — comparar com o commit local responde na hora.
  app.get('/healthz', (req, res) => {
    res.json({
      ok: true,
      uptime: Math.round(process.uptime()),
      version: (process.env.GIT_SHA ?? 'desconhecido').slice(0, 7),
    });
  });

  /** Emite o cookie de sessão, lembrado ou só até fechar o navegador. */
  function issueSession(res, { remember }) {
    const lembrar = remember === true;
    // Cliente antigo não manda o campo e mantém o comportamento de antes.
    const persistent = remember !== false;
    const ttlDays = lembrar ? config.rememberTtlDays : config.sessionTtlDays;

    const token = signSession(config.sessionSecret, { ttlDays, remember: lembrar });
    res.set('Set-Cookie', sessionCookie(token, { secure: config.isProduction, ttlDays, persistent }));
  }

  app.get('/api/session', (req, res) => {
    const session = currentSession(req);

    // O login lembrado se renova quando passa da metade: quem usa o Concord
    // com frequência nunca vê a tela de senha de novo.
    if (session?.rem && session.exp - Date.now() < (config.rememberTtlDays * DAY_MS) / 2) {
      issueSession(res, { remember: true });
    }

    res.json({ authenticated: Boolean(session) });
  });

  app.post('/api/login', (req, res) => {
    const attempt = loginLimiter.hit(req.ip);
    if (!attempt.allowed) {
      const seconds = Math.ceil(attempt.retryAfterMs / 1000);
      res.set('Retry-After', String(seconds));
      return res.status(429).json({
        error: `Tentativas demais. Tente de novo em ${Math.ceil(seconds / 60)} min.`,
      });
    }

    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!verifyPassword(password, config.accessPassword)) {
      return res.status(401).json({
        error: 'Senha incorreta.',
        remaining: attempt.remaining,
      });
    }

    loginLimiter.reset(req.ip);

    const remember = typeof req.body?.remember === 'boolean' ? req.body.remember : undefined;
    issueSession(res, { remember });
    res.json({ ok: true });
  });

  app.post('/api/logout', (req, res) => {
    res.set('Set-Cookie', clearedCookie({ secure: config.isProduction }));
    res.json({ ok: true });
  });

  // Montada no servidor para que credenciais de TURN nunca apareçam no
  // JavaScript entregue ao navegador.
  app.get('/api/ice', requireAuthApi, (req, res) => {
    res.json({ iceServers: config.iceServers, maxPeers: config.maxPeersPerRoom });
  });

  /** Salas com gente agora, para a busca de salas. As mais cheias primeiro. */
  app.get('/api/rooms', requireAuthApi, (req, res) => {
    const lista = rooms()
      .map(({ id, people, sharing, thumbAt }) => ({ id, people, sharing, thumbAt: thumbAt ?? null }))
      .sort((a, b) => b.people - a.people || a.id.localeCompare(b.id));
    res.json({ rooms: lista });
  });

  /** A prévia da tela de uma sala, para o cartão na lista de salas. */
  app.get('/api/rooms/:id/thumb', requireAuthApi, (req, res) => {
    const atual = thumb(sanitizeRoomId(req.params.id) ?? '');
    if (!atual) return res.status(404).json({ error: 'Sem prévia.' });

    // Muda a cada poucos segundos: cache nenhum, nem no navegador nem no proxy.
    res.set('Cache-Control', 'no-store');
    res.type('image/jpeg').send(atual.data);
  });

  /**
   * Publica um arquivo de release do app desktop.
   *
   * Sem token configurado a rota nem existe. Com ele, o arquivo é gravado num
   * nome temporário e só ganha o nome final quando chega inteiro: o app de
   * ninguém baixa um instalador pela metade, e um envio que falhou deixa a
   * versão anterior intacta.
   */
  app.put('/api/desktop/releases/:name', (req, res) => {
    if (!config.desktopUploadToken) return res.status(404).json({ error: 'Não encontrado.' });

    const provided = /^Bearer (.+)$/.exec(req.get('authorization') ?? '')?.[1] ?? '';
    if (!verifyPassword(provided, config.desktopUploadToken)) {
      return res.status(401).json({ error: 'Token inválido.' });
    }

    const name = req.params.name;
    if (!RELEASE_NAME.test(name)) {
      return res.status(400).json({ error: 'Nome de arquivo fora do formato de release.' });
    }

    const limit = config.desktopMaxUploadMb * 1024 * 1024;
    const tooBig = () => {
      // Drena o resto sem gravar: responder no meio do envio faria o cliente
      // ver a conexão cair em vez do motivo.
      req.resume();
      req.on('end', () => res.status(413).json({ error: 'Arquivo grande demais.' }));
    };

    // Em partes (?inicio=&total=): o proxy na frente do servidor corta
    // requisições de mais de um minuto, e o instalador não cabe numa só.
    if (req.query.inicio !== undefined) return receberParte(req, res, name, limit);

    if (Number(req.get('content-length') ?? 0) > limit) return tooBig();

    mkdirSync(config.desktopReleasesDir, { recursive: true });
    const finalPath = path.join(config.desktopReleasesDir, name);
    const tempPath = path.join(config.desktopReleasesDir, `.${name}.${randomBytes(4).toString('hex')}.part`);
    const out = createWriteStream(tempPath);

    let received = 0;
    let failed = false;
    const abandon = () => {
      failed = true;
      out.destroy();
      rmSync(tempPath, { force: true });
    };

    req.on('data', (chunk) => {
      if (failed) return;
      received += chunk.length;
      if (received > limit) {
        abandon();
        req.unpipe(out);
        tooBig();
      }
    });
    req.on('aborted', abandon);
    out.on('error', () => {
      if (failed) return;
      abandon();
      res.status(500).json({ error: 'Não foi possível gravar o arquivo.' });
    });
    out.on('finish', () => {
      if (failed) return;
      renameSync(tempPath, finalPath);
      res.status(201).json({ ok: true, name, bytes: received });
    });

    req.pipe(out);
  });

  /**
   * Uma parte de um envio em partes. As partes vão para um arquivo oculto
   * (`.<nome>.envio`, que o /desktop não serve) na ordem, e ele só ganha o
   * nome final quando o total chega: o app nunca vê um instalador pela metade.
   *
   * Parte que não começa onde o arquivo parou é recusada com 409 e o tanto já
   * recebido, para quem envia continuar dali (inclusive depois de uma parte
   * cortada no meio).
   */
  function receberParte(req, res, name, limit) {
    const recusar = (status, corpo) => {
      req.resume();
      req.on('end', () => res.status(status).json(corpo));
    };

    const inicio = Number(req.query.inicio);
    const total = Number(req.query.total);
    if (!Number.isSafeInteger(inicio) || !Number.isSafeInteger(total) || inicio < 0 || total <= 0 || inicio >= total) {
      return recusar(400, { error: 'Parte inválida.' });
    }
    if (total > limit) return recusar(413, { error: 'Arquivo grande demais.' });

    mkdirSync(config.desktopReleasesDir, { recursive: true });
    const parcial = path.join(config.desktopReleasesDir, `.${name}.envio`);
    const jaTem = inicio === 0 ? 0 : existsSync(parcial) ? statSync(parcial).size : 0;
    if (jaTem !== inicio) return recusar(409, { error: 'Parte fora de ordem.', recebido: jaTem });

    const out = createWriteStream(parcial, { flags: inicio === 0 ? 'w' : 'a' });
    let chegou = 0;
    let falhou = false;

    req.on('data', (chunk) => {
      if (falhou) return;
      chegou += chunk.length;
      if (inicio + chegou > total) {
        falhou = true;
        req.unpipe(out);
        out.destroy();
        rmSync(parcial, { force: true });
        recusar(400, { error: 'Parte passa do total.' });
      }
    });
    // Cortada no meio: o que chegou fica, e o próximo pedido continua dali.
    req.on('aborted', () => {
      falhou = true;
      out.end();
    });
    out.on('error', () => {
      if (falhou) return;
      falhou = true;
      res.status(500).json({ error: 'Não foi possível gravar o arquivo.' });
    });
    out.on('finish', () => {
      if (falhou) return;
      const agora = inicio + chegou;
      if (agora === total) {
        renameSync(parcial, path.join(config.desktopReleasesDir, name));
        res.status(201).json({ ok: true, name, bytes: total });
      } else {
        res.status(202).json({ ok: true, recebido: agora });
      }
    });

    req.pipe(out);
  }

  /**
   * O app desktop pergunta aqui se há versão nova (o `latest.yml` do
   * electron-updater) e baixa o instalador. Sem login: o app procura
   * atualização antes de alguém digitar senha.
   */
  app.use(
    '/desktop',
    express.static(config.desktopReleasesDir, {
      index: false,
      dotfiles: 'ignore',
      fallthrough: true,
      setHeaders(res, filePath) {
        // Consultado toda vez que o app abre; cache velho esconderia a versão nova.
        if (filePath.endsWith('.yml')) res.set('Cache-Control', 'no-cache');
      },
    })
  );
  app.use('/desktop', (req, res) => res.status(404).json({ error: 'Nenhuma versão publicada.' }));

  app.use(
    express.static(PUBLIC_DIR, {
      index: 'index.html',
      extensions: false,
      setHeaders(res, filePath) {
        if (filePath.endsWith('.html')) res.set('Cache-Control', 'no-cache');
      },
    })
  );

  // A sala vive fora de `public/` justamente para não ser servida sem passar
  // por aqui.
  app.get('/s/:room', requireAuthPage, (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(VIEWS_DIR, 'room.html'));
  });

  app.use((req, res) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Não encontrado.' });
    res.redirect('/');
  });

  return app;
}

export async function startServer(config) {
  // A sinalização nasce depois do app; a lista de salas a lê quando existir.
  let registry = null;
  const app = createApp(config, {
    rooms: () => registry?.listRooms() ?? [],
    thumb: (roomId) => registry?.thumbOf(roomId) ?? null,
  });
  const httpServer = createServer(app);

  // O SFU sobe antes do HTTP: sem ele a sala abre e ninguém vê nada, e é
  // melhor falhar no boot do que servir uma sala quebrada.
  const sfu = await createSfu(config);
  ({ registry } = attachSignaling(httpServer, config, sfu));

  httpServer.listen(config.port, () => {
    console.log(
      `Concord ouvindo na porta ${config.port}; mídia na porta ${config.mediaPort}/udp ` +
        `anunciada como ${config.announcedIp}.`
    );
  });

  const shutdown = async (signal) => {
    console.log(`Recebido ${signal}, encerrando.`);
    await sfu.close().catch(() => {});
    httpServer.close(() => process.exit(0));
    // Se sobrar conexão pendurada, não vale segurar o deploy indefinidamente.
    setTimeout(() => process.exit(0), 10_000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  return httpServer;
}

const isEntrypoint = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isEntrypoint) {
  // Conveniência de desenvolvimento; em produção o ambiente já vem pronto.
  loadDotEnv(path.join(here, '..', '.env'));

  // `startServer` virou assíncrona ao subir o worker de mídia, então o try/catch
  // de antes deixaria de ver a falha mais provável do boot.
  const morrer = (error) => {
    if (error instanceof ConfigError) {
      console.error(`\nConcord não subiu: ${error.message}\n`);
    } else {
      console.error('\nConcord não subiu:', error);
    }
    process.exit(1);
  };

  try {
    startServer(loadConfig()).catch(morrer);
  } catch (error) {
    morrer(error);
  }
}
