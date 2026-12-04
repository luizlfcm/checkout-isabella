/* PULSO · Consentimento de mensuração não essencial.
 * Opt-in independente do checkout. Compartilhado entre os dois subdomínios oficiais. */
(() => {
  'use strict';
  const KEY = 'pulso_ads';
  const DOMAIN = location.hostname === 'isabellabianchi.com.br' ||
    location.hostname.endsWith('.isabellabianchi.com.br') ? '; Domain=.isabellabianchi.com.br' : '';
  const COOKIE_RE = /(?:^|;\s*)pulso_ads=(sim|nao)(?:;|$)/;
  function get() {
    const cookie = document.cookie.match(COOKIE_RE);
    if (cookie) return cookie[1];
    try { const v = localStorage.getItem(KEY); return v === 'sim' || v === 'nao' ? v : null; }
    catch { return null; }
  }
  let choice = get();
  const consent = {
    allowed: () => choice === 'sim',
    status: () => choice,
    open: () => show(true),
  };
  window.PulsoConsent = consent;
  function set(value) {
    const previous = choice;
    choice = value;
    const maxAge = 180 * 24 * 60 * 60;
    document.cookie = KEY + '=' + value + '; Max-Age=' + maxAge + '; Path=/; SameSite=Lax; Secure' + DOMAIN;
    try { localStorage.setItem(KEY, value); } catch { /* navegador privado */ }
    const box = document.getElementById('pulso-privacy-choice');
    if (box) box.remove();
    window.dispatchEvent(new CustomEvent('pulso:consent', { detail: { allowed: value === 'sim' } }));
    // Se os cookies publicitários já estavam em uso, reiniciar sem carregar o Pixel.
    if (previous === 'sim' && value === 'nao') {
      try {
        if (typeof window.fbq === 'function') window.fbq('consent', 'revoke');
        document.cookie = '_fbp=; Max-Age=0; Path=/' + DOMAIN;
        document.cookie = '_fbc=; Max-Age=0; Path=/' + DOMAIN;
      } catch { /* nenhuma ação sobre a compra */ }
      location.reload();
    }
  }
  function show(force = false) {
    if (!force && choice !== null) return;
    if (document.getElementById('pulso-privacy-choice')) return;
    const root = document.createElement('div');
    root.id = 'pulso-privacy-choice';
    root.className = 'pulso-privacy-choice';
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'Preferências de privacidade');
    root.innerHTML = '<div class="pulso-privacy-copy"><strong>Sua privacidade importa</strong>' +
      '<span>Usamos cookies necessários para o site funcionar e, com sua escolha, tecnologias de anúncios para medir resultados. ' +
      '<a href="https://receitas.isabellabianchi.com.br/privacidade.html" target="_blank" rel="noopener noreferrer">Saiba mais</a>.</span></div>' +
      '<div class="pulso-privacy-actions"><button type="button" data-privacy="nao">Só necessários</button>' +
      '<button type="button" data-privacy="sim">Aceitar publicidade</button></div>';
    root.querySelector('[data-privacy="nao"]').addEventListener('click', () => set('nao'));
    root.querySelector('[data-privacy="sim"]').addEventListener('click', () => set('sim'));
    document.body.appendChild(root);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => show(), { once: true });
  else show();
})();