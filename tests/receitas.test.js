import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PRODUTOS, calcular } from '../api/_lib/produtos.js';
import { ARQUIVOS, arquivosDaCompra, entregaPronta, chaveObjetoR2, tokenArquivo, decodificarToken, assinarUrlR2, mensagemWhatsAppReceitas, urlDocumentoWhatsApp, enviarWhatsAppReceitas, urlPdfVerificadaR2 } from '../api/_lib/receitas.js';
import pagar from '../api/pagar.js';
import webhook from '../api/mp-webhook.js';

const keep = (keys) => Object.fromEntries(keys.map((k) => [k, process.env[k]]));
const restore = (old) => Object.entries(old).forEach(([k, v]) => (v == null ? delete process.env[k] : process.env[k] = v));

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

test('WhatsApp explica guia principal e acesso completo por e-mail, sem prometer vários anexos', () => {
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
    assert.match(basico, /3 materiais digitais/);
    assert.match(basico, /apenas o PDF do .guia principal/);
    assert.match(basico, /No e-mail informado na compra/);
    assert.match(basico, /ABRIR E BAIXAR PDF/);
    assert.match(basico, /Spam e Promoções/);
    const premium = mensagemWhatsAppReceitas({ nome: 'Ana', produto: 'receitas_premium', bumps: ['airfryer_60', 'sobremesas_60', 'fibermaxxing_30'] }, pedido);
    assert.match(premium, /12 materiais digitais/);
    assert.match(premium, /incluindo os extras adquiridos/);
    assert.doesNotMatch(premium, /arquivos PDF.*aqui no WhatsApp/);
    const homologacao = mensagemWhatsAppReceitas({ nome: 'Ana', produto: 'receitas_premium', testeEntrega: true }, pedido);
    assert.match(homologacao, /TESTE DE ENTREGA/);
    assert.match(homologacao, /Nenhuma compra foi realizada/);
    assert.match(homologacao, /Luiz Miranda/);
    assert.doesNotMatch(homologacao, /Pagamento confirmado/);
    assert.doesNotMatch(premium, /\/api\/baixar-receitas\?t=/);
    const url = new URL(urlDocumentoWhatsApp(pedido, 'receitas150'));
    assert.equal(url.hostname, 'pagamento.exemplo.com.br');
    assert.match(url.pathname, /\/arquivo\/[^/]+\/150-almocos-fitness\.pdf$/);
    const token = url.pathname.split('/')[2];
    assert.deepEqual(decodificarToken(token), { id: pedido, slug: 'receitas150' });
    assert.equal(url.search, '');
    assert.equal(urlDocumentoWhatsApp(pedido, 'outro'), '');
    assert.equal(mensagemWhatsAppReceitas({ nome: 'Ana', produto: 'receitas_essencial' }, ''), '');
  } finally { restore(old); }
});


test('R2 somente libera URL à Evolution quando os primeiros bytes são PDF válido', async () => {
  const old = keep(['R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_KEY_RECEITAS_150']);
  const original = globalThis.fetch;
  try {
    Object.assign(process.env, {
      R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET: 'materiais-privados',
      R2_ACCESS_KEY_ID: 'R2MOCK', R2_SECRET_ACCESS_KEY: 'mock-r2-signing-key',
      R2_KEY_RECEITAS_150: '150-almocos-fitness.pdf',
    });
    let resposta = { status: 206, arrayBuffer: async () => Uint8Array.from([60,104,116,109,108]).buffer };
    globalThis.fetch = async (url, options) => {
      assert.ok(String(url).includes('.r2.cloudflarestorage.com/'));
      assert.equal(options.headers.Range, 'bytes=0-4');
      return resposta;
    };
    await assert.rejects(urlPdfVerificadaR2('receitas150'), /cabeçalho PDF válido/);
    resposta = { status: 403, body: { cancel: async () => {} } };
    await assert.rejects(urlPdfVerificadaR2('receitas150'), /HTTP 403/);
    resposta = { status: 206, arrayBuffer: async () => Uint8Array.from([37,80,68,70,45]).buffer };
    const validado = await urlPdfVerificadaR2('receitas150');
    assert.ok(validado.includes('X-Amz-Signature='));
  } finally {
    globalThis.fetch = original;
    restore(old);
  }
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
      R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET: 'materiais-privados',
      R2_ACCESS_KEY_ID: 'R2MOCK', R2_SECRET_ACCESS_KEY: 'mock-r2-signing-key',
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
      if (String(url).includes('.r2.cloudflarestorage.com/')) {
        assert.equal(options.headers.Range, 'bytes=0-4');
        return { status: 206, arrayBuffer: async () => Uint8Array.from([37,80,68,70,45]).buffer };
      }
      const corpo = JSON.parse(options.body);
      chamadas.push({ rota: String(url).includes('/sendMedia/') ? 'media' : 'text', ...corpo });
      if (String(url).includes('/sendMedia/') && corpo.fileName === 'receitas150.pdf' && falharUmaVez) {
        falharUmaVez = false;
        return { ok: false, status: 503 };
      }
      return { ok: true, status: 201 };
    };
    const reg = { nome: 'Ana', produto: 'receitas_premium', whatsapp: '5521988887777', bumps: ['airfryer_60', 'sobremesas_60', 'fibermaxxing_30'] };
    const pedido = 'ORD01HRYFWNYRE1MR1E60MW3X0T2P';
    const primeira = await enviarWhatsAppReceitas(reg, pedido, { aguardar });
    assert.equal(primeira.enviado, false);
    assert.equal(chamadas.filter((x) => x.rota === 'media').length, 1);
    assert.ok(chamadas.filter(x => x.rota === 'media').every(x => x.fileName === 'receitas150.pdf'));
    assert.ok(chamadas.filter(x => x.rota === 'media').every(x =>
      x.media.startsWith('https://' + 'a'.repeat(32) + '.r2.cloudflarestorage.com/') &&
      x.media.includes('X-Amz-Signature=') && !x.media.includes('pagamento.exemplo.com.br')),
      'Evolution deve receber URL direta assinada do R2, nunca URL protegida Vercel');
    assert.deepEqual(pausas, [12000, 12000]); // Texto, guia principal (falha) e aviso de contingência.
    assert.ok(chamadas.filter((x) => x.rota === 'media').every((x) => x.mediatype === 'document' && x.mimetype === 'application/pdf' && /\.pdf\?X-Amz-Algorithm=/.test(x.media)));
    assert.ok(chamadas.some((x) => x.rota === 'text' && x.text.includes('Não conseguimos anexar')));
    const segunda = await enviarWhatsAppReceitas(reg, pedido, { aguardar });
    assert.equal(segunda.enviado, true);
    assert.equal(chamadas.filter((x) => x.rota === 'media').length, 2); // apenas guia principal é reprocessado
    assert.deepEqual(pausas, [12000, 12000]); // Retry sem texto duplicado não cria espera artificial.
    assert.equal(chamadas.filter((x) => x.rota === 'text' && x.text.includes('Pagamento confirmado')).length, 1);
    assert.equal(chamadas.filter((x) => x.rota === 'text' && x.text.includes('Entrega concluída')).length, 0);
    assert.equal(chamadas.filter(x => x.rota === 'text').length, 2); // abertura + contingência, não terceira mensagem comercial
    const terceira = await enviarWhatsAppReceitas(reg, pedido, { aguardar });
    assert.equal(terceira.enviado, true);
    assert.equal(chamadas.filter(x => x.rota === 'media').length, 2);
  } finally { globalThis.fetch = oldFetch; restore(oldEnv); }
});

test('checkout só ativa com credenciais de entrega e não precisa de 12 variáveis de nome', () => {
  const keys = ['RECEITAS_ATIVAS', 'RECEITAS_DOWNLOAD_SECRET', 'R2_KEY_RECEITAS_150', 'R2_KEY_SUBSTITUICOES', 'R2_KEY_LISTA', 'R2_KEY_PLANNER', 'R2_KEY_MARMITAS', 'R2_KEY_LANCHES', ...Object.values(ARQUIVOS).map((f) => f.env),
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
    const link24h = new URL(assinarUrlR2('receitas150', new Date('2026-11-29T20:00:00Z'), 86400));
    assert.equal(link24h.searchParams.get('X-Amz-Expires'), '86400');
    assert.throws(() => assinarUrlR2('receitas150', new Date(), 604800), /Validade da URL R2 inválida/);
    assert.equal(url.searchParams.get('X-Amz-Date'), '20261129T200000Z');
    assert.match(url.searchParams.get('X-Amz-Signature'), /^[a-f\d]{64}$/);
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
