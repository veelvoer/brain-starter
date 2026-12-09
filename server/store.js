'use strict';
// Connections (keys and OAuth sign-ins), change proposals, OAuth clients and sessions.
// JSON on disk, outside the vault. Only hashes of secrets are stored.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const newId = () => crypto.randomBytes(6).toString('hex');
const KEEP_DECIDED = 100;
const MAX_CLIENTS = 300;
const MAX_REFRESH_PER_GRANT = 10;
const REFRESH_MS = 90 * 24 * 3600 * 1000;

function createStore(dir, { accessTtlMs = 3600 * 1000 } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'state.json');
  let state = { tokens: [], proposals: [], clients: [], sessions: [], prefs: {} };
  try { state = { ...state, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch (e) { if (e.code !== 'ENOENT') throw e; }

  let chain = Promise.resolve();
  const persist = () => {
    chain = chain.then(async () => {
      const tmp = file + '.tmp';
      await fsp.writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
      await fsp.rename(tmp, file);
    }).catch((e) => console.error('state write failed', e));
    return chain;
  };

  const publicToken = (t) => ({ id: t.id, kind: t.kind || 'key', name: t.name, scope: t.scope, mode: t.mode, createdAt: t.createdAt, lastUsed: t.lastUsed || null, expiresAt: t.expiresAt || null });
  const dropSessions = (grantId) => { state.sessions = state.sessions.filter((s) => s.grantId !== grantId); };

  const tokens = {
    list: () => state.tokens.map(publicToken),
    get: (id) => state.tokens.find((t) => t.id === id) || null,
    find(raw) {
      if (typeof raw !== 'string' || raw.length < 20 || raw.length > 200) return null;
      const h = sha256(raw);
      const want = Buffer.from(h);
      let hit = null;
      for (const t of state.tokens) {
        if (!t.hash) continue;
        const got = Buffer.from(t.hash);
        if (got.length === want.length && crypto.timingSafeEqual(got, want)) hit = t;
      }
      if (!hit) {
        const s = state.sessions.find((x) => x.type === 'access' && x.hash === h);
        if (s && s.expiresAt > Date.now()) hit = state.tokens.find((t) => t.id === s.grantId) || null;
      }
      if (!hit || (hit.expiresAt && hit.expiresAt < Date.now())) return null;
      return hit;
    },
    async create({ name, scope, mode, expiresAt }) {
      const raw = 'bw_' + crypto.randomBytes(32).toString('base64url');
      const rec = { id: newId(), kind: 'key', name, hash: sha256(raw), scope, mode, createdAt: Date.now(), lastUsed: null, expiresAt: expiresAt || null };
      state.tokens.push(rec);
      await persist();
      return { token: raw, connection: publicToken(rec) };
    },
    async update(id, patch) {
      const t = state.tokens.find((x) => x.id === id);
      if (!t) return null;
      if (patch.name != null && t.kind !== 'oauth') t.name = patch.name;
      if (patch.scope) t.scope = patch.scope;
      if (patch.mode) t.mode = patch.mode;
      await persist();
      return publicToken(t);
    },
    async revoke(id) {
      const i = state.tokens.findIndex((t) => t.id === id);
      if (i < 0) return false;
      state.tokens.splice(i, 1);
      dropSessions(id);
      await persist();
      return true;
    },
    touch(t) {
      const now = Date.now();
      if (!t.lastUsed || now - t.lastUsed > 60000) { t.lastUsed = now; persist(); }
    },
  };

  const clients = {
    get: (id) => state.clients.find((c) => c.id === id) || null,
    async register({ name, redirectUris }) {
      if (state.clients.length >= MAX_CLIENTS) {
        const used = new Set(state.tokens.map((t) => t.clientId).filter(Boolean));
        const idle = state.clients.filter((c) => !used.has(c.id)).sort((a, b) => a.createdAt - b.createdAt);
        if (!idle.length) return null;
        const drop = new Set(idle.slice(0, 50).map((c) => c.id));
        state.clients = state.clients.filter((c) => !drop.has(c.id));
      }
      const rec = { id: 'c_' + crypto.randomBytes(12).toString('base64url'), name, redirectUris, createdAt: Date.now() };
      state.clients.push(rec);
      await persist();
      return rec;
    },
  };

  const grants = {
    forClient: (clientId) => state.tokens.find((t) => t.kind === 'oauth' && t.clientId === clientId) || null,
    async upsert({ clientId, name, scope, mode }) {
      let g = grants.forClient(clientId);
      if (g) { g.scope = scope; g.mode = mode; g.name = name; }
      else {
        g = { id: newId(), kind: 'oauth', clientId, name, hash: null, scope, mode, createdAt: Date.now(), lastUsed: null, expiresAt: null };
        state.tokens.push(g);
      }
      await persist();
      return g;
    },
  };

  const sessions = {
    async issue(grantId, clientId) {
      const now = Date.now();
      state.sessions = state.sessions.filter((s) => (s.type === 'access' ? s.expiresAt > now : s.expiresAt > now && !(s.used && now - s.usedAt > 30 * 86400000)));
      const refreshes = state.sessions.filter((s) => s.type === 'refresh' && s.grantId === grantId && !s.used).sort((a, b) => a.createdAt - b.createdAt);
      const evict = new Set(refreshes.slice(0, Math.max(0, refreshes.length - (MAX_REFRESH_PER_GRANT - 1))));
      if (evict.size) state.sessions = state.sessions.filter((s) => !evict.has(s));
      const access = 'bw_' + crypto.randomBytes(32).toString('base64url');
      const refresh = 'bwr_' + crypto.randomBytes(32).toString('base64url');
      state.sessions.push({ type: 'access', hash: sha256(access), grantId, clientId, createdAt: now, expiresAt: now + accessTtlMs });
      state.sessions.push({ type: 'refresh', hash: sha256(refresh), grantId, clientId, createdAt: now, expiresAt: now + REFRESH_MS, used: false, usedAt: null });
      await persist();
      return { access, refresh, expiresIn: Math.floor(accessTtlMs / 1000) };
    },
    async rotate(rawRefresh, clientId) {
      if (typeof rawRefresh !== 'string' || rawRefresh.length < 20 || rawRefresh.length > 200) return { error: 'invalid_grant' };
      const h = sha256(rawRefresh);
      const s = state.sessions.find((x) => x.type === 'refresh' && x.hash === h);
      if (!s || s.clientId !== clientId || s.expiresAt < Date.now()) return { error: 'invalid_grant' };
      if (s.used) {
        if (!s.usedAt || Date.now() - s.usedAt > 10000) { dropSessions(s.grantId); await persist(); }
        return { error: 'invalid_grant' };
      }
      if (!state.tokens.some((t) => t.id === s.grantId)) return { error: 'invalid_grant' };
      s.used = true; s.usedAt = Date.now();
      return { ok: true, ...(await sessions.issue(s.grantId, clientId)), grantId: s.grantId };
    },
    async dropFor(grantId) { dropSessions(grantId); await persist(); },
  };

  const prefs = {
    get: (k) => state.prefs[k],
    async set(k, v) { state.prefs[k] = v; await persist(); },
  };

  const prune = () => {
    const decided = state.proposals.filter((p) => p.status !== 'pending').sort((a, b) => b.decidedAt - a.decidedAt);
    const drop = new Set(decided.slice(KEEP_DECIDED).map((p) => p.id));
    if (drop.size) state.proposals = state.proposals.filter((p) => !drop.has(p.id));
  };

  const proposals = {
    all: () => state.proposals,
    get: (id) => state.proposals.find((p) => p.id === id) || null,
    pending: () => state.proposals.filter((p) => p.status === 'pending'),
    pendingCount: () => state.proposals.reduce((n, p) => n + (p.status === 'pending' ? 1 : 0), 0),
    pendingFor: (tokenId) => state.proposals.filter((p) => p.status === 'pending' && p.tokenId === tokenId),
    async add(p) {
      const rec = { id: newId(), status: 'pending', createdAt: Date.now(), decidedAt: null, ...p };
      if (rec.op !== 'append') {
        state.proposals = state.proposals.filter((o) => !(o.status === 'pending' && o.tokenId === rec.tokenId && o.path === rec.path && o.op !== 'append'));
      }
      state.proposals.push(rec);
      await persist();
      return rec;
    },
    async decide(id, status, extra = {}) {
      const p = proposals.get(id);
      if (!p || p.status !== 'pending') return null;
      Object.assign(p, { status, decidedAt: Date.now(), content: '' }, extra);
      prune();
      await persist();
      return p;
    },
    countSince: (tokenId, ms) => state.proposals.filter((p) => p.tokenId === tokenId && p.createdAt > Date.now() - ms).length,
  };

  return { tokens, proposals, clients, grants, sessions, prefs };
}

module.exports = { createStore };
