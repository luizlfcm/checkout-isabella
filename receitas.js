/* Checkout 150 Receitas — cliente Mercado Pago seguro (campos alojados no SDK).
   Preços são apenas exibidos aqui: o servidor calcula os valores finais. */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const slug = location.pathname.split('/').filter(Boolean)[1] || '';
  const produto = ['essencial', 'premium'].includes(slug) ? `receitas_${slug}` : '';
  const query = new URLSearchParams(location.search);
  const brl = (v) => Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  const onlyDigits = (v) => String(v || '').replace(/\D/g, '');
  const escape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let cfg = null;
  let metodo = 'pix';
  let mp = null;
  let cardFields = null;
  let cardMounting = false;
  let bin = '';
  let paymentMethodId = '';
  let installments = {};
  let selected = new Set();
  let sending = false;
  let retryKey = '';
  let orderId = '';
  let pollTimer = null;
  let buyerEmail = '';
  let buyerPhone = '';
  let pixelInitialized = false;

  function fail(msg) { $('page-error').textContent = msg; $('page-error').hidden = false; $('loading').hidden = true; }
  function paymentError(msg) {
    $('payment-error').textContent = msg || '';
    $('payment-error').hidden = !msg;
    if (msg) $('payment-error').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  function visible(id) {
    ['checkout-form', 'pix-screen', 'pending-screen', 'success-screen'].forEach((x) => { $(x).hidden = x !== id; });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  function readCookie(name) {
    const m = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
    return m ? decodeURIComponent(m[1]) : '';
  }
  function attribution() {
    const data = {};
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'utm_id', 'src', 'sck', 'fbclid'].forEach((k) => {
      const v = query.get(k);
      if (v && v.length < 250) data[k] = v;
    });
    return data;
  }
  const atrib = attribution();
  function fbc() { return readCookie('_fbc') || (atrib.fbclid ? `fb.1.${Date.now()}.${atrib.fbclid}` : ''); }
  const eventId = (name) => `${name}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  function pixel(ev, value, id) {
    if (!cfg?.pixelId) return;
    const eid = id || eventId(ev.toLowerCase());
    if (window.fbq) try { window.fbq('track', ev, { currency: 'BRL', value, content_name: cfg.produto.nome }, { eventID: eid }); } catch { /* publicidade opcional */ }
    if (ev !== 'Purchase') {
      fetch('/api/evento', { method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true,
        body: JSON.stringify({ produto, evento: ev, id: eid, valor: value, url: location.href, fbp: readCookie('_fbp'), fbc: fbc(), email: buyerEmail, nome: $('buyer-name').value }) }).catch(() => {});
    }
  }
  function initPixel() {
    if (!cfg?.pixelId || pixelInitialized) return;
    pixelInitialized = true;
    const script = document.createElement('script'); script.async = true; script.src = 'https://connect.facebook.net/en_US/fbevents.js';
    window.fbq = window.fbq || function () { (window.fbq.q = window.fbq.q || []).push(arguments); };
    window.fbq('init', cfg.pixelId);
    document.head.appendChild(script);
    pixel('InitiateCheckout', total());
  }

  function basePrice() { return Number(cfg?.produto?.preco || 0); }
  function total() {
    const cents = Math.round(basePrice() * 100) + (cfg?.produto?.bumps || []).reduce((sum, b) => sum + (selected.has(b.id) ? Math.round(Number(b.preco) * 100) : 0), 0);
    return cents / 100;
  }
  function showSummary() {
    if (!cfg) return;
    const rows = [{ nome: cfg.produto.nome, preco: basePrice() }, ...(cfg.produto.bumps || []).filter((b) => selected.has(b.id)).map((b) => ({ nome: b.nome, preco: Number(b.preco) }))];
    $('summary-lines').innerHTML = rows.map((r) => `<div class="summary-line"><span>${escape(r.nome)}</span><span>${brl(r.preco)}</span></div>`).join('');
    $('summary-total').textContent = brl(total());
    const btn = $('buy-button');
    if (cfg.checkoutAtivo) {
      btn.disabled = sending;
      btn.textContent = sending ? 'Aguarde…' : (metodo === 'pix' ? `GERAR PIX · ${brl(total())}` : `PAGAR COM CARTÃO · ${brl(total())}`);
    } else { btn.disabled = true; btn.textContent = 'CHECKOUT EM CONFIGURAÇÃO'; }
    $('not-ready').hidden = !!cfg.checkoutAtivo;
  }
  function toggleBump(id) {
    if (selected.has(id)) selected.delete(id);
    else {
      if (id === 'combo_air_sobremesas') { selected.delete('airfryer_60'); selected.delete('sobremesas_60'); }
      else selected.delete('combo_air_sobremesas');
      selected.add(id);
    }
    for (const b of cfg.produto.bumps) {
      const el = document.querySelector(`[data-bump="${b.id}"]`);
      if (!el) continue;
      el.classList.toggle('active', selected.has(b.id));
      el.setAttribute('aria-pressed', String(selected.has(b.id)));
      const state = el.querySelector('.toggle-label');
      if (state) state.textContent = selected.has(b.id) ? '✓ Adicionado ao pedido' : 'Sim! Quero adicionar ao meu pedido';
    }
    showSummary();
    if (bin) loadInstallments();
  }
  function renderBumps() {
    const items = cfg.produto.bumps || [];
    if (!items.length) return;
    $('bumps-section').hidden = false;
    const capa = (b) => b.id === 'combo_air_sobremesas'
      ? '<span class="bump-covers bump-covers-duo" aria-hidden="true"><img src="/img/receitas/airfryer-60.webp" alt="" loading="lazy"><img src="/img/receitas/sobremesas-60.webp" alt="" loading="lazy"></span>'
      : `<span class="bump-covers"><img src="${escape(b.imagem)}" alt="Capa de ${escape(b.nome)}" loading="lazy"></span>`;
    $('bumps-list').innerHTML = items.map((b) => `<button class="bump ${b.id === 'combo_air_sobremesas' ? 'bump-combo' : ''}" type="button" data-bump="${escape(b.id)}" aria-pressed="false">
      <span class="bump-main">
        ${capa(b)}
        <span class="bump-content">${b.id === 'combo_air_sobremesas' ? '<span class="bump-tag">★ MELHOR COMBINAÇÃO · ECONOMIZE R$ 3,90</span>' : ''}<h3>${escape(b.nome)}</h3><p>${escape(b.desc)}</p><span class="bump-price-kicker">Adicione por apenas</span><strong class="bump-price">+ ${brl(b.preco)}</strong></span>
      </span>
      <span class="bump-select"><span class="bump-check" aria-hidden="true">✓</span><span class="toggle-label">Sim! Quero adicionar ao meu pedido</span></span>
    </button>`).join('');
    $('bumps-list').querySelectorAll('[data-bump]').forEach((el) => el.addEventListener('click', () => toggleBump(el.dataset.bump)));
  }

  function setMethod(next) {
    metodo = next;
    ['pix', 'card'].forEach((name) => {
      const el = $(`method-${name}`);
      el.classList.toggle('selected', name === metodo);
      el.setAttribute('aria-pressed', String(name === metodo));
    });
    $('pix-explanation').hidden = metodo !== 'pix';
    $('card-fields').hidden = metodo !== 'card';
    paymentError(''); showSummary();
    if (metodo === 'card') mountCardFields();
  }

  function sdkReady() {
    return new Promise((resolve) => {
      if (window.MercadoPago) return resolve(true);
      const start = Date.now();
      const id = setInterval(() => {
        if (window.MercadoPago || Date.now() - start > 12000) { clearInterval(id); resolve(!!window.MercadoPago); }
      }, 180);
    });
  }
  async function mountCardFields() {
    if (cardFields || cardMounting || !cfg.publicKey) return;
    cardMounting = true;
    const ready = await sdkReady();
    if (!ready) { cardMounting = false; paymentError('Não foi possível carregar os campos do cartão. Use Pix ou atualize a página.'); return; }
    if (cardFields) { cardMounting = false; return; }
    try {
      mp = new window.MercadoPago(cfg.publicKey, { locale: 'pt-BR' });
      const style = { color: '#162c3e', fontSize: '16px', placeholderColor: '#96a3b1' };
      cardFields = {
        number: mp.fields.create('cardNumber', { placeholder: '0000 0000 0000 0000', style }).mount('mp-number'),
        expiration: mp.fields.create('expirationDate', { placeholder: 'MM/AA', style }).mount('mp-expiry'),
        cvv: mp.fields.create('securityCode', { placeholder: '123', style }).mount('mp-cvv'),
      };
      cardFields.number.on('binChange', async (data) => {
        const next = data?.bin || '';
        if (next === bin) return;
        bin = next; paymentMethodId = ''; installments = {};
        $('card-installments').innerHTML = `<option value="1">1x de ${brl(total())}</option>`;
        if (!bin) return;
        try {
          const res = await mp.getPaymentMethods({ bin });
          if (bin === next) paymentMethodId = res?.results?.[0]?.id || '';
          await loadInstallments();
        } catch { paymentError('Não conseguimos identificar a bandeira. Confira o cartão.'); }
      });
    } catch { cardFields = null; paymentError('Os campos do cartão não carregaram. Atualize a página ou escolha Pix.'); }
    finally { cardMounting = false; }
  }
  async function loadInstallments() {
    if (!mp || !bin) return;
    try {
      const amount = total();
      const response = await mp.getInstallments({ amount: String(amount), bin, paymentTypeId: 'credit_card' });
      if (amount !== total()) return; // um bump foi alterado enquanto consultávamos
      const options = response?.[0]?.payer_costs || [];
      installments = Object.fromEntries(options.filter((c) => c.installments <= 3).map((c) => [c.installments, c]));
      $('card-installments').innerHTML = Object.values(installments).map((c) => `<option value="${c.installments}">${c.installments}x de ${brl(c.installment_amount)}${c.installments > 1 ? ` (total ${brl(c.total_amount)})` : ' à vista'}</option>`).join('') || `<option value="1">1x de ${brl(total())}</option>`;
      $('installment-note').textContent = 'As parcelas e os juros, quando houver, são informados pelo Mercado Pago.';
    } catch { $('card-installments').innerHTML = `<option value="1">1x de ${brl(total())}</option>`; }
  }

  function phoneMask(e) {
    const digits = onlyDigits(e.target.value).slice(0, 11);
    if (digits.length <= 2) e.target.value = digits;
    else if (digits.length <= 6) e.target.value = `(${digits.slice(0, 2)}) ${digits.slice(2)}`;
    else if (digits.length <= 10) e.target.value = `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
    else e.target.value = `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
  }
  function cpfMask(e) {
    const v = onlyDigits(e.target.value).slice(0, 11);
    e.target.value = v.replace(/(\d{3})(\d)/, '$1.$2').replace(/(\d{3})(\d)/, '$1.$2').replace(/(\d{3})(\d{1,2})$/, '$1-$2');
  }
  function validate() {
    const name = $('buyer-name').value.replace(/\s+/g, ' ').trim();
    const email = $('buyer-email').value.trim().toLowerCase();
    const number = onlyDigits($('buyer-phone').value);
    if (name.length < 3) { $('buyer-name').focus(); return 'Informe seu nome completo.'; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { $('buyer-email').focus(); return 'Confira o e-mail de entrega.'; }
    if (!/^\d{10,11}$/.test(number)) { $('buyer-phone').focus(); return 'Digite seu WhatsApp com DDD.'; }
    if (metodo === 'card' && (!cardFields || !paymentMethodId || !$('card-name').value.trim() || onlyDigits($('card-cpf').value).length !== 11)) {
      return 'Preencha os dados do cartão e o CPF do titular.';
    }
    buyerEmail = email; buyerPhone = number;
    return '';
  }
  function nextId() { return window.crypto?.randomUUID?.() || `00000000-0000-4000-8000-${Math.random().toString(16).slice(2).padEnd(12, '0')}`; }
  async function pay() {
    if (sending || !cfg?.checkoutAtivo) return;
    paymentError('');
    const err = validate(); if (err) { paymentError(err); return; }
    sending = true;
    retryKey ||= nextId();
    showSummary();
    const body = {
      produto, nome: $('buyer-name').value.trim(), email: buyerEmail, whatsapp: buyerPhone,
      metodo, bumps: [...selected], tentativa: retryKey,
      atrib, fbp: readCookie('_fbp'), fbc: fbc(),
    };
    try {
      if (metodo === 'card') {
        const tk = await mp.fields.createCardToken({ cardholderName: $('card-name').value.trim(), identificationType: 'CPF', identificationNumber: onlyDigits($('card-cpf').value) });
        body.card = { token: tk.id, payment_method_id: paymentMethodId, cpf: onlyDigits($('card-cpf').value), installments: Number($('card-installments').value) || 1 };
      }
      const response = await fetch('/api/pagar', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await response.json();
      if (!response.ok) { retryKey = ''; paymentError(data.error || 'Não foi possível concluir. Confira os dados e tente novamente.'); return; }
      orderId = data.id; retryKey = '';
      pixel('AddPaymentInfo', total());
      if (data.status === 'aprovado') { succeed(); return; }
      if (data.pix) {
        $('pix-amount').textContent = brl(data.valor);
        $('pix-copy').value = data.pix.copiaECola || '';
        $('pix-qr').src = `data:image/png;base64,${data.pix.qrBase64 || ''}`;
        visible('pix-screen');
      } else { visible('pending-screen'); }
      startPolling();
    } catch (e) {
      // Em falha de rede, preserva a chave para retry idempotente.
      paymentError(metodo === 'card' ? 'Não foi possível validar o cartão. Confira os dados ou tente Pix.' : 'Conexão instável. Tente novamente sem fechar a página.');
    } finally { sending = false; showSummary(); }
  }
  function startPolling() {
    clearInterval(pollTimer);
    const started = Date.now();
    pollTimer = setInterval(async () => {
      if (!orderId || Date.now() - started > 2 * 60 * 60 * 1000) { clearInterval(pollTimer); return; }
      try {
        const r = await fetch(`/api/status?id=${encodeURIComponent(orderId)}`, { cache: 'no-store' });
        const data = await r.json();
        if (data.status === 'aprovado') { clearInterval(pollTimer); succeed(); }
        else if (data.status === 'falhou') { clearInterval(pollTimer); visible('checkout-form'); paymentError('Pagamento não concluído. Você pode tentar novamente.'); }
      } catch { /* aguardar conexão */ }
    }, 4500);
  }
  function succeed() {
    if (orderId) pixel('Purchase', total(), `purchase_${orderId}`);
    $('success-email').textContent = `E-mail: ${buyerEmail}`;
    $('success-phone').textContent = `WhatsApp: ${$('buyer-phone').value}`;
    visible('success-screen');
  }
  async function copyPix() {
    const value = $('pix-copy').value;
    if (!value) return;
    try { await navigator.clipboard.writeText(value); $('copy-pix').textContent = '✓ Código copiado!'; }
    catch { $('pix-copy').focus(); $('pix-copy').select(); $('copy-pix').textContent = 'Selecione o código e copie'; }
  }

  async function init() {
    if (!produto) { fail('Este link não corresponde a um plano. Volte à página de vendas e escolha sua oferta.'); return; }
    try {
      const response = await fetch(`/api/config?p=${encodeURIComponent(produto)}`, { cache: 'no-store' });
      if (!response.ok) throw new Error('Configuração não encontrada');
      cfg = await response.json();
    } catch { fail('Não conseguimos preparar o checkout. Tente novamente mais tarde.'); return; }
    $('loading').hidden = true; $('checkout').hidden = false;
    $('plan-chip').textContent = slug.toUpperCase();
    $('order-title').textContent = cfg.produto.nome;
    $('product-price').textContent = brl(basePrice());
    $('inclusions').innerHTML = (cfg.produto.inclui || []).map((t) => `<span class="inc-item">${escape(t)}</span>`).join('');
    document.title = `${cfg.produto.nome} · Finalizar compra`;
    $('buyer-email').value = (query.get('email') || '').slice(0, 120);
    $('buyer-name').value = (query.get('nome') || '').slice(0, 65);
    $('buyer-phone').value = (query.get('whatsapp') || '').replace(/\D/g, '').slice(0, 11);
    renderBumps(); showSummary(); initPixel();
    $('method-pix').addEventListener('click', () => setMethod('pix'));
    $('method-card').addEventListener('click', () => setMethod('card'));
    $('buyer-phone').addEventListener('input', phoneMask);
    $('card-cpf').addEventListener('input', cpfMask);
    $('buy-button').addEventListener('click', pay);
    $('copy-pix').addEventListener('click', copyPix);
    $('back-payment').addEventListener('click', () => visible('checkout-form'));
    $('back-pending').addEventListener('click', () => visible('checkout-form'));
  }
  init();
})();
