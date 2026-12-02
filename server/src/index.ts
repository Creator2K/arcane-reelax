import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';

const gzipAsync = promisify(zlib.gzip);

function appendVaryAcceptEncoding(reply: any) {
  const existing = reply.getHeader('vary');
  if (!existing) {
    reply.header('Vary', 'Accept-Encoding');
    return;
  }
  const str = Array.isArray(existing) ? existing.join(', ') : String(existing);
  if (!/\baccept-encoding\b/i.test(str)) {
    reply.header('Vary', `${str}, Accept-Encoding`);
  }
}
import { handleError } from './util/errors.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerContentRoutes } from './routes/content.js';
import { registerPlayerRoutes } from './routes/player.js';
import { registerFishingRoutes } from './routes/fishing.js';
import { registerInventoryRoutes } from './routes/inventory.js';
import { registerProgressionRoutes } from './routes/progression.js';
import { registerShopRoutes } from './routes/shop.js';
import { registerMarketRoutes } from './routes/market.js';
import { registerSocialRoutes } from './routes/social.js';
import { registerCompetitionRoutes } from './routes/competition.js';
import { registerLeaderboardsRoutes } from './routes/leaderboards.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerLighthouseRoutes } from './routes/lighthouse.js';
import { registerWorldBossRoutes } from './routes/worldBoss.js';
import { startScheduledJobs } from './services/jobs.js';
import { db } from './db/client.js';
import * as schema from './db/schema.js';
import { eq, sql } from 'drizzle-orm';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sessionIpCache = new Map<string, { playerId: string; ip: string; loggedAt: number }>();
const inflightIpSessions = new Set<string>();

function isPrivateOrLocalIp(ip: string): boolean {
  if (!ip) return true;
  if (ip === '127.0.0.1' || ip === '::1' || ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('169.254.')) return true;
  if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) return true;
  const m = /^172\.(\d+)\./.exec(ip);
  if (m) {
    const second = Number(m[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function extractClientIp(req: any): string {
  const hdrs = req.headers ?? {};
  const candidates: string[] = [];
  const headerOrder = [
    'cf-connecting-ip',
    'true-client-ip',
    'eo-connecting-ip',
    'ali-cdn-real-ip',
    'x-original-forwarded-for',
    'x-forwarded-for',
    'x-real-ip',
    'x-client-ip',
  ];
  for (const name of headerOrder) {
    const val = hdrs[name];
    const items = Array.isArray(val) ? val : (typeof val === 'string' ? val.split(',') : []);
    for (const item of items) {
      const cleaned = item.trim().replace(/^::ffff:/i, '');
      if (cleaned) candidates.push(cleaned);
    }
  }
  if (typeof req.ip === 'string' && req.ip.trim()) {
    candidates.push(req.ip.trim().replace(/^::ffff:/i, ''));
  }
  const publicIp = candidates.find((c) => !isPrivateOrLocalIp(c));
  return (publicIp || candidates[0] || '').slice(0, 64);
}

function extractSessionId(req: any, reply: any): string {
  const fromCookies = req.cookies?.['arcane-reelax-session'];
  if (typeof fromCookies === 'string' && UUID_RE.test(fromCookies)) return fromCookies;
  const setCookie = reply.getHeader?.('set-cookie');
  const headers = Array.isArray(setCookie) ? setCookie : (typeof setCookie === 'string' ? [setCookie] : []);
  for (const h of headers) {
    const m = /arcane-reelax-session=([^;]+)/.exec(String(h));
    if (m && UUID_RE.test(m[1])) return m[1];
  }
  return '';
}

async function recordPlayerIp(sid: string, ip: string, userAgent: string | null) {
  if (inflightIpSessions.has(sid)) return;
  inflightIpSessions.add(sid);
  try {
    const cached = sessionIpCache.get(sid);
    let playerId = cached?.playerId || '';
    if (!playerId) {
      const row = (await db.select({ playerId: schema.players.id })
        .from(schema.sessions)
        .innerJoin(schema.players, eq(schema.players.accountId, schema.sessions.accountId))
        .where(eq(schema.sessions.id, sid))
        .limit(1))[0];
      playerId = row?.playerId || '';
    }
    if (!playerId) return;
    if (sessionIpCache.size > 5000) {
      const firstKey = sessionIpCache.keys().next().value;
      if (firstKey) sessionIpCache.delete(firstKey);
    }
    sessionIpCache.set(sid, { playerId, ip, loggedAt: Date.now() });
    await db.insert(schema.playerLoginLogs).values({
      playerId,
      ip,
      userAgent: userAgent ? userAgent.slice(0, 255) : null,
    });
  } finally {
    inflightIpSessions.delete(sid);
  }
}

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

export async function buildServer() {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'warn' }, trustProxy: true });

  await app.register(cookie);
  const allowedOrigins = new Set([
    process.env.FRONTEND_ORIGIN,
    'http://localhost:5173', 'http://127.0.0.1:5173',
    'http://localhost:3000', 'http://127.0.0.1:3000',
  ].filter(Boolean) as string[]);
  await app.register(cors, {
    origin: (origin, cb) => cb(null, !origin || allowedOrigins.has(origin)),
    credentials: true,
  });
  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

    if (req.method === 'HEAD') return payload;
    const status = reply.statusCode;
    if (status < 200 || status === 204 || status === 304) return payload;
    if (reply.getHeader('content-encoding')) return payload;

    const acceptEncoding = String(req.headers['accept-encoding'] ?? '');
    if (!/\bgzip\b/i.test(acceptEncoding)) return payload;

    const rawCt = reply.getHeader('content-type');
    const ct = Array.isArray(rawCt) ? String(rawCt[0] ?? '') : String(rawCt ?? '');
    if (!ct || /text\/event-stream/i.test(ct)) return payload;
    if (!/^(application\/json|application\/javascript|text\/(?!event-stream)|image\/svg\+xml)/i.test(ct)) {
      return payload;
    }

    if (typeof payload === 'string' || Buffer.isBuffer(payload)) {
      const buf = typeof payload === 'string' ? Buffer.from(payload) : payload;
      if (buf.length < 1024) return payload;
      const compressed = await gzipAsync(buf, { level: 6 });
      reply.header('Content-Encoding', 'gzip');
      reply.header('Content-Length', compressed.length);
      appendVaryAcceptEncoding(reply);
      return compressed;
    }

    if (payload instanceof Readable) {
      reply.removeHeader('content-length');
      reply.header('Content-Encoding', 'gzip');
      appendVaryAcceptEncoding(reply);
      return payload.pipe(zlib.createGzip({ level: 6 }));
    }

    return payload;
  });

  app.addHook('onResponse', (req, reply, done) => {
    try {
      const url = req.url || '';
      if (url.startsWith('/api/') && !url.startsWith('/api/admin/') && url !== '/api/health' && reply.statusCode < 500) {
        const sid = extractSessionId(req, reply);
        const ip = extractClientIp(req);
        if (sid && ip) {
          const cached = sessionIpCache.get(sid);
          if (!cached || cached.ip !== ip || Date.now() - cached.loggedAt >= 10 * 60_000) {
            const ua = typeof req.headers?.['user-agent'] === 'string' ? req.headers['user-agent'] : null;
            recordPlayerIp(sid, ip, ua).catch(() => {});
          }
        }
      }
    } catch {
      // ignore non-critical IP logging errors
    }
    done();
  });

  const webDistDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
  const staticDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../static');
  const publicRoot = fs.existsSync(path.join(webDistDir, 'index.html')) ? webDistDir : staticDir;
  await app.register(fastifyStatic, {
    root: publicRoot,
    prefix: '/',
    decorateReply: true,
    preCompressed: true,
    setHeaders(res, filePath) {
      const norm = filePath.replace(/\\/g, '/');
      const setHdr = typeof (res as any).setHeader === 'function'
        ? (k: string, v: string) => (res as any).setHeader(k, v)
        : (k: string, v: string) => res.header(k, v);
      if (norm.endsWith('/index.html') || norm.endsWith('/admin.html') || norm.endsWith('/site-config.js')) {
        setHdr('Cache-Control', 'no-cache, must-revalidate');
      } else if (norm.includes('/assets/')) {
        setHdr('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        setHdr('Cache-Control', 'public, max-age=604800');
      }
    },
  });

  app.setErrorHandler((e, req, reply) => {
    const { status, body } = handleError(e);
    reply.status(status).send(body);
  });

  app.get('/api/health', async () => {
    await db.execute(sql`SELECT 1`);
    return { status: 'ok', version: '0.26.1', serverTime: new Date().toISOString() };
  });

  await registerAuthRoutes(app);
  await registerContentRoutes(app);
  await registerPlayerRoutes(app);
  await registerFishingRoutes(app);
  await registerInventoryRoutes(app);
  await registerProgressionRoutes(app);
  await registerShopRoutes(app);
  await registerMarketRoutes(app);
  await registerSocialRoutes(app);
  await registerCompetitionRoutes(app);
  await registerLeaderboardsRoutes(app);
  await registerAdminRoutes(app);
  await registerLighthouseRoutes(app);
  await registerWorldBossRoutes(app);

  startScheduledJobs();

  app.setNotFoundHandler((req, reply) => {
    if (req.method === 'GET' && req.url.startsWith('/admin') && fs.existsSync(path.join(webDistDir, 'admin.html'))) {
      return reply.sendFile('admin.html');
    }
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (req.method === 'GET' && !req.url.startsWith('/api/') && !path.extname(pathname) && fs.existsSync(path.join(webDistDir, 'index.html'))) {
      return reply.sendFile('index.html');
    }
    return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '请求的资源不存在。' } });
  });

  return app;
}

if (process.env.NODE_ENV !== 'test') {
  buildServer().then((app) => {
    app.listen({ port: PORT, host: HOST }).then(() => {
      console.log(`Arcane Reelax server listening on http://${HOST}:${PORT}`);
    });
  });
}
