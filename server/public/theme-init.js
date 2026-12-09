try {
  var t = JSON.parse(localStorage.getItem('bw.theme') || '"system"');
  if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
} catch (e) { /* ignore */ }
