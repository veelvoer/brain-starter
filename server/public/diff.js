'use strict';
// Line diff for the approval screen. Returns rows: {t: ' ' | '+' | '-' | '…', s, n?}
(function () {
  function lcsRows(a, b) {
    const n = a.length, m = b.length, w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] = a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    const out = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) { out.push({ t: ' ', s: a[i] }); i++; j++; }
      else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) out.push({ t: '-', s: a[i++] });
      else out.push({ t: '+', s: b[j++] });
    }
    while (i < n) out.push({ t: '-', s: a[i++] });
    while (j < m) out.push({ t: '+', s: b[j++] });
    return out;
  }

  function diff(oldText, newText, context = 3) {
    const a = oldText == null ? [] : oldText.split('\n');
    const b = newText.split('\n');
    let pre = 0;
    while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
    let suf = 0;
    while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
    const midA = a.slice(pre, a.length - suf), midB = b.slice(pre, b.length - suf);
    const mid = midA.length * midB.length > 4e6
      ? midA.map((s) => ({ t: '-', s })).concat(midB.map((s) => ({ t: '+', s })))
      : lcsRows(midA, midB);
    const rows = a.slice(0, pre).map((s) => ({ t: ' ', s })).concat(mid, a.slice(a.length - suf).map((s) => ({ t: ' ', s })));
    let ln = 0;
    for (const r of rows) { if (r.t !== '-') r.n = ++ln; }

    const keep = new Array(rows.length).fill(false);
    rows.forEach((r, i) => {
      if (r.t === ' ') return;
      for (let k = Math.max(0, i - context); k <= Math.min(rows.length - 1, i + context); k++) keep[k] = true;
    });
    const out = [];
    let run = [];
    const flush = () => {
      if (run.length > 2) out.push({ t: '…', s: `${run.length} unchanged lines` });
      else out.push(...run);
      run = [];
    };
    rows.forEach((r, i) => {
      if (keep[i] || oldText == null) { flush(); out.push(r); } else run.push(r);
    });
    flush();
    const added = rows.filter((r) => r.t === '+').length, removed = rows.filter((r) => r.t === '-').length;
    return { rows: out, added, removed };
  }
  window.Diff = { diff };
})();
