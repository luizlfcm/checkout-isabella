/* Checkout 150 Receitas — cliente Mercado Pago seguro (campos alojados no SDK).
   Preços são apenas exibidos aqui: o servidor calcula os valores finais. */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const slug = location.pathname.split('/').filter(Boolean)[1] || '';
  const produto = ['essencial', 'premium'].includes(slug) ? `receitas_${slug}` : '';
  const query = new URLSearchParams(location.search);
  const retomar = new URLSearchParams(location.hash.slice(1)).get('pedido');
  // Links de recuperação incluem e-mail e cupom pessoal. Guardar a oferta apenas
  // nesta aba, remover dados privados da barra de endereços antes do Meta Pixel
  // e preservar o cupom se o comprador recarregar a página.
  const offerStorageKey = 'pulso_recuperacao:' + location.pathname;
  let savedOffer = null;
  try {
    const fromPV = document.referrer && new URL(document.referrer).hostname === 'receitas.isabellabianchi.com.br';
    if (query.get('cupom') && query.get('email')) {
      savedOffer = { cupom: query.get('cupom'), email: query.get('email'), salvoEm: Date.now() };
      sessionStorage.setItem(offerStorageKey, JSON.stringify(savedOffer));
    } else if (fromPV) {
      sessionStorage.removeItem(offerStorageKey);
    } else {
      const previous = JSON.parse(sessionStorage.getItem(offerStorageKey) || 'null');
      if (previous && Date.now() - Number(previous.salvoEm) < 72 * 60 * 60 * 1000) savedOffer = previous;
    }
  } catch { /* a compra continua mesmo quando o navegador bloqueia storage */ }
  const cupomLink = String(query.get('cupom') || savedOffer?.cupom || '').slice(0, 700);
  const emailLink = String(query.get('email') || savedOffer?.email || '').trim().toLowerCase().slice(0, 120);
  if (['cupom', 'email', 'nome', 'whatsapp'].some((key) => query.has(key))) {
    const publica = new URLSearchParams(query);
    ['cupom', 'email', 'nome', 'whatsapp'].forEach((key) => publica.delete(key));
    try { history.replaceState(history.state, '', location.pathname + (publica.toString() ? '?' + publica.toString() : '') + location.hash); }
    catch { /* se falhar, os eventos enviados ao servidor usam URL sem query */ }
  }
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
  let installmentRequest = 0;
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
    if (location.hostname!=='pagamento.isabellabianchi.com.br' || !cfg?.pixelId || !window.PulsoConsent?.allowed()) return;
    const eid = id || eventId(ev.toLowerCase());
    if (window.fbq) try { window.fbq('track', ev, { currency: 'BRL', value, content_name: cfg.produto.nome }, { eventID: eid }); } catch { /* publicidade opcional */ }
    if (ev !== 'Purchase') {
      fetch('/api/evento', { method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true,
        body: JSON.stringify({ produto, evento: ev, id: eid, valor: value, url: location.origin + location.pathname, fbp: readCookie('_fbp'), fbc: fbc(), email: buyerEmail, nome: $('buyer-name').value, metaAdsAllowed: true, metaConsentimento: window.PulsoConsent?.status()==='sim' }) }).catch(() => {});
    }
  }
  function initPixel() {
    if (location.hostname!=='pagamento.isabellabianchi.com.br' || !cfg?.pixelId || pixelInitialized || !window.PulsoConsent?.allowed()) return;
    pixelInitialized = true;
    // Inicialização oficial do Meta Pixel para conservar eventos em fila até o SDK carregar.
    !function (f, b, e, v, n, t, s) {
      if (f.fbq) return;
      n = f.fbq = function () { n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments); };
      if (!f._fbq) f._fbq = n;
      n.push = n;
      n.loaded = true;
      n.version = '2.0';
      n.queue = [];
      t = b.createElement(e);
      t.async = true;
      t.src = v;
      s = b.getElementsByTagName(e)[0];
      s.parentNode.insertBefore(t, s);
    }(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js');
    window.fbq('init', cfg.pixelId);
    pixel('PageView', total());
    // Checkout desativado não representa uma intenção de compra apta a ser concluída.
    if (cfg.checkoutAtivo) pixel('InitiateCheckout', total());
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
    const custo = metodo === 'card' ? installments[Number($('card-installments').value)] : null;
    const totalCartao = custo ? Number(custo.total_amount) : total();
    const comJuros = custo && totalCartao > total() + 0.009;
    $('summary-total-label').textContent = custo ? (comJuros ? 'Total no cartão (com juros)' : 'Total no cartão') : 'Total a pagar';
    $('summary-total').textContent = brl(totalCartao);
    $('summary-installments').hidden = !custo;
    if (custo) {
      const juros = Math.max(0, Math.round((totalCartao - total()) * 100) / 100);
      $('summary-installments').textContent = `${custo.installments}x de ${brl(custo.installment_amount)} · ${comJuros ? 'Juros: ' + brl(juros) : 'Sem juros'}`;
      $('installment-note').textContent = comJuros
        ? `Parcelamento com juros: total ${brl(totalCartao)} (juros de ${brl(juros)}), conforme Mercado Pago.`
        : 'Parcelamento sem juros para esta opção, conforme consulta do Mercado Pago.';
    }
    const btn = $('buy-button');
    if (cfg.checkoutAtivo) {
      btn.disabled = sending || (metodo === 'card' && (!paymentMethodId || !custo));
      btn.textContent = sending ? 'Aguarde…' : (metodo === 'pix' ? `GERAR PIX · ${brl(total())}` : `PAGAR COM CARTÃO · ${brl(totalCartao)}`);
    } else { btn.disabled = true; btn.textContent = 'CHECKOUT EM CONFIGURAÇÃO'; }
    $('not-ready').hidden = !!cfg.checkoutAtivo;
  }
  function toggleBump(id) {
    if (selected.has(id)) selected.delete(id);
    else selected.add(id);
    for (const b of cfg.produto.bumps) {
      const el = document.querySelector(`[data-bump="${b.id}"]`);
      if (!el) continue;
      el.classList.toggle('active', selected.has(b.id));
      el.setAttribute('aria-pressed', String(selected.has(b.id)));
      const state = el.querySelector('.toggle-label');
      if (state) {
        state.textContent = selected.has(b.id) ? '✓ Adicionado ao pedido' : (b.cta || 'Quero adicionar ao pedido');
      }
    }
    showSummary();
    if (bin) loadInstallments();
  }
  function renderBumps() {
    const items = cfg.produto.bumps || [];
    if (!items.length) return;
    $('bumps-section').hidden = false;
    const capa = (b) => `<span class="bump-covers"><img src="${escape(b.imagem)}" alt="Capa de ${escape(b.nome)}" loading="lazy"></span>`;
    $('bumps-list').innerHTML = items.map((b) => `<button class="bump" type="button" data-bump="${escape(b.id)}" aria-pressed="false">
      <span class="bump-main">
        ${capa(b)}
        <span class="bump-content"><h3>${escape(b.nome)}</h3><p>${escape(b.desc)}</p><span class="bump-price-kicker">Adicione por apenas</span><strong class="bump-price">+ ${brl(b.preco)}</strong></span>
      </span>
      <span class="bump-select"><span class="bump-check" aria-hidden="true">✓</span><span class="toggle-label">${escape(b.cta || 'Quero adicionar ao pedido')}</span></span>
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

  // Pix não depende do SDK de cartão. Carrega apenas quando o cliente escolhe cartão.
  let sdkPromise = null;
  function sdkReady() {
    if (window.MercadoPago) return Promise.resolve(true);
    if (sdkPromise) return sdkPromise;
    sdkPromise = new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = 'https://sdk.mercadopago.com/js/v2';
      script.async = true;
      let finished = false;
      const finish = (ready) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (!ready) { script.remove(); sdkPromise = null; }
        resolve(ready);
      };
      const timer = setTimeout(() => finish(false), 12000);
      script.onload = () => finish(!!window.MercadoPago);
      script.onerror = () => finish(false);
      document.head.appendChild(script);
    });
    return sdkPromise;
  }
  async function mountCardFields() {
    if (cardFields || cardMounting || !cfg.publicKey) return;
    cardMounting = true;
    const ready = await sdkReady();
    if (!ready) { cardMounting = false; if (metodo === 'card') paymentError('Não foi possível carregar os campos do cartão. Use Pix ou selecione cartão novamente para tentar.'); return; }
    if (cardFields || metodo !== 'card') { cardMounting = false; return; }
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
        installmentRequest++;
        $('card-installments').disabled = true;
        $('card-installments').innerHTML = '<option value="">Digite o cartão para consultar as parcelas</option>';
        $('installment-note').textContent = 'Parcelas e juros calculados pelo Mercado Pago para seu cartão.';
        showSummary();
        if (!bin) return;
        try {
          const res = await mp.getPaymentMethods({ bin });
          if (bin !== next) return;
          // Selecionar explicitamente cartão de crédito, evitando a opção de débito para o mesmo BIN.
          paymentMethodId = (res?.results || []).find((m) => m.payment_type_id === 'credit_card')?.id || '';
          if (!paymentMethodId) throw new Error('BIN não habilitado para crédito');
          await loadInstallments();
        } catch { paymentError('Não conseguimos identificar a bandeira. Confira o cartão.'); }
      });
    } catch { cardFields = null; paymentError('Os campos do cartão não carregaram. Atualize a página ou escolha Pix.'); }
    finally { cardMounting = false; }
  }
  async function loadInstallments() {
    if (!mp || !bin) return;
    const seq = ++installmentRequest;
    const binAtual = bin;
    const amount = total();
    const campo = $('card-installments');
    const anterior = campo.value;
    installments = {};
    campo.disabled = true;
    campo.innerHTML = '<option value="">Consultando parcelas...</option>';
    $('installment-note').textContent = 'Consultando parcelas e juros diretamente no Mercado Pago...';
    $('retry-installments').hidden = true;
    showSummary();
    try {
      const response = await mp.getInstallments({ amount: amount.toFixed(2), bin: binAtual, locale: 'pt-BR' });
      if (seq !== installmentRequest || binAtual !== bin || amount !== total()) return;
      // A bandeira e o valor determinam as condições. Nunca inventar juros ou parcelas.
      const quote = (Array.isArray(response) ? response : []).find((item) =>
        item.payment_method_id === paymentMethodId || item.payment_type_id === 'credit_card') || response?.[0];
      const max = Math.max(1, Math.min(3, Number(cfg?.maxParcelas) || 3));
      const options = (quote?.payer_costs || []).filter((c) =>
        Number.isInteger(c.installments) && c.installments >= 1 && c.installments <= max &&
        Number.isFinite(Number(c.installment_amount)) && Number(c.installment_amount) > 0 &&
        Number.isFinite(Number(c.total_amount)) && Number(c.total_amount) >= amount - 0.01)
        .sort((a, b) => a.installments - b.installments);
      installments = Object.fromEntries(options.map((c) => [c.installments, c]));
      if (!options.length) throw new Error('Sem condições de parcelamento retornadas pelo Mercado Pago');
      campo.innerHTML = options.map((c) => {
        const comJuros = Number(c.total_amount) > amount + 0.009;
        const detalhe = c.installments === 1 ? 'à vista'
          : comJuros ? 'com juros' : 'sem juros';
        return `<option value="${c.installments}">${c.installments}x de ${brl(c.installment_amount)} · ${detalhe} · total ${brl(c.total_amount)}</option>`;
      }).join('');
      campo.value = installments[Number(anterior)] ? anterior : String(options[0].installments);
      campo.disabled = false;
      $('retry-installments').hidden = true;
      showSummary();
    } catch {
      if (seq !== installmentRequest || binAtual !== bin) return;
      installments = {};
      campo.disabled = true;
      campo.innerHTML = '<option value="">Não foi possível consultar as parcelas</option>';
      $('installment-note').textContent = 'Não foi possível consultar as opções reais do cartão. Confira os dados ou tente novamente; você também pode pagar por Pix.';
      $('retry-installments').hidden = false;
      showSummary();
    }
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
  function syncWhatsApp() {
    const autorizado = $('rec-wa-optin').checked;
    $('buyer-phone-fields').hidden = !autorizado;
    $('buyer-phone').disabled = !autorizado;
    $('buyer-phone').required = autorizado;
    if (!autorizado) $('buyer-phone').value = '';
  }
  function validate() {
    const name = $('buyer-name').value.replace(/\s+/g, ' ').trim();
    const email = $('buyer-email').value.trim().toLowerCase();
    const number = $('rec-wa-optin').checked ? onlyDigits($('buyer-phone').value) : '';
    if (name.length < 3) { $('buyer-name').focus(); return 'Informe seu nome completo.'; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { $('buyer-email').focus(); return 'Confira o e-mail de entrega.'; }
    if ($('rec-wa-optin').checked && !/^\d{10,11}$/.test(number)) { $('buyer-phone').focus(); return 'Digite seu WhatsApp com DDD.'; }
    if (metodo === 'card' && (!cardFields || !paymentMethodId || !$('card-name').value.trim() || onlyDigits($('card-cpf').value).length !== 11)) {
      return 'Preencha os dados do cartão e o CPF do titular.';
    }
    if (metodo === 'card' && !installments[Number($('card-installments').value)]) {
      return 'Consulte e escolha um parcelamento válido antes de pagar.';
    }
    if (cfg?.cupomAtivo && email !== emailLink) return 'Este desconto é exclusivo do e-mail que recebeu a oferta. Use o e-mail original ou abra o checkout sem cupom.';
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
      whatsappAutorizado: $('rec-wa-optin').checked,
      whatsappRecuperacaoAutorizado: $('rec-wa-optin').checked,
      ...(cfg.cupomAtivo ? { cupom: cupomLink } : {}),
      metodo, bumps: [...selected], tentativa: retryKey,
      metaAdsAllowed: window.PulsoConsent?.allowed() === true, metaConsentimento: window.PulsoConsent?.status()==='sim',
      atrib, fbp: window.PulsoConsent?.allowed() ? readCookie('_fbp') : '',
      fbc: window.PulsoConsent?.allowed() ? fbc() : '',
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
      if (data.status === 'aprovado') { orderId = data.id || orderId; succeed(data); return; }
      if (data.pix) {
        exibirPix(data);
      } else { visible('pending-screen'); }
      startPolling();
    } catch (e) {
      // Em falha de rede, preserva a chave para retry idempotente.
      paymentError(metodo === 'card' ? 'Não foi possível validar o cartão. Confira os dados ou tente Pix.' : 'Conexão instável. Tente novamente sem fechar a página.');
    } finally { sending = false; showSummary(); }
  }
  function exibirPix(data) {
    $('pix-amount').textContent = brl(data.valor);
    $('pix-copy').value = data.pix.copiaECola || '';
    const qr = $('pix-qr');
    qr.hidden = !data.pix.qrBase64;
    if (data.pix.qrBase64) qr.src = `data:image/png;base64,${data.pix.qrBase64}`;
    if (data.referencia) {
      $('pix-referencia').textContent = 'Pedido ' + data.referencia;
      $('pix-referencia').hidden = false;
    }
    visible('pix-screen');
  }

  function falhaRetomada(mensagem) {
    $('checkout').hidden = true;
    fail(mensagem);
    const link = document.createElement('a');
    link.href = location.pathname;
    link.textContent = 'Voltar ao checkout';
    $('page-error').append(document.createElement('br'), link);
  }

  async function abrirPixAnterior() {
    try {
      const params = new URLSearchParams({ retomar, produto });
      const resposta = await fetch('/api/status?' + params.toString(), { cache: 'no-store' });
      if (resposta.status === 404 || resposta.status === 410) {
        falhaRetomada('Este Pix expirou ou já não está disponível.');
        return;
      }
      if (!resposta.ok) throw new Error('Retomada indisponível');
      const data = await resposta.json();
      $('checkout').hidden = false;
      $('loading').hidden = true;
      if (data.status === 'aprovado') { orderId = data.id || orderId; succeed(data); return; }
      orderId = data.id;
      $('copy-pix').addEventListener('click', copyPix);
      $('back-payment').addEventListener('click', () => location.assign(location.pathname));
      exibirPix(data);
      startPolling();
    } catch { falhaRetomada('Não conseguimos consultar seu Pix agora. Atualize a página para tentar novamente.'); }
  }

  function startPolling() {
    clearInterval(pollTimer);
    const started = Date.now();
    pollTimer = setInterval(async () => {
      if (!orderId || Date.now() - started > 2 * 60 * 60 * 1000) { clearInterval(pollTimer); return; }
      try {
        const r = await fetch(`/api/status?id=${encodeURIComponent(orderId)}`, { cache: 'no-store' });
        const data = await r.json();
        if (data.status === 'aprovado') { clearInterval(pollTimer); succeed(data); }
        else if (['falhou', 'reembolsado'].includes(data.status)) {
          clearInterval(pollTimer);
          if (retomar) falhaRetomada('Este Pix já não está disponível.');
          else { visible('checkout-form'); paymentError('Pagamento não concluído. Você pode tentar novamente.'); }
        }
      } catch { /* aguardar conexão */ }
    }, 4500);
  }
  const reportedPurchases=new Set();
  function succeed(data) {
    const paid=Number(data?.valor);
    if (orderId && (data?.metaAdsAllowed??data?.metaConsentimento)===true && Number.isFinite(paid) && paid>0 && !reportedPurchases.has(orderId) && window.PulsoConsent?.allowed()) { reportedPurchases.add(orderId); pixel('Purchase', paid, `purchase_${orderId}`); }
    $('success-email').textContent = buyerEmail ? `E-mail: ${buyerEmail}` : '';
    $('success-phone').hidden = !buyerPhone;
    $('success-phone').textContent = buyerPhone ? `WhatsApp: ${buyerPhone}` : '';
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
    if (retomar) return abrirPixAnterior();
    try {
      const params = new URLSearchParams({ p: produto });
      if (cupomLink && emailLink) {
        params.set('cupom', cupomLink);
        params.set('email', emailLink);
      }
      const response = await fetch('/api/config?' + params.toString(), { cache: 'no-store' });
      if (!response.ok) throw new Error('Configuração não encontrada');
      cfg = await response.json();
    } catch { fail('Não conseguimos preparar o checkout. Tente novamente mais tarde.'); return; }
    $('loading').hidden = true; $('checkout').hidden = false;
    $('plan-chip').textContent = slug.toUpperCase();
    $('order-title').textContent = cfg.produto.nome;
    $('product-price').textContent = brl(basePrice());
    $('recovery-discount').hidden = !cfg.cupomAtivo;
    $('recovery-expired').hidden = !(cupomLink && !cfg.cupomAtivo);
    // A garantia fica imediatamente abaixo do último benefício, após "Acesso vitalício aos materiais digitais".
    $('inclusions').innerHTML = [
      ...(cfg.produto.inclui || []).map((t) => `<span class="inc-item">${escape(t)}</span>`),
      '<span class="inc-item inc-guarantee">Garantia de 7 dias · Pagamento único</span>',
    ].join('');
    document.title = `${cfg.produto.nome} · Finalizar compra`;
    $('buyer-email').value = emailLink;
    $('buyer-name').value = (query.get('nome') || '').slice(0, 65);
    $('rec-wa-optin').checked = false;
    syncWhatsApp();
    $('rec-wa-optin').addEventListener('change', syncWhatsApp);
    renderBumps(); showSummary(); initPixel();
    $('method-pix').addEventListener('click', () => setMethod('pix'));
    $('method-card').addEventListener('click', () => setMethod('card'));
    $('buyer-phone').addEventListener('input', phoneMask);
    $('card-cpf').addEventListener('input', cpfMask);
    $('card-installments').addEventListener('change', showSummary);
    $('retry-installments').addEventListener('click', loadInstallments);
    $('buy-button').addEventListener('click', pay);
    $('copy-pix').addEventListener('click', copyPix);
    $('back-payment').addEventListener('click', () => visible('checkout-form'));
    $('back-pending').addEventListener('click', () => visible('checkout-form'));
  }
  window.addEventListener('pulso:consent', () => {
    if (window.PulsoConsent?.allowed()) initPixel();
  });
  init();
})();
