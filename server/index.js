/**
 * Express, arquivos estáticos e rotas.
 *
 * Não implementa regra de auth nem de sala — delega para `auth.js` e
 * `signaling.js`. O que mora aqui é o transporte.
 */

import { createServer } from 'node:http';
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
import { attachSignaling } from './signaling.js';
import { createSfu } from './sfu.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(here, '..', 'public');
const VIEWS_DIR = path.join(here, 'views');

export function createApp(config) {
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

  app.get('/api/session', (req, res) => {
    res.json({ authenticated: Boolean(currentSession(req)) });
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

    const token = signSession(config.sessionSecret, { ttlDays: config.sessionTtlDays });
    res.set(
      'Set-Cookie',
      sessionCookie(token, { secure: config.isProduction, ttlDays: config.sessionTtlDays })
    );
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
  const app = createApp(config);
  const httpServer = createServer(app);

  // O SFU sobe antes do HTTP: sem ele a sala abre e ninguém vê nada, e é
  // melhor falhar no boot do que servir uma sala quebrada.
  const sfu = await createSfu(config);
  attachSignaling(httpServer, config, sfu);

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
