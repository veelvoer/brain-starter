'use strict';
// Sign-in and consent page shown when an AI app asks to connect to the brain.
(() => {
  const ctx = JSON.parse(document.getElementById('ctx').textContent);
  const root = document.getElementById('oauth');
  const pretty = (n) => n.replace(/^\d+[_\-\s]+/, '').replace(/^_+/, '').replace(/_+/g, ' ').replace(/^./, (c) => c.toUpperCase());

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'html') el.innerHTML = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return el;
  }
  const badge = (name) => h('div', { class: 'login-icon', html: icon(name) });
  const card = (...kids) => { root.replaceChildren(h('div', { class: 'o-card' }, ...kids)); };

  async function post(url, body) {
    const r = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'brain' }, body: JSON.stringify(body) });
    let j = null;
    try { j = await r.json(); } catch { /* no body */ }
    if (!r.ok) throw new Error((j && j.error) || 'Something went wrong. Try again.');
    return j;
  }

  function showError(message) {
    card(badge('triangle-alert'), h('h1', null, 'Could not connect'), h('p', { class: 'muted' }, message), h('a', { class: 'btn wide', href: '/' }, 'Open Brain'));
  }

  function intro(headline) {
    return [
      badge('plug'),
      h('h1', null, headline),
      h('p', { class: 'muted small' }, 'After you continue, you return to ', h('b', null, ctx.host), '. Only go on if you just started this from that app.'),
    ];
  }

  function showSignIn(message) {
    const err = h('p', { class: 'err', hidden: !message }, message || '');
    const pw = h('input', { type: 'password', name: 'password', placeholder: 'Password', autocomplete: 'current-password', 'aria-label': 'Password', required: true });
    const submit = h('button', { class: 'btn ' + (ctx.google ? '' : 'primary ') + 'wide' }, 'Sign in with password');
    const form = h('form', { class: 'o-form', hidden: ctx.google }, pw, submit);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      submit.disabled = true;
      try { await post('/api/login', { password: pw.value }); location.reload(); } catch (ex) { err.hidden = false; err.textContent = ex.message; submit.disabled = false; pw.select(); }
    });
    const parts = [...intro('Sign in to connect ' + ctx.client)];
    if (ctx.google) {
      parts.push(h('a', { class: 'btn primary wide', href: '/oauth/google/start?txn=' + encodeURIComponent(ctx.txn) }, 'Continue with Google'));
      parts.push(h('button', { class: 'linkish', type: 'button', onclick: (e) => { form.hidden = false; e.target.hidden = true; pw.focus(); } }, 'Use my password instead'));
    }
    parts.push(form, err);
    card(...parts);
    if (!ctx.google) pw.focus();
  }

  function showConsent() {
    const scope = new Set(ctx.preset && ctx.preset.scope ? ctx.preset.scope : []);
    let mode = ctx.preset && ctx.preset.mode ? ctx.preset.mode : 'propose';
    const err = h('p', { class: 'err', hidden: true });
    const scopeBox = h('div', { class: 'chips' });
    const modeBox = h('div', { class: 'chips' });
    const paintScope = () => scopeBox.replaceChildren(...[['*', 'Everything'], ...ctx.folders.map((f) => [f, pretty(f)])].map(([v, label]) => h('button', {
      type: 'button', class: 'chip' + (scope.has(v) ? ' on' : ''), 'aria-pressed': String(scope.has(v)),
      onclick: () => {
        if (v === '*') { const was = scope.has('*'); scope.clear(); if (!was) scope.add('*'); } else { scope.delete('*'); if (scope.has(v)) scope.delete(v); else scope.add(v); }
        err.hidden = true; paintScope();
      },
    }, label)));
    const paintMode = () => modeBox.replaceChildren(...[['read', 'Read only'], ['propose', 'Read + propose changes']].map(([v, label]) => h('button', {
      type: 'button', class: 'chip' + (mode === v ? ' on' : ''), 'aria-pressed': String(mode === v), onclick: () => { mode = v; paintMode(); },
    }, label)));
    paintScope(); paintMode();

    const allow = h('button', { class: 'btn primary' }, 'Allow');
    const deny = h('button', { class: 'btn', type: 'button' }, 'Deny');
    async function decide(ok) {
      if (ok && !scope.size) { err.hidden = false; err.textContent = 'Pick at least one folder, or Everything.'; return; }
      allow.disabled = deny.disabled = true;
      try {
        const r = await post('/oauth/decision', { txn: ctx.txn, allow: ok, scope: [...scope], mode });
        card(badge(ok ? 'circle-check' : 'circle-x'), h('h1', null, ok ? 'Connected' : 'Not connected'), h('p', { class: 'muted' }, 'Returning to ', h('b', null, ctx.host), '…'), h('a', { class: 'btn primary wide', href: r.redirect }, 'Continue'));
        location.assign(r.redirect);
      } catch (ex) { err.hidden = false; err.textContent = ex.message; allow.disabled = deny.disabled = false; }
    }
    allow.addEventListener('click', () => decide(true));
    deny.addEventListener('click', () => decide(false));

    card(
      ...intro(ctx.client + ' wants to use your brain'),
      ctx.preset && ctx.preset.existing ? h('p', { class: 'muted small' }, 'This app is already connected. Your earlier choices are filled in.') : null,
      h('div', { class: 'field' }, h('span', null, 'What can it see?'), scopeBox),
      h('div', { class: 'field' }, h('span', null, 'What may it do?'), modeBox, h('small', { class: 'muted' }, 'Changes it proposes wait in your Inbox until you approve them.')),
      err,
      h('div', { class: 'actions' }, deny, allow),
      h('p', { class: 'muted small' }, 'You can change or revoke this any time on the site under AI access.'),
    );
  }

  if (ctx.error) showError(ctx.error);
  else if (!ctx.signedIn) showSignIn();
  else showConsent();
})();
