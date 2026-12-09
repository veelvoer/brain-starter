'use strict';
// Brain web: view + edit an Obsidian-style markdown vault. Node >= 20, zero dependencies.
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

if (process.argv[2] === 'hash') {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(process.argv[3] || '', salt, 64);
  console.log(`scrypt$${salt.toString('hex')}$${hash.toString('hex')}`);
  process.exit(0);
}

const PORT = Number(process.env.PORT) || 3510;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC = path.join(__dirname, 'public');
const PASSWORD_HASH = process.env.BRAIN_PASSWORD_HASH || '';
const SECRET = process.env.BRAIN_SESSION_SECRET || '';
const COOKIE_SECURE = process.env.COOKIE_SECURE !== '0';
const SESSION_MS = 30 * 24 * 3600 * 1000;
const MAX_BODY = 6 * 1024 * 1024;
const MAX_NOTE = 2 * 1024 * 1024;

if (!process.env.VAULT) { console.error('VAULT is required'); process.exit(1); }
if (!PASSWORD_HASH || SECRET.length < 32) {
  console.error('BRAIN_PASSWORD_HASH and BRAIN_SESSION_SECRET (32+ chars) are required; refusing to start without auth');
  process.exit(1);
}
const VAULT = fs.realpathSync(path.resolve(process.env.VAULT));
const STATE_DIR = process.env.STATE_DIRECTORY || process.env.STATE_DIR || '';
if (!STATE_DIR) console.error('WARNING: STATE_DIRECTORY (or STATE_DIR) is not set, so AI connections and the approval inbox are disabled. The notes editor still works.');
const ACCESS_TTL_MS = (Number(process.env.OAUTH_ACCESS_TTL_SECONDS) || 3600) * 1000;
const store = STATE_DIR ? require('./store').createStore(STATE_DIR, { accessTtlMs: ACCESS_TTL_MS }) : null;
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const needStore = () => { if (!store) throw bad('AI access is not set up on this server yet (no state directory).', 503); return store; };

const IMG = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp' };
const STATIC = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8', webmanifest: 'application/manifest+json', svg: 'image/svg+xml', png: 'image/png', ico: 'image/x-icon' };

class HttpError extends Error { constructor(status, msg, extra) { super(msg); this.status = status; this.extra = extra; } }
const bad = (msg, status = 400, extra) => new HttpError(status, msg, extra);

/* ---------- auth ---------- */
function verifyPassword(pw) {
  const [alg, saltHex, hashHex] = PASSWORD_HASH.split('$');
  if (alg !== 'scrypt' || !saltHex || !hashHex) return false;
  const want = Buffer.from(hashHex, 'hex');
  const got = crypto.scryptSync(String(pw), Buffer.from(saltHex, 'hex'), want.length);
  return crypto.timingSafeEqual(want, got);
}
const sign = (exp) => crypto.createHmac('sha256', SECRET).update('v1.' + exp).digest('base64url');
const makeToken = () => { const exp = Date.now() + SESSION_MS; return `${exp}.${sign(exp)}`; };
function cookieOf(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}
function isAuthed(req) {
  const [exp, sig] = cookieOf(req, 'bw_session').split('.');
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  const a = Buffer.from(sig), b = Buffer.from(sign(exp));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const setCookie = (value, maxAge) =>
  `bw_session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${COOKIE_SECURE ? '; Secure' : ''}`;
const clientIp = (req) => {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return xff.length ? xff[xff.length - 1] : req.socket.remoteAddress || '?';
};
const fails = new Map();

/* ---------- vault paths ---------- */
function cleanRel(p) {
  if (typeof p !== 'string' || !p || p.length > 400 || p.includes('\0') || p.includes('\\')) return null;
  const parts = p.split('/').filter((s) => s !== '');
  if (!parts.length) return null;
  for (const s of parts) if (s.startsWith('.') || s.length > 200) return null;
  return parts.join('/');
}
const rel = (p) => { const r = cleanRel(p); if (!r) throw bad('Invalid path'); return r; };
async function guard(r) {
  const abs = path.join(VAULT, r);
  let cur = abs;
  for (;;) {
    try {
      const real = await fsp.realpath(cur);
      if (real !== VAULT && !real.startsWith(VAULT + path.sep)) throw bad('Path escapes the vault', 403);
      break;
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (e.code !== 'ENOENT') throw e;
      const up = path.dirname(cur);
      if (up === cur) throw bad('Invalid path');
      cur = up;
    }
  }
  const st = await fsp.lstat(abs).catch(() => null);
  if (st && st.isSymbolicLink()) throw bad('Symlinks are not allowed', 403);
  return abs;
}
const isMd = (p) => p.toLowerCase().endsWith('.md');
const extOf = (p) => (p.split('.').pop() || '').toLowerCase();

async function atomicWrite(abs, data) {
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const tmp = path.join(path.dirname(abs), `.bw-${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    await fsp.writeFile(tmp, data, { mode: 0o644 });
    await fsp.rename(tmp, abs);
  } catch (e) { await fsp.unlink(tmp).catch(() => {}); throw e; }
}

async function walk() {
  const out = [];
  async function rec(dirRel, depth) {
    if (depth > 12 || out.length > 8000) return;
    let items;
    try { items = await fsp.readdir(path.join(VAULT, dirRel), { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (it.name.startsWith('.') || it.isSymbolicLink()) continue;
      const r = dirRel ? `${dirRel}/${it.name}` : it.name;
      if (it.isDirectory()) { out.push({ p: r, t: 'd' }); await rec(r, depth + 1); }
      else if (it.isFile() && (isMd(it.name) || IMG[extOf(it.name)])) {
        const st = await fsp.stat(path.join(VAULT, r));
        out.push({ p: r, t: isMd(it.name) ? 'f' : 'a', m: Math.floor(st.mtimeMs), s: st.size });
      }
    }
  }
  await rec('', 0);
  return out.sort((a, b) => a.p.localeCompare(b.p, undefined, { numeric: true, sensitivity: 'base' }));
}

/* ---------- links, index, search ---------- */
const LINK_RE = /(!?)\[\[([^\]\n|#]+?)(#[^\]\n|]*)?(\|[^\]\n]*)?\]\]/g;
const stripCode = (s) => s.replace(/```[\s\S]*?```/g, (m) => m.replace(/[^\n]/g, ' ')).replace(/`[^`\n]*`/g, (m) => ' '.repeat(m.length));
const noExt = (p) => p.replace(/\.md$/i, '');
const MDLINK_RE = /(?<!!)\[([^\]\n]*)\]\(([^)\s]+)(\s+"[^"]*")?\)/g;
// Normalized vault path a relative markdown link points to, or undefined if it is not a link to a note.
function mdTarget(href, srcPath) {
  if (/^([a-z][a-z0-9+.-]*:|#|\/|\?)/i.test(href)) return undefined;
  let h = href.split('#')[0];
  try { h = decodeURI(h); } catch { /* keep raw */ }
  if (!/\.md$/i.test(h)) return undefined;
  const out = [];
  for (const seg of (srcPath.includes('/') ? srcPath.split('/').slice(0, -1) : []).concat(h.split('/'))) {
    if (seg === '..') out.pop(); else if (seg && seg !== '.') out.push(seg);
  }
  return out.join('/');
}
function makeResolver(notePaths) {
  const list = notePaths.map((p) => ({ p, k: noExt(p).toLowerCase() }));
  return (target) => {
    const t = noExt(String(target).trim()).toLowerCase().replace(/^\/+/, '');
    if (!t) return null;
    let best = null;
    for (const n of list) {
      if (n.k === t) return n.p;
      if (n.k.endsWith('/' + t) && (!best || n.p.length < best.length)) best = n.p;
    }
    return best;
  };
}
let idxCache = null;
const invalidate = () => { idxCache = null; };
async function buildIndex() {
  if (idxCache && Date.now() - idxCache.at < 3000) return idxCache;
  const entries = await walk();
  const notes = entries.filter((e) => e.t === 'f');
  const resolve = makeResolver(notes.map((n) => n.p));
  const noteSet = new Set(notes.map((n) => n.p));
  const out = [];
  for (const n of notes) {
    if (n.s > MAX_NOTE) { out.push({ ...n, text: '', links: [], tags: [] }); continue; }
    const text = await fsp.readFile(path.join(VAULT, n.p), 'utf8').catch(() => '');
    const body = stripCode(text);
    const links = [];
    for (const m of body.matchAll(LINK_RE)) {
      if (m[1]) continue;
      const to = resolve(m[2]);
      const lineStart = body.lastIndexOf('\n', m.index) + 1;
      const lineEnd = body.indexOf('\n', m.index);
      links.push({ raw: m[2], to, line: text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd).trim().slice(0, 200) });
    }
    for (const m of body.matchAll(MDLINK_RE)) {
      const tp = mdTarget(m[2], n.p);
      if (tp === undefined) continue;
      const lineStart = body.lastIndexOf('\n', m.index) + 1;
      const lineEnd = body.indexOf('\n', m.index);
      links.push({ raw: m[2], to: noteSet.has(tp) ? tp : null, md: true, line: text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd).trim().slice(0, 200) });
    }
    const tags = new Set();
    for (const m of body.matchAll(/(^|\s)#([\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*)/gu)) tags.add(m[2]);
    out.push({ ...n, text, links, tags: [...tags] });
  }
  idxCache = { at: Date.now(), entries, notes: out, resolve, noteSet };
  return idxCache;
}
const titleOf = (p) => noExt(p.split('/').pop());

async function search(q, allow = () => true) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  if (!terms.length) return [];
  const { notes } = await buildIndex();
  const res = [];
  for (const n of notes) {
    if (!allow(n.p)) continue;
    const hay = n.text.toLowerCase();
    const title = titleOf(n.p).toLowerCase();
    const pl = n.p.toLowerCase();
    if (!terms.every((t) => hay.includes(t) || pl.includes(t))) continue;
    let score = 0;
    for (const t of terms) {
      if (title === t) score += 200;
      else if (title.includes(t)) score += 100;
      else if (pl.includes(t)) score += 30;
      let i = -1, c = 0;
      while ((i = hay.indexOf(t, i + 1)) >= 0 && c < 20) c++;
      score += c;
    }
    const snippets = [];
    const lines = n.text.split('\n');
    for (let li = 0; li < lines.length && snippets.length < 3; li++) {
      const lower = lines[li].toLowerCase();
      const at = lower.indexOf(terms[0]);
      if (at < 0) continue;
      const from = Math.max(0, at - 50);
      snippets.push({ line: li + 1, text: (from ? '…' : '') + lines[li].slice(from, from + 150).trim() });
    }
    res.push({ p: n.p, score, snippets });
  }
  return res.sort((a, b) => b.score - a.score).slice(0, 40);
}

async function moveTo(abs, dest) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.rename(abs, dest);
}

async function renamePath(fromRel, toRel) {
  const fromAbs = await guard(fromRel);
  const toAbs = await guard(toRel);
  const st = await fsp.lstat(fromAbs).catch(() => null);
  if (!st) throw bad('Not found', 404);
  if (await fsp.lstat(toAbs).catch(() => null)) throw bad('Something with that name already exists', 409);
  if (toRel === fromRel || toRel.startsWith(fromRel + '/')) throw bad('Cannot move into itself');
  if (st.isFile() && !isMd(fromRel) && !IMG[extOf(fromRel)]) throw bad('Unsupported file type');
  if (st.isFile() && isMd(fromRel) && !isMd(toRel)) throw bad('Notes must end in .md');

  const idx = await buildIndex();
  const moves = new Map();
  for (const n of idx.notes) {
    if (n.p === fromRel) moves.set(n.p, toRel);
    else if (n.p.startsWith(fromRel + '/')) moves.set(n.p, toRel + n.p.slice(fromRel.length));
  }
  await moveTo(fromAbs, toAbs);
  invalidate();
  if (!moves.size) return;

  const newNames = idx.notes.map((n) => moves.get(n.p) || n.p);
  const baseCount = new Map();
  for (const p of newNames) baseCount.set(titleOf(p).toLowerCase(), (baseCount.get(titleOf(p).toLowerCase()) || 0) + 1);
  const relHref = (fromNote, target, original) => {
    const rel = path.posix.relative(path.posix.dirname(fromNote), target);
    return /^[A-Za-z0-9_./~-]+$/.test(rel) && !/%/.test(original) ? rel : rel.split('/').map(encodeURIComponent).join('/');
  };
  for (const n of idx.notes) {
    const moved = moves.has(n.p);
    if (!moved && !n.links.some((l) => l.to && moves.has(l.to))) continue;
    const nowPath = moves.get(n.p) || n.p;
    const nowAbs = await guard(nowPath).catch(() => null);
    if (!nowAbs) continue;
    const text = await fsp.readFile(nowAbs, 'utf8').catch(() => null);
    if (text == null) continue;
    const masked = stripCode(text);
    const reps = [];
    for (const m of masked.matchAll(LINK_RE)) {
      const old = idx.resolve(m[2]);
      if (!old || !moves.has(old)) continue;
      const np = moves.get(old);
      const full = m[2].includes('/') || baseCount.get(titleOf(np).toLowerCase()) > 1;
      const target = full ? noExt(np) : titleOf(np);
      reps.push({ s: m.index, e: m.index + m[0].length, t: `${m[1]}[[${target}${m[3] || ''}${m[4] || ''}]]` });
    }
    for (const m of masked.matchAll(MDLINK_RE)) {
      const tp = mdTarget(m[2], n.p);
      if (tp === undefined) continue;
      const newTarget = moves.get(tp) || tp;
      if (newTarget === tp && !moved) continue;
      const hash = m[2].includes('#') ? '#' + m[2].split('#').slice(1).join('#') : '';
      reps.push({ s: m.index, e: m.index + m[0].length, t: `[${m[1]}](${relHref(nowPath, newTarget, m[2])}${hash}${m[3] || ''})` });
    }
    reps.sort((x, y) => x.s - y.s);
    let out = '', last = 0;
    for (const r of reps) { out += text.slice(last, r.s) + r.t; last = r.e; }
    out += text.slice(last);
    if (out !== text) await atomicWrite(nowAbs, out);
  }
  invalidate();
}

async function trashPath(r) {
  const abs = await guard(r);
  if (!(await fsp.lstat(abs).catch(() => null))) throw bad('Not found', 404);
  const trashDir = path.join(VAULT, '.trash');
  let name = r.split('/').pop();
  if (await fsp.lstat(path.join(trashDir, name)).catch(() => null)) {
    const dot = name.lastIndexOf('.');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    name = dot > 0 ? `${name.slice(0, dot)} ${stamp}${name.slice(dot)}` : `${name} ${stamp}`;
  }
  await moveTo(abs, path.join(trashDir, name));
  invalidate();
  return name;
}

/* ---------- http helpers ---------- */
const SEC_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};
function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SEC_HEADERS, ...headers });
  res.end(body);
}
const sendJson = (res, status, obj, headers = {}) =>
  send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });

function readBody(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) { reject(bad('Too large', 413)); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(bad('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

async function serveStatic(req, res, pathname) {
  let p = pathname === '/' ? '/index.html' : pathname;
  let file = path.normalize(path.join(PUBLIC, decodeURIComponent(p)));
  if (file !== PUBLIC && !file.startsWith(PUBLIC + path.sep)) return send(res, 403, 'Forbidden');
  let st = await fsp.stat(file).catch(() => null);
  if (!st || !st.isFile()) return send(res, 404, 'Not found');
  const etag = `W/"${st.size}-${Math.floor(st.mtimeMs)}"`;
  const headers = { 'Content-Type': STATIC[extOf(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ETag: etag };
  if (req.headers['if-none-match'] === etag) return send(res, 304, '', headers);
  headers['Content-Length'] = st.size;
  res.writeHead(200, { ...SEC_HEADERS, ...headers });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

function csrfCheck(req) {
  const origin = req.headers.origin;
  if (origin) {
    let host = '';
    try { host = new URL(origin).host; } catch { /* invalid origin */ }
    if (host !== req.headers.host) throw bad('Cross-origin request blocked', 403);
  }
  if (req.headers['x-requested-with'] !== 'brain' || !String(req.headers['content-type'] || '').startsWith('application/json')) throw bad('Bad request', 400);
}

async function normalizeScope(input) {
  if (!Array.isArray(input) || !input.length || input.length > 20) throw bad('Pick what this connection may see.');
  if (input.includes('*')) return ['*'];
  const scope = [];
  for (const s of input) {
    const r = typeof s === 'string' ? cleanRel(s) : null;
    const st = r && (await fsp.stat(await guard(r)).catch(() => null));
    if (!st || !st.isDirectory()) throw bad('Unknown folder in scope.');
    if (!scope.includes(r)) scope.push(r);
  }
  return scope;
}

/* ---------- change proposals (made by connected AIs, applied only on approval) ---------- */
const sha = (s) => crypto.createHash('sha1').update(s == null ? '\0none' : s).digest('hex').slice(0, 16);
const computeResult = (op, current, content) => (op === 'append' ? current.replace(/\s+$/, '') + '\n\n' + content.trim() + '\n' : content);
const applying = new Set();

async function proposalState(p) {
  const abs = await guard(p.path);
  const st = await fsp.lstat(abs).catch(() => null);
  if (p.op === 'create' && st) return { abs, problem: 'A note with this name exists now. Reject this and ask the AI to replace or append instead.' };
  if (p.op !== 'create' && (!st || !st.isFile())) return { abs, problem: 'The note no longer exists.' };
  if (st && st.size > MAX_NOTE) return { abs, problem: 'The note is too large to change here.' };
  const current = st ? await fsp.readFile(abs, 'utf8') : null;
  const result = computeResult(p.op, current || '', p.content);
  if (Buffer.byteLength(result) > MAX_NOTE) return { abs, current, problem: 'The result would be too large.' };
  return { abs, current, result, seen: sha(current) };
}
const proposalMeta = (p) => ({ id: p.id, tokenName: p.tokenName, path: p.path, op: p.op, reason: p.reason, status: p.status, createdAt: p.createdAt, decidedAt: p.decidedAt, bytes: Buffer.byteLength(p.content || '') });

async function approveProposal(id, seen) {
  const p = store.proposals.get(id);
  if (!p || p.status !== 'pending') throw bad('That proposal is not waiting for approval any more.', 404);
  if (applying.has(id)) throw bad('Already being applied.', 409);
  applying.add(id);
  try {
    const s = await proposalState(p);
    if (s.problem) throw bad(s.problem, 409, { problem: true });
    if (seen !== s.seen) throw bad('The note changed while you were reviewing. Review it again.', 409, { changed: true });
    if (s.current != null) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      await fsp.mkdir(path.join(VAULT, '.trash'), { recursive: true });
      await fsp.copyFile(s.abs, path.join(VAULT, '.trash', `${titleOf(p.path)} ${stamp}.md`));
    }
    await atomicWrite(s.abs, s.result);
    invalidate();
    await store.proposals.decide(id, 'approved');
  } finally { applying.delete(id); }
}

/* ---------- api ---------- */
async function api(req, res, url) {
  const route = url.pathname.slice(5);
  const method = req.method;

  if (route === 'login' && method === 'POST') {
    const ip = clientIp(req);
    const f = fails.get(ip);
    if (f && f.until > Date.now()) throw bad('Too many attempts. Try again later.', 429);
    const body = await readBody(req);
    if (typeof body.password === 'string' && body.password.length < 500 && verifyPassword(body.password)) {
      fails.delete(ip);
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': setCookie(makeToken(), SESSION_MS / 1000) });
    }
    const n = (f && !(f.until && f.until <= Date.now()) ? f.count : 0) + 1;
    fails.set(ip, { count: n, until: n >= 5 ? Date.now() + 15 * 60 * 1000 : 0 });
    await new Promise((r) => setTimeout(r, 500));
    throw bad('Wrong password', 401);
  }
  if (route === 'auth-config' && method === 'GET') return sendJson(res, 200, { google: !!(oauth && oauth.googleReady()) });
  if (route === 'logout' && method === 'POST') return sendJson(res, 200, { ok: true }, { 'Set-Cookie': setCookie('', 0) });
  if (!isAuthed(req)) throw bad('Not signed in', 401);
  if (route === 'me') return sendJson(res, 200, { ok: true });

  if (route === 'tree') {
    const entries = await walk();
    const pending = store ? store.proposals.pendingCount() : 0;
    const v = crypto.createHash('sha1').update(entries.map((e) => `${e.p}:${e.m || 0}`).join('|') + `|p${pending}`).digest('hex').slice(0, 12);
    return sendJson(res, 200, { v, pending, entries });
  }
  if (route === 'note' && method === 'GET') {
    const r = rel(url.searchParams.get('path'));
    if (!isMd(r)) throw bad('Not a note');
    const abs = await guard(r);
    const st = await fsp.stat(abs).catch(() => null);
    if (!st || !st.isFile()) throw bad('Not found', 404);
    if (st.size > MAX_NOTE) throw bad('Note is too large to open', 413);
    return sendJson(res, 200, { p: r, m: Math.floor(st.mtimeMs), content: await fsp.readFile(abs, 'utf8') });
  }
  if (route === 'note' && method === 'PUT') {
    const b = await readBody(req);
    const r = rel(b.path);
    if (!isMd(r)) throw bad('Notes must end in .md');
    if (typeof b.content !== 'string' || Buffer.byteLength(b.content) > MAX_NOTE) throw bad('Content too large', 413);
    const abs = await guard(r);
    const st = await fsp.stat(abs).catch(() => null);
    if (st && !st.isFile()) throw bad('Not a file');
    if (b.create && st) throw bad('A note with that name already exists', 409);
    if (st && !b.force && Number.isFinite(b.base) && Math.floor(st.mtimeMs) !== b.base) {
      throw bad('Changed elsewhere', 409, { conflict: true, m: Math.floor(st.mtimeMs), content: await fsp.readFile(abs, 'utf8') });
    }
    await atomicWrite(abs, b.content);
    invalidate();
    return sendJson(res, 200, { ok: true, m: Math.floor((await fsp.stat(abs)).mtimeMs) });
  }
  if (route === 'mkdir' && method === 'POST') {
    const r = rel((await readBody(req)).path);
    const abs = await guard(r);
    if (await fsp.lstat(abs).catch(() => null)) throw bad('Already exists', 409);
    await fsp.mkdir(abs, { recursive: true });
    invalidate();
    return sendJson(res, 200, { ok: true });
  }
  if (route === 'rename' && method === 'POST') {
    const b = await readBody(req);
    await renamePath(rel(b.from), rel(b.to));
    return sendJson(res, 200, { ok: true });
  }
  if (route === 'delete' && method === 'POST') {
    const r = rel((await readBody(req)).path);
    return sendJson(res, 200, { ok: true, trash: await trashPath(r) });
  }
  if (route === 'restore' && method === 'POST') {
    const b = await readBody(req);
    const name = String(b.trash || '');
    if (!name || name.includes('/') || name.includes('\\') || name.startsWith('.') || name.includes('\0')) throw bad('Invalid trash item');
    const to = await guard(rel(b.to));
    if (await fsp.lstat(to).catch(() => null)) throw bad('Something with that name already exists', 409);
    await moveTo(path.join(VAULT, '.trash', name), to);
    invalidate();
    return sendJson(res, 200, { ok: true });
  }
  if (route === 'search') return sendJson(res, 200, { results: await search(String(url.searchParams.get('q') || '').slice(0, 200)) });
  if (route === 'backlinks') {
    const target = rel(url.searchParams.get('path'));
    const { notes } = await buildIndex();
    const out = [];
    for (const n of notes) {
      if (n.p === target || n.p.startsWith('00_System/_templates/')) continue;
      const hits = n.links.filter((l) => l.to === target);
      if (hits.length) out.push({ p: n.p, lines: hits.slice(0, 3).map((h) => h.line) });
    }
    return sendJson(res, 200, { backlinks: out });
  }
  if (route === 'graph') {
    const { notes } = await buildIndex();
    const edges = [];
    for (const n of notes) {
      const seen = new Set();
      for (const l of n.links) if (l.to && l.to !== n.p && !seen.has(l.to)) { seen.add(l.to); edges.push([n.p, l.to]); }
    }
    return sendJson(res, 200, { nodes: notes.map((n) => ({ p: n.p, tags: n.tags })), edges });
  }
  if (route === 'raw') {
    const r = rel(url.searchParams.get('path'));
    const type = IMG[extOf(r)];
    if (!type) throw bad('Unsupported file type', 415);
    const abs = await guard(r);
    const st = await fsp.stat(abs).catch(() => null);
    if (!st || !st.isFile()) throw bad('Not found', 404);
    res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': 'private, max-age=60' });
    return fs.createReadStream(abs).pipe(res);
  }

  if (route === 'connections' && method === 'GET') return sendJson(res, 200, { connections: needStore().tokens.list() });
  if (route === 'connections' && method === 'POST') {
    needStore();
    const b = await readBody(req);
    const name = typeof b.name === 'string' ? b.name.trim().replace(/\s+/g, ' ') : '';
    if (!name || name.length > 40) throw bad('Give the connection a name (up to 40 characters).');
    if (!['read', 'propose'].includes(b.mode)) throw bad('Invalid permission.');
    const scope = await normalizeScope(b.scope);
    let expiresAt = null;
    if (b.expiresInDays != null) {
      const days = Number(b.expiresInDays);
      if (!Number.isInteger(days) || days < 1 || days > 365) throw bad('Invalid expiry.');
      expiresAt = Date.now() + days * 86400000;
    }
    if (store.tokens.list().length >= 30) throw bad('Too many connections. Revoke one first.');
    return sendJson(res, 200, await store.tokens.create({ name, scope, mode: b.mode, expiresAt }));
  }
  if (route === 'connections/update' && method === 'POST') {
    needStore();
    const b = await readBody(req);
    const cur = store.tokens.get(String(b.id || ''));
    if (!cur) throw bad('Connection not found', 404);
    const patch = {};
    if (b.mode != null) { if (!['read', 'propose'].includes(b.mode)) throw bad('Invalid permission.'); patch.mode = b.mode; }
    if (b.scope != null) patch.scope = await normalizeScope(b.scope);
    if (b.name != null && cur.kind !== 'oauth') {
      const name = typeof b.name === 'string' ? b.name.trim().replace(/\s+/g, ' ') : '';
      if (!name || name.length > 40) throw bad('Give the connection a name (up to 40 characters).');
      patch.name = name;
    }
    return sendJson(res, 200, { connection: await store.tokens.update(cur.id, patch) });
  }
  if (route === 'oauth-status' && method === 'GET') return sendJson(res, 200, oauth ? { enabled: true, ...oauth.status() } : { enabled: false });
  if (route === 'connections/revoke' && method === 'POST') {
    needStore();
    const ok = await store.tokens.revoke(String((await readBody(req)).id || ''));
    if (!ok) throw bad('Connection not found', 404);
    return sendJson(res, 200, { ok: true });
  }
  if (route === 'proposals' && method === 'GET') {
    needStore();
    const all = store.proposals.all().slice().sort((a, b) => b.createdAt - a.createdAt);
    return sendJson(res, 200, {
      pending: all.filter((p) => p.status === 'pending').map(proposalMeta),
      recent: all.filter((p) => p.status !== 'pending').sort((a, b) => b.decidedAt - a.decidedAt).slice(0, 8).map(proposalMeta),
    });
  }
  if (route === 'proposal' && method === 'GET') {
    needStore();
    const p = store.proposals.get(String(url.searchParams.get('id') || ''));
    if (!p || p.status !== 'pending') throw bad('That proposal is not waiting for approval any more.', 404);
    const s = await proposalState(p);
    return sendJson(res, 200, { ...proposalMeta(p), current: s.current == null ? null : s.current, result: s.result || null, seen: s.seen || '', problem: s.problem || '' });
  }
  if (route === 'proposals/approve' && method === 'POST') {
    needStore();
    const b = await readBody(req);
    await approveProposal(String(b.id || ''), String(b.seen == null ? '' : b.seen));
    return sendJson(res, 200, { ok: true });
  }
  if (route === 'proposals/reject' && method === 'POST') {
    needStore();
    const p = await store.proposals.decide(String((await readBody(req)).id || ''), 'rejected');
    if (!p) throw bad('That proposal is not waiting for approval any more.', 404);
    return sendJson(res, 200, { ok: true });
  }
  throw bad('Not found', 404);
}

const oauthConfig = {
  publicUrl: PUBLIC_URL, cookieSecure: COOKIE_SECURE,
  googleClientId: process.env.GOOGLE_CLIENT_ID || '', googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
  googleAuthUrl: process.env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
  googleTokenUrl: process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
};
if (store && !PUBLIC_URL) console.error('WARNING: PUBLIC_URL is not set, so OAuth sign-in for AI apps is disabled (keys still work).');
const oauth = store && PUBLIC_URL ? require('./oauth').createOauth({
  store, bad, HttpError, send, sendJson, clientIp, isAuthed, cookieOf, readBody, csrfCheck, normalizeScope,
  sessionCookie: () => setCookie(makeToken(), SESSION_MS / 1000),
  listFolders: async () => (await walk()).filter((e) => e.t === 'd' && !e.p.includes('/')).map((e) => e.p),
  config: oauthConfig,
}) : null;
const mcp = store && require('./mcp').createMcp({ store, walk, search, guard, cleanRel, isMd, titleOf, MAX_NOTE, readBody, send, sendJson, clientIp, bad, HttpError, resourceMetadataUrl: oauth ? oauth.resourceMetadataUrl : '' });

const CORS_PATHS = /^\/(mcp(\/|$)|\.well-known\/|oauth\/(token|register)$|token$|register$)/;
function cors(req, res, pathname) {
  if (!CORS_PATHS.test(pathname)) return false;
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
  res.setHeader('Access-Control-Max-Age', '600');
  if (req.method === 'OPTIONS') { send(res, 204, ''); return true; }
  return false;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/healthz') return sendJson(res, 200, { ok: true });
    if (cors(req, res, url.pathname)) return;
    if (oauth && (await oauth.handle(req, res, url))) return;
    if (url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) { if (!mcp) throw bad('MCP is not set up on this server yet.', 503); return await mcp.handle(req, res, url); }
    if (url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') csrfCheck(req);
      return await api(req, res, url);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    return await serveStatic(req, res, url.pathname);
  } catch (e) {
    if (res.headersSent) return res.destroy();
    if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message, ...(e.extra || {}) });
    console.error(e);
    sendJson(res, 500, { error: 'Server error' });
  }
});
server.listen(PORT, HOST, () => console.log(`brain-web listening on ${HOST}:${PORT}, vault ${VAULT}`));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
