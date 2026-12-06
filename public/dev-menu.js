// Puts the Page Builder at the top of the ☰ menu, but only for devs and admins.
// The server decides (/api/builder/me); everyone else never sees the link (and the builder itself
// refuses them anyway). Checked on load and each time the menu opens, so signing in/out updates it.
(() => {
  'use strict';
  const section = document.getElementById('dev-menu-section');
  const menuBtn = document.getElementById('menu-btn');
  if (!section) return;
  let lastToken = null;
  async function check() {
    const token = localStorage.getItem('valk-account-token') || localStorage.getItem('valk-admin-key') || '';
    if (token === lastToken) return;
    lastToken = token;
    if (!token) { section.classList.add('hidden'); return; }
    try {
      const me = await fetch('/api/builder/me', { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.json());
      section.classList.toggle('hidden', !me.allowed);
    } catch {
      lastToken = null; // try again next time the menu opens
    }
  }
  check();
  if (menuBtn) menuBtn.addEventListener('click', check);
  window.addEventListener('storage', (e) => { if (e.key === 'valk-account-token' || e.key === 'valk-admin-key') check(); });
})();
