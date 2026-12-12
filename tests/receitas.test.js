import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PRODUTOS, calcular } from '../api/_lib/produtos.js';
import { ARQUIVOS, arquivosDaCompra, entregaPronta, chaveObjetoR2, tokenArquivo, decodificarToken, assinarUrlR2, mensagemWhatsAppReceitas, enviarWhatsAppReceitas } from '../api/_lib/receitas.js';
import pagar from '../api/pagar.js';
import { limiteParcelas } from '../api/_lib/parcelamento.js';
import { gerarCupomReceitas, validarCupomReceitas, aplicarCupomReceitas, precoRecuperado } from '../api/_lib/desconto-recuperacao.js';
import { prepararRecuperacaoReceitas } from '../api/_lib/email.js';
import { agendarRecuperacao, cancelarRecuperacao } from '../api/_lib/recuperacao.js';
import { destinoRecuperacaoWhatsApp } from '../api/_lib/fila-whatsapp.js';
import processarEntrega, { executarLembreteWhatsAppReceitas } from '../api/processar-entrega.js';
import evento, { urlSemDadosDeCompra } from '../api/evento.js';
import webhook from '../api/mp-webhook.js';

const keep = (keys) => Object.fromEntries(keys.map((k) => [k, process.env[k]]));
const restore = (old) => Object.entries(old).forEach(([k, v]) => (v == null ? delete process.env[k] : process.env[k] = v));

test('pré-tráfego: consentimento para o pedido e um único lembrete após 30 min', () => {
  const html = readFileSync(new URL('../receitas.html', import.meta.url), 'utf8');
  const script = readFileSync(new URL('../api/_lib/recuperacao.js', import.meta.url), 'utf8');
  const fila = readFileSync(new URL('../api/_lib/fila-whatsapp.js', import.meta.url), 'utf8');
  assert.match(html, /Autorizo a equipe Pulso a enviar/);
  assert.match(html, /um único lembrete pelo WhatsApp/);
  assert.match(html, /confirmação do meu pedido e, se o pagamento não for concluído/);
  assert.match(html, /Sem spam ou mensagens promocionais/);
  assert.match(html, /id="rec-wa-optin"/);
  assert.doesNotMatch(html, /id="rec-wa-optin"[^>]*checked/);
  assert.match(fila, /'Upstash-Delay': '1800s'/);
  assert.match(script, /30 \* MIN/);
  assert.match(script, /6 \* 60 \* MIN/);
  assert.match(script, /24 \* 60 \* MIN/);
});

test('pré-tráfego: não divulgar dados pessoais de links promocionais ao Pixel/CAPI', () => {
  const u = urlSemDadosDeCompra('https://pagamento.isabellabianchi.com.br/receitas/premium?email=ana%40exemplo.com&cupom=TOKENDETESTE&utm_campaign=rec24h');
  assert.equal(u, 'https://pagamento.isabellabianchi.com.br/receitas/premium');
  assert.equal(urlSemDadosDeCompra('javascript:alert(1)'), undefined);
  const js = readFileSync(new URL('../receitas.js', import.meta.url), 'utf8');
  assert.match(js, /history\.replaceState/);
  assert.match(js, /sessionStorage\.setItem/);
  assert.match(js, /url: location\.origin \+ location\.pathname/);
});

test('privacidade: preferências publicitárias não bloqueiam pagamento nem entrega', () => {
  const html = readFileSync(new URL('../receitas.html', import.meta.url), 'utf8');
  const consentJs = readFileSync(new URL('../consentimento.js', import.meta.url), 'utf8');
  const checkoutJs = readFileSync(new URL('../receitas.js', import.meta.url), 'utf8');
  const pagarJs = readFileSync(new URL('../api/pagar.js', import.meta.url), 'utf8');
  const pedidoJs = readFileSync(new URL('../api/_lib/pedido.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../consentimento.css', import.meta.url), 'utf8');
  assert.match(html, /src="\/consentimento\.js"/);
  assert.match(html, /Preferências de cookies/);
  assert.match(html, /Autorizo a equipe Pulso a enviar/);
  assert.match(consentJs, /data-privacy="nao"/);
  assert.match(consentJs, /data-privacy="sim"/);
  assert.match(consentJs, /Domain=\.isabellabianchi\.com\.br/);
  assert.match(css, /max-width:600px/);
  assert.match(checkoutJs, /!window\.PulsoConsent\?\.allowed\(\)/);
  assert.match(checkoutJs, /metaConsentimento: window\.PulsoConsent\?\.allowed\(\) === true/);
  assert.match(pagarJs, /const adsAllowed = !ehReceitas\(b\.produto\) \|\| b\.metaConsentimento === true/);
  assert.match(pedidoJs, /!ehReceitas\(reg\.produto\) \|\| reg\.metaConsentimento === true/);
  assert.match(html, /id="rec-wa-optin"/);
  assert.doesNotMatch(html, /id="rec-wa-optin"[^>]*checked/);
});

test('privacidade: CAPI das receitas não envia evento sem autorização', async () => {
  const old = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error('não deveria consultar a Meta'); };
  try {
    let status = 0;
    const res = { setHeader() {}, status(n) { status = n; return this; }, end() { return this; } };
    const req = { method: 'POST', body: { produto: 'receitas_premium', evento: 'PageView', id: 'pageview123', metaConsentimento: false }, headers: {} };
    await evento(req, res);
    assert.equal(status, 204);
    assert.equal(calls, 0);
  } finally { globalThis.fetch = old; }
});

test('integração simulada: Resend agenda 3 emails e QStash agenda 1 WhatsApp autorizado em 30 min', async () => {
  const envKeys = ['RECUPERACAO_RECEITAS','RECUPERACAO_WHATSAPP_RECEITAS','RECUPERACAO_DESCONTO_SECRET','KV_REST_API_URL','KV_REST_API_TOKEN','QSTASH_TOKEN','RESEND_API_KEY','CHECKOUT_URL'];
  const env = keep(envKeys), originalFetch = globalThis.fetch;
  const kv = new Map(), emails = [], fila = [], cancelados = [];
  const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
  try {
    Object.assign(process.env, {
      RECUPERACAO_RECEITAS:'1', RECUPERACAO_WHATSAPP_RECEITAS:'1',
      RECUPERACAO_DESCONTO_SECRET:'segredo-aleatorio-para-teste', KV_REST_API_URL:'https://kv.example.invalid',
      KV_REST_API_TOKEN:'redis-falso', QSTASH_TOKEN:'qstash-falso', RESEND_API_KEY:'resend-falso',
      CHECKOUT_URL:'https://pagamento.isabellabianchi.com.br',
    });
    globalThis.fetch = async (url, opts = {}) => {
      const dest = String(url);
      if (dest === 'https://kv.example.invalid') {
        const [op, key, val, ...args] = JSON.parse(opts.body);
        if (op === 'GET') return ok({ result: kv.has(key) ? kv.get(key) : null });
        if (op === 'SET') {
          if (args.includes('NX') && kv.has(key)) return ok({ result:null });
          kv.set(key, val);
          return ok({ result:'OK' });
        }
        if (op === 'DEL') { const had = kv.delete(key); return ok({result:had?1:0}); }
        throw new Error('comando inesperado: ' + op);
      }
      if (dest === 'https://api.resend.com/emails') {
        emails.push(JSON.parse(opts.body));
        return ok({ id:'email_teste_' + emails.length });
      }
      if (dest.includes('api.resend.com/emails/') && dest.endsWith('/cancel')) {
        cancelados.push(dest);
        return ok({ id:'ok' });
      }
      if (dest.startsWith('https://qstash.upstash.io/v2/publish/')) {
        fila.push({ url:dest, headers:opts.headers, body:opts.body });
        return ok({ messageId:'qstash_test' });
      }
      throw new Error('rede real proibida no teste: ' + dest);
    };
    const reg = { produto:'receitas_premium', email:'teste.pulso@example.com', nome:'Ana Cliente',
      whatsapp:'5521999999999', whatsappRecuperacaoAutorizado:true, valor:'29.90' };
    await agendarRecuperacao(reg, 'pix', '', 'ORD01PULSOTESTEA000001');
    assert.equal(emails.length, 3);
    assert.deepEqual(emails.map(e => Math.round((Date.parse(e.scheduled_at) - Date.now())/60000)), [30, 360, 1440]);
    assert.match(emails[2].subject, /15%/);
    assert.equal(fila.length, 1);
    assert.equal(fila[0].headers['Upstash-Delay'], '1800s');
    assert.equal(fila[0].body, '');
    assert.match(fila[0].url, /\/recuperacao$/);
    await agendarRecuperacao(reg, 'pix', '', 'ORD01PULSOTESTEB000002');
    assert.equal(emails.length, 3, 'não duplicar e-mails');
    assert.equal(fila.length, 1, 'não duplicar agendamentos WhatsApp');
    await cancelarRecuperacao(reg.produto, reg.email);
    assert.equal(cancelados.length, 3, 'compra cancela os 3 e-mails agendados');
  } finally {
    restore(env); globalThis.fetch = originalFetch;
  }
});

test('integração simulada: WhatsApp único continua elegível se Resend falhar', async () => {
  const keys = ['RECUPERACAO_RECEITAS','RECUPERACAO_WHATSAPP_RECEITAS','RECUPERACAO_DESCONTO_SECRET','KV_REST_API_URL','KV_REST_API_TOKEN','QSTASH_TOKEN','RESEND_API_KEY','CHECKOUT_URL'];
  const env = keep(keys), originalFetch = globalThis.fetch;
  const kv = new Map(), calls = {wa:0,emails:0};
  const ok = (body) => ({ok:true,status:200,json:async()=>body,text:async()=>JSON.stringify(body)});
  try {
    Object.assign(process.env, {
      RECUPERACAO_RECEITAS:'1',RECUPERACAO_WHATSAPP_RECEITAS:'1',RECUPERACAO_DESCONTO_SECRET:'teste',
      KV_REST_API_URL:'https://kv.example.invalid',KV_REST_API_TOKEN:'redis',QSTASH_TOKEN:'qstash',
      RESEND_API_KEY:'resend', CHECKOUT_URL:'https://pagamento.isabellabianchi.com.br',
    });
    globalThis.fetch = async (url, opts={}) => {
      const dest=String(url);
      if (dest==='https://kv.example.invalid') {
        const [op,key,val,...args]=JSON.parse(opts.body);
        if(op==='GET')return ok({result:kv.get(key)??null});
        if(op==='SET'){if(args.includes('NX')&&kv.has(key))return ok({result:null}); kv.set(key,val);return ok({result:'OK'});}
        if(op==='DEL'){kv.delete(key);return ok({result:1});}
      }
      if(dest==='https://api.resend.com/emails'){calls.emails++;return{ok:false,status:503,text:async()=>'simulado'};}
      if(dest.startsWith('https://qstash.upstash.io/v2/publish/')){calls.wa++;return ok({messageId:'teste'});}
      throw new Error('rede inesperada: '+dest);
    };
    const reg={produto:'receitas_essencial',email:'teste.falha@example.com',nome:'Ana',whatsapp:'5521999999999',whatsappRecuperacaoAutorizado:true,valor:'19.99'};
    await agendarRecuperacao(reg,'pix','','ORD01PULSOTESTEC000003');
    assert.equal(calls.emails,3);
    assert.equal(calls.wa,1);
  } finally {restore(env);globalThis.fetch=originalFetch;}
});

test('recuperação Pulso: cupom pessoal de 15% válido 72h e aplicado somente ao guia', () => {
  const old = keep(['RECUPERACAO_DESCONTO_SECRET', 'MP_WEBHOOK_SECRET']);
  try {
    process.env.RECUPERACAO_DESCONTO_SECRET = 'segredo-local-de-teste-nao-produção';
    const agora = Date.UTC(2026, 11, 4, 12);
    const token = gerarCupomReceitas('receitas_premium', 'Cliente@exemplo.com', agora);
    assert.ok(token.includes('.'));
    assert.equal(validarCupomReceitas(token, 'receitas_premium', 'cliente@exemplo.com', agora), true);
    assert.equal(validarCupomReceitas(token, 'receitas_essencial', 'cliente@exemplo.com', agora), false);
    assert.equal(validarCupomReceitas(token, 'receitas_premium', 'outro@exemplo.com', agora), false);
    assert.equal(validarCupomReceitas(token, 'receitas_premium', 'cliente@exemplo.com', agora + 73 * 3600_000), false);
    assert.equal(validarCupomReceitas(token.slice(0, -2) + 'zz', 'receitas_premium', 'cliente@exemplo.com', agora), false);
    assert.equal(precoRecuperado(29.90), 25.42);
    assert.equal(precoRecuperado(19.99), 16.99);
    const pedido = calcular('receitas_premium', ['airfryer_60','sobremesas_60','fibermaxxing_30']);
    const promo = aplicarCupomReceitas(pedido);
    assert.equal(promo.centavos, 5712);
    assert.equal(promo.itens[0].valor, 25.42);
    assert.deepEqual(promo.itens.slice(1).map(i => i.valor), [7.9,8.9,14.9]);
    assert.equal(aplicarCupomReceitas(calcular('firme', [])).centavos, 2700);
    assert.equal(pedido.centavos, 6160);
  } finally { restore(old); }
});

test('recuperação Pulso: e-mails com diferentes abordagens, link correto e validade real', () => {
  const old = keep(['RECUPERACAO_DESCONTO_SECRET']);
  try {
    process.env.RECUPERACAO_DESCONTO_SECRET = 'segredo-local-de-teste-nao-produção';
    const agora = Date.now();
    const reg = { produto:'receitas_premium', nome:'Ana Teste', email:'ana@exemplo.com', metodo:'pix', valor:'29.90' };
    const cupom = gerarCupomReceitas(reg.produto, reg.email, agora);
    const antes = prepararRecuperacaoReceitas(reg, 'rec30');
    const meio = prepararRecuperacaoReceitas(reg, 'rec6h');
    const ultimo = prepararRecuperacaoReceitas(reg, 'rec24h', { cupom, expiraEm: agora + 72*3600_000 });
    assert.ok(antes && meio && ultimo);
    assert.match(antes.link, /\/receitas\/premium\?/);
    assert.match(meio.link, /utm_campaign=rec6h/);
    assert.match(ultimo.link, /cupom=/);
    assert.match(ultimo.assunto, /15%/);
    assert.match(ultimo.texto, /Extras não inclusos no desconto/);
    assert.notEqual(antes.assunto, meio.assunto);
    assert.notEqual(meio.assunto, ultimo.assunto);
    assert.match(antes.texto, /Parar lembretes/);
    assert.equal(prepararRecuperacaoReceitas(reg, 'rec24h', {}), null);
    assert.equal(prepararRecuperacaoReceitas({ ...reg, produto:'firme' }, 'rec30'), null);
    const codigo = readFileSync(new URL('../api/_lib/recuperacao.js', import.meta.url), 'utf8');
    assert.match(codigo, /30 \* MIN/);
    assert.match(codigo, /6 \* 60 \* MIN/);
    assert.match(codigo, /24 \* 60 \* MIN/);
  } finally { restore(old); }
});

test('recuperação WhatsApp: opt-in desmarcado por padrão, mensagem única e verificação de pagamento', () => {
  const html = readFileSync(new URL('../receitas.html', import.meta.url), 'utf8');
  const frontend = readFileSync(new URL('../receitas.js', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('../api/processar-entrega.js', import.meta.url), 'utf8');
  const agenda = readFileSync(new URL('../api/_lib/recuperacao.js', import.meta.url), 'utf8');
  assert.match(html, /id="rec-wa-optin"/);
  assert.doesNotMatch(html, /id="rec-wa-optin"[^>]*checked/);
  assert.match(frontend, /whatsappRecuperacaoAutorizado/);
  assert.match(agenda, /RECUPERACAO_WHATSAPP_RECEITAS === '1'/);
  assert.match(worker, /\['pendente', 'falhou'\]\.includes\(situacao\)/);
  assert.match(worker, /chk_rec_wa_unico/);
});

test('recuperação WhatsApp: cartão recusado recebe 1 aviso; compra aprovada recebe 0', async () => {
  const envKeys = ['RECUPERACAO_RECEITAS','RECUPERACAO_WHATSAPP_RECEITAS','KV_REST_API_URL','KV_REST_API_TOKEN',
    'EVOLUTION_API_URL','EVOLUTION_INSTANCE','EVOLUTION_API_KEY','MP_ACCESS_TOKEN','CHECKOUT_URL'];
  const prev = keep(envKeys), originalFetch = globalThis.fetch;
  const kv = new Map();
  const idRecusado = 'ORD01PULSOTESTEREC000001', idAprovado = 'ORD01PULSOTESTEAPP000002';
  const reg = { produto:'receitas_essencial',email:'cartao@example.com',nome:'Ana',
    whatsapp:'5521999999999',whatsappRecuperacaoAutorizado:true,metodo:'card' };
  kv.set('pulso:dev:chk_order:'+idRecusado, JSON.stringify(reg));
  kv.set('pulso:dev:chk_order:'+idAprovado, JSON.stringify({...reg,email:'outra@example.com'}));
  const enviados = [];
  const ok = body=>({ok:true,status:200,json:async()=>body,text:async()=>JSON.stringify(body)});
  try {
    Object.assign(process.env,{
      RECUPERACAO_RECEITAS:'1',RECUPERACAO_WHATSAPP_RECEITAS:'1',
      KV_REST_API_URL:'https://redis.example.invalid',KV_REST_API_TOKEN:'test',
      EVOLUTION_API_URL:'https://evolution.example.invalid',EVOLUTION_INSTANCE:'pulso',
      EVOLUTION_API_KEY:'chave-test',MP_ACCESS_TOKEN:'mercado-pago-test',
      CHECKOUT_URL:'https://pagamento.isabellabianchi.com.br',
    });
    globalThis.fetch = async (url,opts={}) => {
      const dest = String(url);
      if(dest==='https://redis.example.invalid') {
        const [op,key,val,...args]=JSON.parse(opts.body);
        if(op==='GET')return ok({result:kv.get(key)??null});
        if(op==='SET'){
          if(args.includes('NX')&&kv.has(key))return ok({result:null});
          kv.set(key,val);return ok({result:'OK'});
        }
        throw new Error('Redis inesperado: '+op);
      }
      if(dest.startsWith('https://api.mercadopago.com/v1/orders/')) {
        return ok({status:dest.endsWith(idRecusado)?'rejected':'processed',
          transactions:{payments:[{status_detail:dest.endsWith(idRecusado)?'cc_rejected':'accredited'}]}});
      }
      if(dest.startsWith('https://evolution.example.invalid/message/sendText/')) {
        enviados.push(JSON.parse(opts.body));
        return ok({key:{id:'teste'}});
      }
      throw new Error('Acesso inesperado: '+dest);
    };
    const first=await executarLembreteWhatsAppReceitas(idRecusado);
    assert.equal(first.ok,true);
    assert.equal(enviados.length,1);
    assert.match(enviados[0].text,/único lembrete/);
    assert.match(enviados[0].text,/\/receitas\/essencial/);
    const repeat=await executarLembreteWhatsAppReceitas(idRecusado);
    assert.equal(repeat.ok,true);
    assert.equal(enviados.length,1,'sem segunda mensagem');
    const approved=await executarLembreteWhatsAppReceitas(idAprovado);
    assert.equal(approved.ok,true);
    assert.equal(enviados.length,1,'pedido aprovado nunca gera lembrete');
  } finally {restore(prev);globalThis.fetch=originalFetch;}
});

test('QStash: lembrete WhatsApp usa rota própria e impede POST sem JWT', async () => {
  const old = keep(['CHECKOUT_URL']);
  try {
    process.env.CHECKOUT_URL = 'https://pagamento.isabellabianchi.com.br';
    const id = 'ORD01ABCDEF1234567890123456';
    assert.equal(destinoRecuperacaoWhatsApp(id), 'https://pagamento.isabellabianchi.com.br/api/processar-entrega/' + id + '/recuperacao');
    let status = 0;
    const res = { setHeader() {}, status(n) { status=n; return this; }, json() { return this; } };
    await processarEntrega({ method:'POST',query:{pedido:id,recuperacao:'1'},headers:{} }, res);
    assert.equal(status,401);
  } finally { restore(old); }
});

test('parcelamento das receitas até 3x respeita limite próprio sem mudar FIRME', () => {
  const old = keep(['MAX_PARCELAS', 'MAX_PARCELAS_RECEITAS']);
  try {
    delete process.env.MAX_PARCELAS;
    delete process.env.MAX_PARCELAS_RECEITAS;
    assert.equal(limiteParcelas('receitas_premium'), 3);
    assert.equal(limiteParcelas('receitas_essencial'), 3);
    assert.equal(limiteParcelas('firme'), 3);
    process.env.MAX_PARCELAS_RECEITAS = '2';
    assert.equal(limiteParcelas('receitas_premium'), 2);
    assert.equal(limiteParcelas('firme'), 3);
    process.env.MAX_PARCELAS_RECEITAS = '99';
    assert.equal(limiteParcelas('receitas_premium'), 3);
  } finally { restore(old); }
});

test('checkout oferece parcelamento com juros mostrados antes do pagamento', () => {
  const html = readFileSync(new URL('../receitas.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../receitas.js', import.meta.url), 'utf8');
  assert.match(html, /card-installments/);
  assert.match(html, /summary-installments/);
  assert.match(js, /getInstallments/);
  assert.match(js, /com juros/);
  assert.match(js, /total_amount/);
  assert.match(js, /maxParcelas/);
});

test('order bumps mostram benefícios objetivos e CTAs específicos sem alterar preços', () => {
  const produto = PRODUTOS.receitas_premium;
  const plano = PRODUTOS.receitas_essencial;
  assert.deepEqual(produto.bumps.map((b) => b.id), ['airfryer_60', 'sobremesas_60', 'fibermaxxing_30']);
  assert.deepEqual(produto.bumps.map((b) => b.preco), [7.9, 8.9, 14.9]);
  assert.deepEqual(produto.bumps, plano.bumps);
  for (const bump of produto.bumps) {
    assert.ok(bump.desc.length >= 60 && bump.desc.length <= 150);
    assert.ok(bump.cta.length >= 15);
  }
  const html = readFileSync(new URL('../receitas.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../receitas.js', import.meta.url), 'utf8');
  assert.match(html, /Até 3x, com juros quando houver/);
  assert.match(js, /b\.cta/);
  assert.match(js, /selected\.has\(b\.id\)/);
  assert.match(js, /inc-item inc-guarantee/);
  assert.ok(html.indexOf('class="purchase-benefits"') !== -1);
  assert.ok(!html.includes('<li class="benefit-guarantee">🛡️ Garantia de 7 dias · Pagamento único</li>\n              </ul>'));
  for (const b of produto.bumps) assert.match(b.desc, /\?/);
});

test('preços são fixados no servidor e não no navegador', () => {
  assert.equal(PRODUTOS.receitas_essencial.preco, 19.99);
  assert.equal(PRODUTOS.receitas_premium.preco, 29.90);
  assert.equal(calcular('receitas_essencial', []).centavos, 1999);
  assert.equal(calcular('receitas_premium', []).centavos, 2990);
  assert.equal(calcular('receitas_essencial', ['airfryer_60']).centavos, 2789);
  assert.equal(calcular('receitas_essencial', ['sobremesas_60']).centavos, 2889);
  assert.equal(calcular('receitas_essencial', ['fibermaxxing_30']).centavos, 3489);
  assert.equal(calcular('receitas_essencial', ['airfryer_60', 'sobremesas_60']).centavos, 3679);
  assert.equal(calcular('receitas_essencial', ['airfryer_60', 'sobremesas_60', 'fibermaxxing_30']).centavos, 5169);
  assert.equal(calcular('receitas_premium', ['airfryer_60', 'sobremesas_60', 'fibermaxxing_30']).centavos, 6160);
  assert.equal(calcular('receitas_essencial', ['combo_air_sobremesas']).centavos, 1999);
  assert.equal(calcular('não-existe'), null);
});

test('preços normais do checkout não dependem da homologação anterior', () => {
  const old = keep(['VERCEL_ENV','HOMOLOGACAO_COMPRA_REAL']);
  try {
    process.env.VERCEL_ENV = 'production';
    process.env.HOMOLOGACAO_COMPRA_REAL = '1';
    const pedido = calcular('receitas_premium', ['airfryer_60','sobremesas_60','fibermaxxing_30']);
    assert.equal(pedido.centavos, 6160);
    assert.equal(pedido.itens.length, 4);
    assert.deepEqual(pedido.itens.map(item => item.valor), [29.9,7.9,8.9,14.9]);
    assert.equal(calcular('receitas_essencial', []).centavos, 1999);
    assert.equal(calcular('firme', []).centavos, 2700);
  } finally { restore(old); }
});

test('cada extra é cobrado uma vez sem combo, mesmo com ID antigo', () => {
  const lista = calcular('receitas_essencial', ['airfryer_60', 'sobremesas_60', 'combo_air_sobremesas']);
  assert.deepEqual(lista.bumps, ['airfryer_60', 'sobremesas_60']);
  assert.equal(lista.centavos, 3679);
  const todos = calcular('receitas_essencial', ['airfryer_60', 'sobremesas_60', 'fibermaxxing_30']);
  assert.deepEqual(todos.bumps, ['airfryer_60', 'sobremesas_60', 'fibermaxxing_30']);
  assert.equal(todos.centavos, 5169);
});

test('planos e bumps liberam apenas os PDFs comprados', () => {
  assert.deepEqual(arquivosDaCompra('receitas_essencial').map((a) => a.slug), ['receitas150', 'substituicoes', 'lista']);
  assert.deepEqual(arquivosDaCompra('receitas_premium').map((a) => a.slug), ['receitas150', 'substituicoes', 'lista', 'planner', 'marmitas', 'plannerMarmitas', 'listasMarmitas', 'lanches']);
  const completos = arquivosDaCompra('receitas_premium', ['airfryer_60', 'sobremesas_60', 'fibermaxxing_30']);
  assert.equal(completos.length, 12);
  assert.equal(new Set(completos.map((a) => a.slug)).size, 12);
  assert.ok(completos.some((a) => a.slug === 'fibermaxxing30'));
  assert.ok(completos.some((a) => a.slug === 'fibermaxxingChecklist'));
  assert.deepEqual(arquivosDaCompra('firme'), []);
});

test('os 12 PDFs reais do R2 privado têm chave padrão e permitem override pontual', () => {
  const esperados = [
    '150-almocos-fitness.pdf', 'guia-de-substituicoes.pdf', 'lista-de-compras-inteligente.pdf',
    'planner-semanal.pdf', '30-dias-marmitas-praticas.pdf', 'planner-marmitas.pdf',
    'listas-compras-marmitas.pdf', '15-lanches-saudaveis-e-economicos.pdf',
    '60-receitas-air-fryer.pdf', '60-sobremesas-fitness.pdf',
    'fibermaxxing-30-dias.pdf', 'fibermaxxing-checklists.pdf',
  ];
  const keys = Object.values(ARQUIVOS).map((a) => a.env);
  const old = keep(keys);
  try {
    for (const k of keys) delete process.env[k];
    assert.deepEqual(Object.keys(ARQUIVOS).map(chaveObjetoR2), esperados);
    process.env.R2_KEY_RECEITAS_150 = 'nova-pasta/edicao-2.pdf';
    assert.equal(chaveObjetoR2('receitas150'), 'nova-pasta/edicao-2.pdf');
    assert.equal(chaveObjetoR2('outro'), '');
  } finally { restore(old); }
});

test('WhatsApp anuncia anexos reais e links de e-mail, com URL autenticada terminando em PDF', () => {
  const old = keep(['RECEITAS_DOWNLOAD_SECRET', 'CHECKOUT_URL', 'R2_KEY_RECEITAS_150']);
  try {
    process.env.RECEITAS_DOWNLOAD_SECRET = 'abcdef0123456789abcdef0123456789abcdef';
    process.env.CHECKOUT_URL = 'https://pagamento.exemplo.com.br';
    process.env.R2_KEY_RECEITAS_150 = '150-almocos-fitness.pdf';
    const pedido = 'ORD01HRYFWNYRE1MR1E60MW3X0T2P';
    const basico = mensagemWhatsAppReceitas({ nome: 'Ana', produto: 'receitas_essencial', bumps: [] }, pedido);
    assert.match(basico, /Pagamento confirmado!/);
    assert.match(basico, /Pulso Saúde em Movimento/);
    assert.match(basico, /Isabella Bianchi · Nutricionista/);
    assert.match(basico, /Luiz Miranda · Treinador Esportivo/);
    assert.match(basico, /@pulsosaudeemmovimento/);
    assert.match(basico, /3 arquivos PDF.*WhatsApp/);
    assert.match(basico, /como documentos separados/);
    assert.match(basico, /e-mail com seus links pessoais de download/);
    assert.match(basico, /No seu e-mail:/);
    const premium = mensagemWhatsAppReceitas({ nome: 'Ana', produto: 'receitas_premium', bumps: ['airfryer_60', 'sobremesas_60', 'fibermaxxing_30'] }, pedido);
    assert.match(premium, /12 arquivos PDF.*WhatsApp/);
    assert.match(premium, /links pessoais/);
    const homologacao = mensagemWhatsAppReceitas({ nome: 'Ana', produto: 'receitas_premium', testeEntrega: true }, pedido);
    assert.match(homologacao, /TESTE DE ENTREGA/);
    assert.match(homologacao, /Nenhuma compra foi realizada/);
    assert.match(homologacao, /Luiz Miranda/);
    assert.doesNotMatch(homologacao, /Pagamento confirmado/);
    assert.doesNotMatch(premium, /\/api\/baixar-receitas\?t=/);
    assert.equal(mensagemWhatsAppReceitas({ nome: 'Ana', produto: 'receitas_essencial' }, ''), '');
  } finally { restore(old); }
});

test('Evolution envia os PDFs como documentos, reenvia só falhas e oferece link de contingência', async () => {
  const envKeys = ['RECEITAS_DOWNLOAD_SECRET', 'CHECKOUT_URL', 'EVOLUTION_API_URL', 'EVOLUTION_API_KEY', 'EVOLUTION_INSTANCE', 'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', ...Object.values(ARQUIVOS).map((x) => x.env)];
  const oldEnv = keep(envKeys);
  const oldFetch = globalThis.fetch;
  const redis = new Map();
  const chamadas = [];
  const pausas = [];
  const aguardar = async (ms) => { pausas.push(ms); };
  let falharUmaVez = true;
  try {
    Object.assign(process.env, {
      RECEITAS_DOWNLOAD_SECRET: 'abcdef0123456789abcdef0123456789abcdef',
      CHECKOUT_URL: 'https://pagamento.exemplo.com.br',
      EVOLUTION_API_URL: 'https://evolution.exemplo.com.br',
      EVOLUTION_API_KEY: 'chave-de-teste', EVOLUTION_INSTANCE: 'pulso',
      R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET: 'fixture', R2_ACCESS_KEY_ID: 'fixture', R2_SECRET_ACCESS_KEY: 'fixture',
      KV_REST_API_URL: 'https://redis.exemplo.com.br', KV_REST_API_TOKEN: 'redis-de-teste',
    });
    for (const [slug, obj] of Object.entries(ARQUIVOS)) process.env[obj.env] = `${slug}.pdf`;
    globalThis.fetch = async (url, options) => {
      if (url === 'https://redis.exemplo.com.br') {
        const [acao, chave, valor] = JSON.parse(options.body);
        if (acao === 'GET') return { ok: true, json: async () => ({ result: redis.get(chave) || null }) };
        if (acao === 'SET') { redis.set(chave, valor); return { ok: true, json: async () => ({ result: 'OK' }) }; }
        throw new Error(`Operação Redis não simulada: ${acao}`);
      }
      const corpo = JSON.parse(options.body);
      chamadas.push({ rota: String(url).includes('/sendMedia/') ? 'media' : 'text', ...corpo });
      if (String(url).includes('/sendMedia/') && corpo.fileName === 'substituicoes.pdf' && falharUmaVez) {
        falharUmaVez = false;
        return { ok: false, status: 503 };
      }
      return { ok: true, status: 201 };
    };
    const reg = { nome: 'Ana', produto: 'receitas_premium', whatsapp: '5521988887777', bumps: ['airfryer_60', 'sobremesas_60', 'fibermaxxing_30'] };
    const pedido = 'ORD01HRYFWNYRE1MR1E60MW3X0T2P';
    const primeira = await enviarWhatsAppReceitas(reg, pedido, { aguardar });
    assert.equal(primeira.enviado, false);
    assert.equal(chamadas.filter((x) => x.rota === 'media').length, 12);
    assert.deepEqual(pausas, Array(11).fill(7000)); // Apenas entre os 12 anexos tentados.
    assert.ok(chamadas.filter((x) => x.rota === 'media').every((x) => x.mediatype === 'document' && x.mimetype === 'application/pdf' && new URL(x.media).pathname.endsWith('.pdf') && new URL(x.media).hostname.endsWith('.r2.cloudflarestorage.com') && new URL(x.media).searchParams.has('X-Amz-Signature')));
    assert.ok(chamadas.some((x) => x.rota === 'text' && x.text.includes('não puderam ser anexados')));
    const segunda = await enviarWhatsAppReceitas(reg, pedido, { aguardar });
    assert.equal(segunda.enviado, true);
    assert.equal(chamadas.filter((x) => x.rota === 'media').length, 13); // 12 iniciais + 1 pendente, sem duplicar 11 arquivos
    assert.equal(pausas.length, 11); // Reenvio de um único PDF não causa espera.
    assert.equal(chamadas.filter((x) => x.rota === 'text' && x.text.includes('Pagamento confirmado')).length, 1);
    assert.equal(chamadas.filter((x) => x.rota === 'text' && x.text.includes('Entrega concluída')).length, 1);
  } finally { globalThis.fetch = oldFetch; restore(oldEnv); }
});

test('checkout só ativa com credenciais de entrega e não precisa de 12 variáveis de nome', () => {
  const keys = ['VERCEL_ENV', 'RECEITAS_PRODUCAO_ATIVAS', 'RECEITAS_ATIVAS', 'RECEITAS_DOWNLOAD_SECRET', 'R2_KEY_RECEITAS_150', 'R2_KEY_SUBSTITUICOES', 'R2_KEY_LISTA', 'R2_KEY_PLANNER', 'R2_KEY_MARMITAS', 'R2_KEY_LANCHES', ...Object.values(ARQUIVOS).map((f) => f.env),
    'MP_ACCESS_TOKEN', 'MP_PUBLIC_KEY', 'MP_WEBHOOK_SECRET', 'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'RESEND_API_KEY', 'R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'CHECKOUT_URL', 'EVOLUTION_API_URL', 'EVOLUTION_API_KEY', 'EVOLUTION_INSTANCE', 'QSTASH_TOKEN', 'QSTASH_CURRENT_SIGNING_KEY', 'QSTASH_NEXT_SIGNING_KEY'];
  const old = keep(keys);
  try {
    for (const k of keys) process.env[k] = 'configurado';
    process.env.CHECKOUT_URL = 'https://checkout.exemplo.com.br';
    process.env.EVOLUTION_API_URL = 'https://evolution.exemplo.com.br';
    process.env.R2_ACCOUNT_ID = 'a'.repeat(32);
    process.env.R2_BUCKET = 'guias-privados';
    process.env.RECEITAS_ATIVAS = '0';
    process.env.RECEITAS_DOWNLOAD_SECRET = 'x'.repeat(64);
    assert.equal(entregaPronta('receitas_essencial'), false);
    process.env.VERCEL_ENV = 'production';
    process.env.RECEITAS_PRODUCAO_ATIVAS = '1';
    for (const a of Object.values(ARQUIVOS)) delete process.env[a.env];
    assert.equal(entregaPronta('receitas_premium'), true);
    assert.equal(entregaPronta('receitas_essencial'), true);
    process.env.RECEITAS_PRODUCAO_ATIVAS = '0';
    assert.equal(entregaPronta('receitas_premium'), false);
    process.env.VERCEL_ENV = 'preview';
    process.env.RECEITAS_PRODUCAO_ATIVAS = '1';
    assert.equal(entregaPronta('receitas_premium'), false);
    process.env.RECEITAS_ATIVAS = '1';
    for (const a of Object.values(ARQUIVOS)) delete process.env[a.env];
    assert.equal(entregaPronta('receitas_essencial'), true);
    assert.equal(entregaPronta('receitas_premium'), true);
    assert.equal(entregaPronta('receitas_premium', ['airfryer_60', 'sobremesas_60', 'fibermaxxing_30']), true);
    delete process.env.QSTASH_TOKEN;
    assert.equal(entregaPronta('receitas_essencial'), false); // Sem fila, a compra fica bloqueada.
    process.env.QSTASH_TOKEN = 'configurado';
    process.env.R2_KEY_FIBERMAXXING_CHECKLISTS = 'sem-extensao';
    assert.equal(entregaPronta('receitas_essencial', ['fibermaxxing_30']), false);
    assert.equal(entregaPronta('receitas_essencial'), true);
    delete process.env.R2_KEY_FIBERMAXXING_CHECKLISTS;
    process.env.EVOLUTION_API_URL = 'http://servidor-inseguro.local';
    assert.equal(entregaPronta('receitas_essencial'), false);
    process.env.EVOLUTION_API_URL = 'https://evolution.exemplo.com.br';
    process.env.R2_KEY_MARMITAS = 'arquivo-incorreto';
    assert.equal(entregaPronta('receitas_premium'), false);
    assert.equal(entregaPronta('receitas_essencial'), true);
  } finally { restore(old); }
});

test('link de download é assinado e alteração de produto é rejeitada', () => {
  const old = process.env.RECEITAS_DOWNLOAD_SECRET;
  try {
    process.env.RECEITAS_DOWNLOAD_SECRET = 'abcdef0123456789abcdef0123456789abcdef';
    const token = tokenArquivo('ORD01HRYFWNYRE1MR1E60MW3X0T2P', 'marmitas');
    assert.deepEqual(decodificarToken(token), { id: 'ORD01HRYFWNYRE1MR1E60MW3X0T2P', slug: 'marmitas' });
    assert.equal(decodificarToken(token.replace(/.$/, '0')), null);
    assert.equal(tokenArquivo('invalid id', 'marmitas'), '');
    assert.equal(tokenArquivo('ORD01HRYFWNYRE1MR1E60MW3X0T2P', 'desconhecido'), '');
  } finally { if (old == null) delete process.env.RECEITAS_DOWNLOAD_SECRET; else process.env.RECEITAS_DOWNLOAD_SECRET = old; }
});

test('R2 assina URL apenas temporária e para arquivo previsto no catálogo', () => {
  const keys = ['R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_KEY_RECEITAS_150'];
  const old = keep(keys);
  try {
    Object.assign(process.env, { R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET: 'guias-privados', R2_ACCESS_KEY_ID: 'IDTESTE', R2_SECRET_ACCESS_KEY: 'SEGREDO_DE_TESTE', R2_KEY_RECEITAS_150: 'ebooks/150 receitas.pdf' });
    const url = new URL(assinarUrlR2('receitas150', new Date('2026-11-29T20:00:00Z')));
    assert.equal(url.hostname, `${'a'.repeat(32)}.r2.cloudflarestorage.com`);
    assert.equal(url.pathname, '/guias-privados/ebooks/150%20receitas.pdf');
    assert.equal(url.searchParams.get('X-Amz-Expires'), '600');
    assert.equal(url.searchParams.get('X-Amz-Date'), '20261129T200000Z');
    assert.match(url.searchParams.get('X-Amz-Signature'), /^[a-f\d]{64}$/);
    const download = new URL(assinarUrlR2('receitas150', new Date('2026-11-29T20:00:00Z'), { download: true }));
    assert.match(download.searchParams.get('response-content-disposition'), /^attachment; filename="/);
    assert.equal(download.searchParams.get('response-content-type'), 'application/pdf');
    assert.notEqual(download.searchParams.get('X-Amz-Signature'), url.searchParams.get('X-Amz-Signature'));
    assert.throws(() => assinarUrlR2('outro'), /Arquivo desconhecido/);
  } finally { restore(old); }
});

test('API de pagamentos recusa venda de receitas sem entrega pronta', async () => {
  const old = keep(['MP_ACCESS_TOKEN', 'KV_REST_API_URL', 'RECEITAS_ATIVAS']);
  try {
    process.env.MP_ACCESS_TOKEN = 'teste'; process.env.KV_REST_API_URL = 'https://redis.example'; process.env.RECEITAS_ATIVAS = '0';
    let http = 0, response;
    const res = { status(n) { http = n; return this; }, json(b) { response = b; return this; } };
    await pagar({ method: 'POST', body: { produto: 'receitas_essencial', email: 'test@example.com' } }, res);
    assert.equal(http, 503);
    assert.match(response.error, /configuração/);
  } finally { restore(old); }
});

test('webhook com assinatura inválida é recusado por padrão', async () => {
  const old = process.env.MP_WEBHOOK_STRICT;
  try {
    delete process.env.MP_WEBHOOK_STRICT;
    let http = 0;
    const res = { status(n) { http = n; return this; }, json() { return this; } };
    await webhook({ method: 'POST', body: { data: { id: 'ORD01HRYFWNYRE1MR1E60MW3X0T2P' } }, headers: {}, query: {} }, res);
    assert.equal(http, 401);
  } finally { if (old == null) delete process.env.MP_WEBHOOK_STRICT; else process.env.MP_WEBHOOK_STRICT = old; }
});

test('os dois planos compartilham a copy de entrega imediata e a garantia destacada', () => {
  const html = readFileSync(new URL('../receitas.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../receitas.css', import.meta.url), 'utf8');
  assert.match(html, /Envio imediato após aprovação:/g);
  assert.match(html, /WhatsApp e e-mail/g);
  assert.match(html, /Acesso vitalício aos PDFs/g);
  assert.match(html, /Garantia de 7 dias/g);
  assert.match(html, /Pagamento único/g);
  assert.match(html, /summary-benefits/);
  assert.match(css, /\.purchase-benefits,/);
  assert.match(css, /\.summary-benefits/);
  assert.match(css, /\.benefit-guarantee/);
});

test('rotas novas mantêm /firme e layout informa corretamente o recebedor do Pix', () => {
  const v = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.ok(v.rewrites.some((x) => x.source === '/firme'));
  assert.ok(v.rewrites.some((x) => x.source === '/receitas/essencial'));
  assert.ok(v.rewrites.some((x) => x.source === '/receitas/premium'));
  assert.ok(v.rewrites.some((x) => x.source === '/arquivo/:token/:nome' && x.destination === '/api/baixar-receitas?t=:token'));
  const html = readFileSync(new URL('../receitas.html', import.meta.url), 'utf8');
  assert.match(html, /53\.168\.292 LUIZ FELIPE CORREA MIRANDA/);
  assert.match(html, /[Rr]esponsável financeiro pela.*Pulso Saúde em Movimento/);
  assert.match(html, /Luiz Felipe Miranda.*Personal Trainer/);
  assert.match(html, /Isabella Bianchi.*Nutricionista/);
  assert.match(html, /Mercado Pago/);
  const css = readFileSync(new URL('../receitas.css', import.meta.url), 'utf8');
  assert.match(css, /\.bump-select/);
  assert.match(css, /\.payee-name/);
  const js = readFileSync(new URL('../receitas.js', import.meta.url), 'utf8');
  assert.match(js, /escape\(b\.imagem\)/);
  const catalog = readFileSync(new URL('../api/_lib/produtos.js', import.meta.url), 'utf8');
  for (const cover of ['airfryer-60.webp', 'sobremesas-60.webp', 'fibermaxxing-cover.webp']) {
    assert.ok(catalog.includes(cover), `Capa presente no catálogo: ${cover}`);
  }
});
