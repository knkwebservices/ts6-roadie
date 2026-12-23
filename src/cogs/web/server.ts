import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { Log } from '../../logger.js';
import { errMessage } from '../../util/text.js';
import type { AdminApi, LogLevel } from './admin.js';
import type { Person, WebAuth } from './auth.js';
import { APP_CSS, APP_HTML, APP_JS } from './ui.js';
import { WIDGET_CSS, WIDGET_HTML, WIDGET_JS } from './widget.js';

const COOKIE = 'roadie_sid';
const MAX_BODY_BYTES = 4096;
/** A saved list of radio stations is longer than an ordinary request. */
const MAX_STATIONS_BODY_BYTES = 32 * 1024;
const COMMAND_LIMIT = { count: 10, windowMs: 5_000 };
/** Reading the Admin tab (health, log lines) is cheap, so it gets a more generous allowance. */
const READ_LIMIT = { count: 30, windowMs: 5_000 };
/** A search starts yt-dlp and takes a couple of seconds, so it is limited more tightly. */
const SEARCH_LIMIT = { count: 3, windowMs: 10_000 };

/** The public widget allows this many requests per visitor per minute. */
const WIDGET_LIMIT = { count: 60, windowMs: 60_000 };

/** Each path answers one kind of request. */
const ROUTES: Record<string, 'GET' | 'POST'> = {
  '/api/login': 'POST',
  '/api/logout': 'POST',
  '/api/state': 'GET',
  '/api/command': 'POST',
  '/api/search': 'POST',
  '/api/history': 'GET',
  '/api/admin/overview': 'GET',
  '/api/admin/logs': 'GET',
  '/api/admin/stations': 'GET',
  '/api/admin/stations/save': 'POST',
};

export interface WebDeps {
  auth: WebAuth;
  /** Run a chat command as this connected person, with their chat permissions. */
  runCommandAs(uid: string, text: string): Promise<{ ok: boolean; replies: string[] }>;
  /** Everything the page shows, for this person. Must be JSON-serialisable. */
  state(person: Person): unknown;
  /** Is this person a bot admin? Only they may use the /api/admin/ routes. */
  isAdmin(uid: string): boolean;
  /** What the Admin tab shows and changes. */
  admin?: AdminApi;
  /** Search for words on behalf of a signed-in person. */
  search?(person: Person, query: string): Promise<{ ok: true; results: unknown[] } | { ok: false; error: string; status?: number }>;
  /** What was played recently (newest first). */
  history?(): unknown[];
  /** The public widget. Everything under /widget is a 404 while it is switched off. */
  widget?: { enabled(): boolean; origins: string[]; data(): unknown };
  /** The stats banner at /banner.png. A 404 while it is switched off. */
  banner?: { enabled(): boolean; png(): Buffer };
  sessionTtlMs: number;
  log: Log;
}

export interface RunningWeb {
  port: number;
  close(): Promise<void>;
}

const SECURITY_HEADERS: Record<string, string> = {
  // The page loads only its own script and stylesheet, and can only talk to its own server.
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

function send(res: http.ServerResponse, status: number, body: string | Buffer, type: string, extra: Record<string, string> = {}): void {
  // an empty value in `extra` means "leave that header out"
  const headers = Object.fromEntries(Object.entries({ 'Content-Type': type, ...SECURITY_HEADERS, ...extra }).filter(([, v]) => v !== ''));
  res.writeHead(status, headers);
  res.end(body);
}
const json = (res: http.ServerResponse, status: number, data: unknown, extra: Record<string, string> = {}): void =>
  send(res, status, JSON.stringify(data), 'application/json; charset=utf-8', extra);

function readCookie(req: http.IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/**
 * Read a small JSON object body. On a problem it sends the error reply itself and resolves to undefined.
 * An oversized request gets its 413 reply first, and only then is the connection closed.
 */
function readJsonBody(req: http.IncomingMessage, res: http.ServerResponse, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const fail = (status: number, message: string, close = false): void => {
      if (settled) return;
      settled = true;
      json(res, status, { error: message }, close ? { Connection: 'close' } : {});
      if (close) res.once('finish', () => req.destroy());
      resolve(undefined);
    };
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) return fail(413, 'That request is too large.', true);

    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      if (settled) return;
      size += c.length;
      if (size > maxBytes) return fail(413, 'That request is too large.', true);
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled) return;
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('not an object');
        settled = true;
        resolve(v as Record<string, unknown>);
      } catch {
        fail(400, 'That request was not valid JSON.');
      }
    });
    req.on('error', () => {
      if (!settled) {
        settled = true;
        resolve(undefined);
      }
    });
  });
}

/** Addresses that mean "this machine": a reverse proxy running here reaches the dashboard from one of these. */
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * Who is really asking? Normally the connection's own address. Behind a reverse proxy on this machine every
 * connection comes from the proxy, so the address the proxy reports in X-Forwarded-For (the last entry, the one
 * the proxy itself added) is used instead, so each visitor gets their own login-guess allowance.
 * The header is only believed when the connection itself comes from this machine.
 */
function clientKey(req: http.IncomingMessage): string {
  const remote = req.socket.remoteAddress ?? 'unknown';
  if (!LOOPBACK.has(remote)) return remote;
  const forwarded = req.headers['x-forwarded-for'];
  const last = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded ?? '').split(',').pop()?.trim();
  return last ? last.slice(0, 64) : 'local';
}

export async function startWebServer(opts: { host: string; port: number; publicUrl?: string }, deps: WebDeps): Promise<RunningWeb> {
  const commandTimes = new Map<string, number[]>();
  const readTimes = new Map<string, number[]>();
  const searchTimes = new Map<string, number[]>();
  const widgetTimes = new Map<string, number[]>();
  /** True if this session may go ahead; false if it has used up its allowance for the moment. */
  const allow = (times: Map<string, number[]>, limit: { count: number; windowMs: number }, sid: string): boolean => {
    const now = Date.now();
    const recent = (times.get(sid) ?? []).filter((t) => now - t < limit.windowMs);
    if (recent.length >= limit.count) return false;
    recent.push(now);
    times.set(sid, recent);
    return true;
  };
  let boundPort = opts.port;

  // When a reverse proxy serves the dashboard on a public https address, that address (and only that one) is
  // also accepted, along with the matching https origin. Everything else is still refused.
  const publicUrl = opts.publicUrl ? new URL(opts.publicUrl) : undefined;
  const publicHost = publicUrl?.host.toLowerCase();

  const allowedHosts = (): Set<string> => {
    const hosts = new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`]);
    for (const addresses of Object.values(networkInterfaces())) {
      for (const address of addresses ?? []) {
        if (address.family === 'IPv4' && !address.internal) hosts.add(`${address.address}:${boundPort}`);
      }
    }
    if (publicHost) hosts.add(publicHost);
    return hosts;
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      deps.log.error(`dashboard request failed: ${errMessage(e)}`);
      if (!res.headersSent) json(res, 500, { error: 'Something went wrong.' });
      else res.destroy();
    });
  });

  /** /widget (a page to embed), /widget.json (the data), and their script and style. Read-only, no login, and only while it is on. */
  function handleWidget(req: http.IncomingMessage, res: http.ServerResponse, host: string): void {
    const path = new URL(req.url ?? '/', `http://${host}`).pathname;
    if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' });
    const w = deps.widget;
    if (!w || !w.enabled()) return json(res, 404, { error: 'Not found.' });
    // one visitor cannot hammer the bot: the address the proxy reports counts, like for login guesses
    if (!allow(widgetTimes, WIDGET_LIMIT, clientKey(req))) return json(res, 429, { error: 'Slow down a little.' });
    if (widgetTimes.size > 5000) widgetTimes.clear();

    const common = { 'X-Robots-Tag': 'noindex' };
    if (path === '/widget.json') {
      const origin = req.headers.origin;
      const cors: Record<string, string> = origin && w.origins.includes(origin) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : { Vary: 'Origin' };
      return json(res, 200, w.data(), { ...common, ...cors });
    }
    if (path === '/widget.js') return send(res, 200, WIDGET_JS, 'text/javascript; charset=utf-8', common);
    if (path === '/widget.css') return send(res, 200, WIDGET_CSS, 'text/css; charset=utf-8', common);
    // the page itself: only the sites an admin listed may put it in a frame
    const ancestors = w.origins.length ? w.origins.join(' ') : "'none'";
    const headers: Record<string, string> = {
      ...common,
      'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors ${ancestors}`,
    };
    // (the general security headers include X-Frame-Options: DENY, which would stop any embedding, so it is blanked here)
    return send(res, 200, WIDGET_HTML, 'text/html; charset=utf-8', { ...headers, 'X-Frame-Options': w.origins.length ? '' : 'DENY' });
  }

  /** /banner.png: the stats banner, for the TeamSpeak host banner. Public and read-only, only while it is on. */
  function handleBanner(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' });
    const b = deps.banner;
    if (!b || !b.enabled()) return json(res, 404, { error: 'Not found.' });
    if (!allow(widgetTimes, WIDGET_LIMIT, clientKey(req))) return json(res, 429, { error: 'Slow down a little.' });
    if (widgetTimes.size > 5000) widgetTimes.clear();
    // TeamSpeak clients fetch it themselves on their refresh timer, so a short cache is fine
    return send(res, 200, b.png(), 'image/png', { 'X-Robots-Tag': 'noindex', 'Cache-Control': 'public, max-age=30', 'X-Frame-Options': '' });
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // 1. Only answer requests addressed to this machine by name or number. This is what stops a
    //    malicious web page from reaching the dashboard through your browser ("DNS rebinding").
    const host = (req.headers.host ?? '').toLowerCase();
    if (!allowedHosts().has(host)) return json(res, 403, { error: 'Not allowed.' });
    // The public widget is open to the world, so it has its own rules (below) instead of the same-origin check.
    if (req.url && /^\/widget(\.json|\.js|\.css)?(\?|$)/.test(req.url)) return handleWidget(req, res, host);
    if (req.url && /^\/banner\.png(\?|$)/.test(req.url)) return handleBanner(req, res);

    // 2. A browser tells us which site a request came from; refuse any site that is not this one.
    const origin = req.headers.origin;
    const viaPublic = publicHost !== undefined && host === publicHost;
    const expectedOrigin = viaPublic ? publicUrl!.origin : `http://${host}`;
    if (origin !== undefined && origin !== expectedOrigin) return json(res, 403, { error: 'Not allowed.' });
    // Tell browsers to keep using https for this address (half a year).
    if (viaPublic) res.setHeader('Strict-Transport-Security', 'max-age=15552000');

    const url = new URL(req.url ?? '/', `http://${host}`);
    const method = req.method ?? 'GET';
    const path = url.pathname;

    if (method === 'GET' && (path === '/' || path === '/index.html')) return send(res, 200, APP_HTML, 'text/html; charset=utf-8');
    if (method === 'GET' && path === '/app.js') return send(res, 200, APP_JS, 'text/javascript; charset=utf-8');
    if (method === 'GET' && path === '/app.css') return send(res, 200, APP_CSS, 'text/css; charset=utf-8');

    const wanted = Object.hasOwn(ROUTES, path) ? ROUTES[path] : undefined;
    if (!wanted) return json(res, 404, { error: 'Not found.' });
    if (method !== wanted) return json(res, 405, { error: 'Method not allowed.' }, { Allow: wanted });
    // Requiring JSON means another site cannot send us a form post: a cross-site JSON request needs permission first.
    if (method === 'POST' && !/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return json(res, 415, { error: 'Send JSON.' });

    const sid = readCookie(req, COOKIE);

    if (path === '/api/login') {
      const body = await readJsonBody(req, res);
      if (!body) return;
      const r = deps.auth.redeem(typeof body.code === 'string' ? body.code : '', clientKey(req));
      if (!r.ok) {
        return r.reason === 'locked'
          ? json(res, 429, { error: 'Too many wrong codes. Wait a few minutes, then try again.' })
          : json(res, 401, { error: 'That code is not valid or has expired. Send !weblogin again for a new one.' });
      }
      const maxAge = Math.floor(deps.sessionTtlMs / 1000);
      return json(res, 200, { ok: true, user: { name: r.session.name } }, { 'Set-Cookie': `${COOKIE}=${r.sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${viaPublic ? '; Secure' : ''}` });
    }

    if (path === '/api/logout') {
      deps.auth.end(sid);
      return json(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${viaPublic ? '; Secure' : ''}` });
    }

    const person = deps.auth.session(sid);
    if (!person) return json(res, 401, { error: 'Sign in first.' });

    if (path === '/api/state') return json(res, 200, deps.state(person));

    if (path === '/api/history') {
      if (!allow(readTimes, READ_LIMIT, sid!)) return json(res, 429, { error: 'Slow down a little.' });
      return json(res, 200, { history: deps.history?.() ?? [] });
    }

    if (path === '/api/search') {
      const body = await readJsonBody(req, res);
      if (!body) return;
      const q = typeof body.q === 'string' ? body.q.trim() : '';
      if (!q || q.length > 200) return json(res, 400, { error: 'Type up to 200 characters to search for.' });
      if (!deps.search) return json(res, 404, { error: 'Searching is not available.' });
      // (only a real search uses up the allowance: it is what starts yt-dlp)
      if (!allow(searchTimes, SEARCH_LIMIT, sid!)) return json(res, 429, { error: 'Slow down a little.' });
      const found = await deps.search(person, q);
      return json(res, found.ok ? 200 : (found.status ?? 400), found);
    }

    // ---- the Admin tab: bot admins only, whatever the login rule lets in ----
    if (path.startsWith('/api/admin/')) {
      const admin = deps.admin;
      if (!admin || !deps.isAdmin(person.uid)) return json(res, 403, { error: 'Bot admins only.' });
      if (method === 'GET') {
        if (!allow(readTimes, READ_LIMIT, sid!)) return json(res, 429, { error: 'Slow down a little.' });
        if (path === '/api/admin/overview') return json(res, 200, admin.overview());
        if (path === '/api/admin/stations') return json(res, 200, admin.stations());
        // /api/admin/logs
        const asked = Number(url.searchParams.get('lines'));
        const level = url.searchParams.get('level');
        const chosen: LogLevel = level === 'warn' || level === 'error' ? level : 'all';
        return json(res, 200, admin.logs({ lines: Number.isFinite(asked) && asked > 0 ? asked : 200, level: chosen }));
      }
      // /api/admin/stations/save
      if (!allow(commandTimes, COMMAND_LIMIT, sid!)) return json(res, 429, { error: 'Slow down a little.' });
      const body = await readJsonBody(req, res, MAX_STATIONS_BODY_BYTES);
      if (!body) return;
      const saved = admin.saveStations(body);
      return json(res, saved.ok ? 200 : 400, saved);
    }

    // /api/command
    if (!allow(commandTimes, COMMAND_LIMIT, sid!)) return json(res, 429, { error: 'Slow down a little.' });

    const body = await readJsonBody(req, res);
    if (!body) return;
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text || text.length > 500) return json(res, 400, { error: 'Send a command of up to 500 characters.' });
    const r = await deps.runCommandAs(person.uid, text);
    return json(res, 200, r);
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  boundPort = (server.address() as AddressInfo).port;

  return {
    port: boundPort,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
