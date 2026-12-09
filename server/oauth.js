'use strict';
// OAuth 2.1 authorization server for the MCP endpoint (discovery, dynamic client registration,
// authorization code + PKCE, rotating refresh tokens) plus Google sign-in for the owner.
const crypto = require('crypto');

const CODE_MS = 5 * 60 * 1000;
const TXN_MS = 15 * 60 * 1000;
const GSTATE_MS = 10 * 60 * 1000;
const FORBIDDEN_SCHEMES = new Set(['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:', 'ws:', 'wss:', 'ftp:', 'chrome:', 'view-source:']);
const rand = (n = 24) => crypto.randomBytes(n).toString('base64url');
const b64sha = (s) => crypto.createHash('sha256').update(s).digest('base64url');

function createOauth(d) {
  const { store, bad, HttpError, send, sendJson, clientIp, isAuthed, sessionCookie, csrfCheck, normalizeScope, listFolders, readBody, cookieOf, config } = d;
  const origin = config.publicUrl;
  const ISSUER = origin;
  const RESOURCE = origin + '/mcp';
  const googleConfigured = !!(config.googleClientId && config.googleClientSecret);

  const txns = new Map();
  const codes = new Map();
  const usedCodes = new Map();
  const gstates = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const m of [txns, codes, gstates]) for (const [k, v] of m) if (v.exp < now) m.delete(k);
    for (const [k, v] of usedCodes) if (v.exp < now) usedCodes.delete(k);
  }, 60000).unref();

  const buckets = new Map();
  const hit = (key, max, ms) => {
    const now = Date.now();
    const arr = (buckets.get(key) || []).filter((t) => t > now - ms);
    if (arr.length >= max) { buckets.set(key, arr); return false; }
    arr.push(now);
    buckets.set(key, arr);
    if (buckets.size > 5000) for (const [k, v] of buckets) if (!v.length || v[v.length - 1] < now - ms) buckets.delete(k);
    return true;
  };

  const linked = () => store.prefs.get('google') || [];
  const googleReady = () => googleConfigured && linked().length > 0;

  /* ---------- helpers ---------- */
  const noStore = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };
  const oerr = (res, status, error, description) => sendJson(res, status, { error, error_description: description }, noStore);
  const redirect = (res, to, headers = {}) => send(res, 302, '', { Location: to, 'Cache-Control': 'no-store', ...headers });
  const withParams = (uri, params) => {
    const u = new URL(uri);
    for (const [k, v] of Object.entries(params)) if (v !== '' && v != null) u.searchParams.set(k, v);
    return u.toString();
  };
  const displayHost = (uri) => {
    const u = new URL(uri);
    if (u.protocol === 'https:') return u.host;
    if (u.protocol === 'http:') return `${u.hostname} (on this device)`;
    return `the app ${u.protocol}//`;
  };
  function validRedirect(raw) {
    if (typeof raw !== 'string' || raw.length > 500) return false;
    let u;
    try { u = new URL(raw); } catch { return false; }
    if (u.hash || u.username || u.password) return false;
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    return /^[a-z][a-z0-9+.-]*:$/.test(u.protocol) && !FORBIDDEN_SCHEMES.has(u.protocol);
  }
  const sameResource = (r) => {
    const t = String(r || '').replace(/\/+$/, '');
    return t === RESOURCE || t === origin;
  };

  const SHELL = (json) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Connect to Brain</title>
<meta name="color-scheme" content="dark light"><meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer">
<link rel="icon" href="/icon.svg" type="image/svg+xml"><script src="/theme-init.js"></script><link rel="stylesheet" href="/app.css"></head>
<body><div id="oauth" class="oauth"></div>
<script type="application/json" id="ctx">${json}</script>
<script src="/icons.js"></script><script src="/oauth.js"></script></body></html>`;
  function page(res, ctx, status = 200) {
    const json = JSON.stringify(ctx).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    send(res, status, SHELL(json), { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  }
  const errPage = (res, message, status = 400) => page(res, { error: message }, status);

  async function bodyOf(req) {
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 64 * 1024) throw bad('Too large', 413); chunks.push(c); }
    const text = Buffer.concat(chunks).toString('utf8');
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (ct.startsWith('application/json')) { try { return JSON.parse(text || '{}'); } catch { throw bad('Invalid JSON'); } }
    return Object.fromEntries(new URLSearchParams(text));
  }

  /* ---------- discovery ---------- */
  const protectedResource = () => ({ resource: RESOURCE, authorization_servers: [ISSUER], bearer_methods_supported: ['header'], scopes_supported: ['brain'], resource_name: 'Second Brain' });
  const serverMetadata = () => ({
    issuer: ISSUER,
    authorization_endpoint: origin + '/oauth/authorize',
    token_endpoint: origin + '/oauth/token',
    registration_endpoint: origin + '/oauth/register',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['brain'],
    authorization_response_iss_parameter_supported: true,
  });

  /* ---------- dynamic client registration ---------- */
  async function register(req, res) {
    if (!hit('reg:' + clientIp(req), 20, 3600000)) return oerr(res, 429, 'temporarily_unavailable', 'Too many registrations');
    const b = await bodyOf(req);
    const uris = b.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(validRedirect)) return oerr(res, 400, 'invalid_redirect_uri', 'redirect_uris must be a list of https, localhost or app-scheme URLs');
    const name = String(b.client_name || 'AI app').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 60) || 'AI app';
    const rec = await store.clients.register({ name, redirectUris: [...new Set(uris)] });
    if (!rec) return oerr(res, 503, 'temporarily_unavailable', 'Too many registered apps');
    return sendJson(res, 201, {
      client_id: rec.id, client_id_issued_at: Math.floor(rec.createdAt / 1000), client_name: rec.name, redirect_uris: rec.redirectUris,
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none',
    }, noStore);
  }

  /* ---------- authorize (consent page) ---------- */
  async function authorize(req, res, url) {
    if (!hit('auth:' + clientIp(req), 120, 60000)) return errPage(res, 'Too many requests. Try again in a minute.', 429);
    const q = url.searchParams;
    let txn;
    const tid = q.get('txn');
    if (tid) {
      txn = txns.get(tid);
      if (!txn || txn.exp < Date.now()) return errPage(res, 'This sign-in link expired. Start the connection again from the AI app.');
    } else {
      const client = store.clients.get(q.get('client_id') || '');
      if (!client) return errPage(res, 'This app is not registered. Start the connection again from the AI app.');
      const redirectUri = q.get('redirect_uri') || (client.redirectUris.length === 1 ? client.redirectUris[0] : '');
      if (!client.redirectUris.includes(redirectUri)) return errPage(res, 'The return address of this app does not match what it registered, so nothing was connected.');
      if (q.get('response_type') !== 'code') return errPage(res, 'The app asked for an unsupported sign-in type.');
      const challenge = q.get('code_challenge') || '';
      if (!/^[A-Za-z0-9_-]{43,128}$/.test(challenge) || q.get('code_challenge_method') !== 'S256') return errPage(res, 'The app did not use the required secure sign-in (PKCE with S256).');
      if (q.get('resource') && !sameResource(q.get('resource'))) return errPage(res, 'The app asked for access to a different server.');
      if (txns.size > 500) return errPage(res, 'Too many sign-ins in progress. Try again in a few minutes.', 429);
      txn = { id: rand(), clientId: client.id, redirectUri, state: (q.get('state') || '').slice(0, 2000), challenge, exp: Date.now() + TXN_MS };
      txns.set(txn.id, txn);
    }
    const client = store.clients.get(txn.clientId);
    if (!client) return errPage(res, 'This app is no longer registered.');
    const signedIn = isAuthed(req);
    const existing = store.grants.forClient(client.id);
    return page(res, {
      txn: txn.id, client: client.name, host: displayHost(txn.redirectUri), signedIn,
      google: googleReady(), folders: signedIn ? await listFolders() : [],
      preset: existing ? { scope: existing.scope, mode: existing.mode, existing: true } : (store.prefs.get('consent') || null),
    });
  }

  async function decision(req, res) {
    csrfCheck(req);
    if (!isAuthed(req)) throw bad('Not signed in', 401);
    const b = await readBody(req);
    const txn = txns.get(String(b.txn || ''));
    if (!txn || txn.exp < Date.now()) throw bad('This request expired. Start the connection again from the AI app.', 410);
    const base = { state: txn.state, iss: ISSUER };
    if (!b.allow) {
      txns.delete(txn.id);
      return sendJson(res, 200, { redirect: withParams(txn.redirectUri, { error: 'access_denied', error_description: 'The user denied the request', ...base }) }, noStore);
    }
    if (!['read', 'propose'].includes(b.mode)) throw bad('Pick what this AI may do.');
    const scope = await normalizeScope(b.scope);
    txns.delete(txn.id);
    const code = rand(32);
    codes.set(code, { clientId: txn.clientId, redirectUri: txn.redirectUri, challenge: txn.challenge, scope, mode: b.mode, exp: Date.now() + CODE_MS });
    await store.prefs.set('consent', { scope, mode: b.mode });
    return sendJson(res, 200, { redirect: withParams(txn.redirectUri, { code, ...base }) }, noStore);
  }

  /* ---------- token ---------- */
  function clientIdOf(req, b) {
    const m = /^Basic\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
    if (m) { try { const [id] = Buffer.from(m[1], 'base64').toString().split(':'); if (id) return decodeURIComponent(id); } catch { /* ignore */ } }
    return String(b.client_id || '');
  }
  const tokenReply = (res, r) => sendJson(res, 200, { access_token: r.access, token_type: 'Bearer', expires_in: r.expiresIn, refresh_token: r.refresh, scope: 'brain' }, noStore);

  async function token(req, res) {
    if (!hit('tok:' + clientIp(req), 60, 60000)) return oerr(res, 429, 'slow_down', 'Too many requests');
    if (req.method !== 'POST') return oerr(res, 405, 'invalid_request', 'Use POST');
    const b = await bodyOf(req);
    const clientId = clientIdOf(req, b);
    const client = store.clients.get(clientId);
    if (!client) return oerr(res, 401, 'invalid_client', 'Unknown client');

    if (b.grant_type === 'authorization_code') {
      const code = String(b.code || '');
      const rec = codes.get(code);
      codes.delete(code);
      if (!rec) {
        const used = usedCodes.get(code);
        if (used) await store.sessions.dropFor(used.grantId);
        return oerr(res, 400, 'invalid_grant', 'The code is invalid, expired or already used');
      }
      const verifier = String(b.code_verifier || '');
      const ok = rec.exp > Date.now() && rec.clientId === clientId && rec.redirectUri === b.redirect_uri
        && /^[A-Za-z0-9\-._~]{43,128}$/.test(verifier) && b64sha(verifier) === rec.challenge;
      if (!ok) return oerr(res, 400, 'invalid_grant', 'The code does not match this request');
      if (b.resource && !sameResource(b.resource)) return oerr(res, 400, 'invalid_target', 'Unknown resource');
      const grant = await store.grants.upsert({ clientId, name: client.name, scope: rec.scope, mode: rec.mode });
      usedCodes.set(code, { grantId: grant.id, exp: Date.now() + 10 * 60000 });
      return tokenReply(res, await store.sessions.issue(grant.id, clientId));
    }
    if (b.grant_type === 'refresh_token') {
      const r = await store.sessions.rotate(String(b.refresh_token || ''), clientId);
      if (r.error) return oerr(res, 400, 'invalid_grant', 'The refresh token is invalid or expired. Sign in again.');
      return tokenReply(res, r);
    }
    return oerr(res, 400, 'unsupported_grant_type', 'Supported: authorization_code, refresh_token');
  }

  /* ---------- Google sign-in ---------- */
  const gCookie = (value, maxAge) => `bw_gs=${value}; Path=/oauth/google; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.cookieSecure ? '; Secure' : ''}`;

  function googleStart(req, res, url) {
    if (!googleConfigured) return errPage(res, 'Google sign-in is not set up on this server.', 404);
    if (!hit('gs:' + clientIp(req), 30, 600000)) return errPage(res, 'Too many attempts. Try again in a few minutes.', 429);
    const link = url.searchParams.get('link') === '1';
    const txnId = url.searchParams.get('txn') || '';
    if (link && !isAuthed(req)) return errPage(res, 'Sign in to the site first, then link your Google account.', 401);
    if (!link && !googleReady()) return errPage(res, 'No Google account is linked yet. Sign in with your password and link it under AI access.', 403);
    if (txnId && !txns.get(txnId)) return errPage(res, 'This sign-in link expired. Start the connection again from the AI app.');
    const state = rand(), verifier = rand(32), nonce = rand();
    gstates.set(state, { link, authed: isAuthed(req), txn: txnId, verifier, nonce, exp: Date.now() + GSTATE_MS });
    const to = withParams(config.googleAuthUrl, {
      client_id: config.googleClientId, redirect_uri: origin + '/oauth/google/callback', response_type: 'code', scope: 'openid email',
      state, nonce, code_challenge: b64sha(verifier), code_challenge_method: 'S256', prompt: 'select_account',
    });
    return redirect(res, to, { 'Set-Cookie': gCookie(state, 600) });
  }

  const idTokenPayload = (jwt) => { try { return JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64url').toString('utf8')); } catch { return null; } };

  async function googleCallback(req, res, url) {
    const clear = gCookie('', 0);
    const fail = (msg, status = 400) => { res.setHeader('Set-Cookie', clear); return errPage(res, msg, status); };
    if (!googleConfigured) return fail('Google sign-in is not set up on this server.', 404);
    if (!hit('gc:' + clientIp(req), 30, 600000)) return fail('Too many attempts. Try again in a few minutes.', 429);
    const state = url.searchParams.get('state') || '';
    const st = gstates.get(state);
    gstates.delete(state);
    if (!st || st.exp < Date.now() || cookieOf(req, 'bw_gs') !== state) return fail('That Google sign-in expired or did not start here. Try again.');
    if (url.searchParams.get('error')) return fail('Google sign-in was cancelled.');
    const code = url.searchParams.get('code');
    if (!code) return fail('Google did not return a sign-in code.');
    let payload;
    try {
      const r = await fetch(config.googleTokenUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(10000),
        body: new URLSearchParams({ code, client_id: config.googleClientId, client_secret: config.googleClientSecret, redirect_uri: origin + '/oauth/google/callback', grant_type: 'authorization_code', code_verifier: st.verifier }),
      });
      const j = await r.json();
      if (!r.ok || !j.id_token) return fail('Google refused the sign-in.');
      payload = idTokenPayload(j.id_token);
    } catch { return fail('Could not reach Google. Try again.', 502); }
    const okIss = payload && ['https://accounts.google.com', 'accounts.google.com'].includes(payload.iss);
    const aud = payload && (Array.isArray(payload.aud) ? payload.aud.includes(config.googleClientId) : payload.aud === config.googleClientId);
    if (!okIss || !aud || !(payload.exp * 1000 > Date.now()) || payload.nonce !== st.nonce || !payload.sub) return fail('Google sent an invalid sign-in.');
    if (!(payload.email_verified === true || payload.email_verified === 'true') || !payload.email) return fail('That Google account has no verified email.');
    const identity = { sub: String(payload.sub), email: String(payload.email).toLowerCase(), linkedAt: Date.now() };

    if (st.link) {
      if (!st.authed) return fail('Sign in to the site first, then link your Google account.', 401);
      const list = linked().filter((i) => i.sub !== identity.sub);
      if (list.length >= 3) return fail('You can link at most 3 Google accounts. Unlink one first.');
      await store.prefs.set('google', [...list, identity]);
      return redirect(res, '/#/connect', { 'Set-Cookie': clear });
    }
    if (!linked().some((i) => i.sub === identity.sub)) return fail('That Google account is not linked to this brain. Sign in with your password and link it under AI access.', 403);
    const to = st.txn && txns.get(st.txn) ? '/oauth/authorize?txn=' + encodeURIComponent(st.txn) : '/';
    return redirect(res, to, { 'Set-Cookie': [sessionCookie(), clear] });
  }

  async function unlink(req, res) {
    csrfCheck(req);
    if (!isAuthed(req)) throw bad('Not signed in', 401);
    const b = await readBody(req);
    await store.prefs.set('google', linked().filter((i) => i.sub !== String(b.sub || '')));
    return sendJson(res, 200, { ok: true });
  }

  const status = () => ({ configured: googleConfigured, linked: linked().map((i) => ({ sub: i.sub, email: i.email, linkedAt: i.linkedAt })), serverAddress: RESOURCE });

  /* ---------- dispatch ---------- */
  async function handle(req, res, url) {
    const p = url.pathname;
    const get = req.method === 'GET' || req.method === 'HEAD';
    if (get && (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp')) { sendJson(res, 200, protectedResource(), { 'Cache-Control': 'public, max-age=300' }); return true; }
    if (get && p.startsWith('/.well-known/oauth-authorization-server')) { sendJson(res, 200, serverMetadata(), { 'Cache-Control': 'public, max-age=300' }); return true; }
    if (p === '/oauth/register' || p === '/register') { if (req.method !== 'POST') throw bad('Use POST', 405); await register(req, res); return true; }
    if (p === '/oauth/authorize' || p === '/authorize') { if (!get) throw bad('Use GET', 405); await authorize(req, res, url); return true; }
    if (p === '/oauth/decision') { if (req.method !== 'POST') throw bad('Use POST', 405); await decision(req, res); return true; }
    if (p === '/oauth/token' || p === '/token') { await token(req, res); return true; }
    if (p === '/oauth/google/start') { googleStart(req, res, url); return true; }
    if (p === '/oauth/google/callback') { await googleCallback(req, res, url); return true; }
    if (p === '/oauth/google/unlink') { if (req.method !== 'POST') throw bad('Use POST', 405); await unlink(req, res); return true; }
    return false;
  }

  return { handle, status, googleReady, resourceMetadataUrl: origin + '/.well-known/oauth-protected-resource' };
}

module.exports = { createOauth };
