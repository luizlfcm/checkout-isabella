import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { enfileirarWhatsApp, destinoWhatsApp, assinaturaQStashValida, publicacaoQStash } from '../api/_lib/fila-whatsapp.js';
import handler, { executarEntregaWhatsApp } from '../api/processar-entrega.js';

const nomes = ['KV_REST_API_URL', 'KV_REST_API_TOKEN', 'QSTASH_TOKEN', 'QSTASH_URL',
  'QSTASH_CURRENT_SIGNING_KEY', 'QSTASH_NEXT_SIGNING_KEY',
  'CHECKOUT_URL', 'RECEITAS_DOWNLOAD_SECRET',
  'R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY',
  'EVOLUTION_API_URL', 'EVOLUTION_API_KEY', 'EVOLUTION_INSTANCE'];
const salvar = () => Object.fromEntries(nomes.map((k) => [k, process.env[k]]));
function restaurar(env) {
  for (const [k, v] of Object.entries(env)) {
    if (v == null) delete process.env[k];
    else process.env[k] = v;
  }
}
const pedido = 'ORD01HRYFWNYRE1MR1E60MW3X0T2P';
const corpoVazio = createHash('sha256').update('').digest('base64url');

function criarJwt(url, chave = 'chave-atual-para-testes', mudancas = {}) {
  const agora = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: 'Upstash', sub: url, iat: agora, nbf: agora - 10, exp: agora + 300,
    body: corpoVazio, ...mudancas,
  })).toString('base64url');
  const base = header + '.' + payload;
  return base + '.' + createHmac('sha256', chave).update(base).digest('base64url');
}

test('QStash assina destino exato, corpo vazio e permite rotação de chaves', () => {
  const old = salvar();
  try {
    process.env.CHECKOUT_URL = 'https://pagamento.teste.com';
    process.env.QSTASH_CURRENT_SIGNING_KEY = 'chave-atual-para-testes';
    process.env.QSTASH_NEXT_SIGNING_KEY = 'chave-proxima-para-testes';
    const url = destinoWhatsApp(pedido);
    assert.equal(url, 'https://pagamento.teste.com/api/processar-entrega/' + pedido);
    assert.equal(assinaturaQStashValida(criarJwt(url), url, ''), true);
    assert.equal(assinaturaQStashValida(criarJwt(url, 'chave-proxima-para-testes'), url, ''), true);
    assert.equal(assinaturaQStashValida(criarJwt(url), url, 'algo'), false);
    assert.equal(assinaturaQStashValida(criarJwt(url), url + 'outro', ''), false);
    assert.equal(assinaturaQStashValida(criarJwt(url, 'chave-errada'), url), false);
    assert.equal(assinaturaQStashValida(criarJwt(url, 'chave-atual-para-testes', { exp: 1 }), url), false);
    assert.equal(assinaturaQStashValida(criarJwt(url, 'chave-atual-para-testes', { nbf: 9999999999 }), url), false);
    assert.equal(assinaturaQStashValida('invalido', url), false);
    assert.throws(() => destinoWhatsApp('pedido inválido'), /inválido/);
  } finally { restaurar(old); }
});

test('agendamento QStash é persistido no Redis e não publica duplicado em webhook concorrente', async () => {
  const old = salvar();
  const original = globalThis.fetch;
  const redis = new Map();
  const publicados = [];
  try {
    Object.assign(process.env, {
      KV_REST_API_URL: 'https://redis.teste',
      KV_REST_API_TOKEN: 'token-redis',
      CHECKOUT_URL: 'https://pagamento.teste.com',
      QSTASH_TOKEN: 'token-qstash',
      QSTASH_CURRENT_SIGNING_KEY: 'chave-atual-para-testes',
      QSTASH_NEXT_SIGNING_KEY: 'chave-proxima-para-testes',
    });
    globalThis.fetch = async (url, opt) => {
      if (url === 'https://redis.teste') {
        const [acao, chave, valor, ...args] = JSON.parse(opt.body);
        let resultado = null;
        if (acao === 'GET') resultado = redis.get(chave) ?? null;
        if (acao === 'SET') {
          if (!args.includes('NX') || !redis.has(chave)) {
            redis.set(chave, valor); resultado = 'OK';
          }
        }
        if (acao === 'DEL') { redis.delete(chave); resultado = 1; }
        return { ok: true, json: async () => ({ result: resultado }) };
      }
      if (String(url).startsWith('https://qstash.upstash.io/v2/publish/')) {
        publicados.push({ url: String(url), ...opt });
        return { ok: true, json: async () => ({ messageId: 'msg-test' }) };
      }
      throw new Error('Requisição inesperada');
    };
    const a = await enfileirarWhatsApp(pedido);
    const b = await enfileirarWhatsApp(pedido);
    assert.equal(a.enfileirado, true);
    assert.equal(b.existente, true);
    assert.equal(publicados.length, 1);
    assert.equal(publicados[0].url, 'https://qstash.upstash.io/v2/publish/' + destinoWhatsApp(pedido));
    assert.equal(publicados[0].body, '');
    assert.equal(publicados[0].headers['Upstash-Timeout'], '295s');
    assert.equal(publicados[0].headers['Upstash-Retries'], '8');
    assert.equal(publicados[0].headers['Upstash-Delay'], '3s');
    assert.equal(redis.get('pulso:dev:chk_wa_fila:' + pedido), 'msg-test');
    redis.set('pulso:dev:chk_wa:' + pedido, '1');
    assert.equal((await enfileirarWhatsApp(pedido)).concluido, true);
    assert.equal(publicados.length, 1);
  } finally { globalThis.fetch = original; restaurar(old); }
});

test('worker recusa chamada sem assinatura e reenvia apenas o PDF pendente', async () => {
  const old = salvar();
  const original = globalThis.fetch;
  const redis = new Map();
  const medias = [];
  const mensagens = [];
  let falharUma = true;
  try {
    Object.assign(process.env, {
      KV_REST_API_URL: 'https://redis.teste',
      KV_REST_API_TOKEN: 'token-redis',
      CHECKOUT_URL: 'https://pagamento.teste.com',
      RECEITAS_DOWNLOAD_SECRET: 'abcdef0123456789abcdef0123456789abcdef',
      QSTASH_CURRENT_SIGNING_KEY: 'chave-atual-para-testes',
      QSTASH_NEXT_SIGNING_KEY: 'chave-proxima-para-testes',
      EVOLUTION_API_URL: 'https://evolution.teste.com',
      EVOLUTION_API_KEY: 'chave-evolution',
      EVOLUTION_INSTANCE: 'pulso',
      R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET: 'materiais',
      R2_ACCESS_KEY_ID: 'fixture', R2_SECRET_ACCESS_KEY: 'fixture',
    });
    redis.set('pulso:dev:chk_order:' + pedido, JSON.stringify({
      produto: 'receitas_essencial', nome: 'Ana', whatsapp: '5521999999999', bumps: [],
    }));
    redis.set('pulso:dev:chk_paid:' + pedido, '1');
    redis.set('pulso:dev:chk_receitas_access:' + pedido, JSON.stringify({
      ativo: true, slugs: ['receitas150', 'substituicoes', 'lista'],
    }));
    globalThis.fetch = async (url, opt) => {
      if (url === 'https://redis.teste') {
        const [acao, chave, valor, ...args] = JSON.parse(opt.body);
        let resultado = null;
        if (acao === 'GET') resultado = redis.get(chave) ?? null;
        if (acao === 'SET') {
          if (!args.includes('NX') || !redis.has(chave)) {
            redis.set(chave, valor); resultado = 'OK';
          }
        }
        if (acao === 'DEL') { redis.delete(chave); resultado = 1; }
        return { ok: true, json: async () => ({ result: resultado }) };
      }
      const body = JSON.parse(opt.body);
      if (String(url).includes('/sendMedia/')) {
        medias.push(body);
        if (body.fileName === 'guia-de-substituicoes.pdf' && falharUma) {
          falharUma = false; return { ok: false, status: 503 };
        }
      } else if (String(url).includes('/sendText/')) {
        mensagens.push(body);
      } else {
        throw new Error('Chamou URL inesperada');
      }
      return { ok: true, status: 201 };
    };
    const semAutenticacao = { headers: { 'upstash-signature': 'falsa' }, query: { pedido }, method: 'POST' };
    let status = 0;
    const response = { setHeader() {}, status(n) { status = n; return this; }, json() { return this; } };
    await handler(semAutenticacao, response);
    assert.equal(status, 401);
    assert.equal(medias.length, 0);

    const primeira = await executarEntregaWhatsApp(pedido, { aguardar: async () => {} });
    assert.equal(primeira.ok, false);
    assert.equal(medias.length, 3);
    assert.equal(redis.has('pulso:dev:chk_wa:' + pedido), false);
    assert.ok(mensagens.some((m) => m.text.includes('não puderam ser anexados')));

    const segunda = await executarEntregaWhatsApp(pedido, { aguardar: async () => {} });
    assert.equal(segunda.ok, true);
    assert.equal(medias.length, 4); // apenas o arquivo que falhou é repetido
    assert.equal(redis.get('pulso:dev:chk_wa:' + pedido), '1');
    const terceira = await executarEntregaWhatsApp(pedido, { aguardar: async () => {} });
    assert.equal(terceira.ok, true);
    assert.equal(medias.length, 4); // worker repetido não reenvia documentos
    redis.delete('pulso:dev:chk_wa:' + pedido);
    redis.delete('pulso:dev:chk_receitas_access:' + pedido); // reembolso antes do retry
    const revogado = await executarEntregaWhatsApp(pedido, { aguardar: async () => {} });
    assert.equal(revogado.ok, true);
    assert.equal(medias.length, 4);
  } finally { globalThis.fetch = original; restaurar(old); }
});

test('nenhum webhook de pagamento espera diretamente a Evolution na trilha de receitas', () => {
  const fonte = readFileSync(new URL('../api/_lib/pedido.js', import.meta.url), 'utf8');
  assert.match(fonte, /enfileirarWhatsApp\(orderId\)/);
  assert.doesNotMatch(fonte, /await enviarWhatsAppReceitas\(/);
});


test('publicação da fila usa a mesma região das credenciais', () => {
  const old = salvar();
  const destino = 'https://checkout.exemplo.com/api/processar-entrega/pedido';
  try {
    delete process.env.QSTASH_URL;
    assert.equal(publicacaoQStash(destino), 'https://qstash.upstash.io/v2/publish/' + destino);
    process.env.QSTASH_URL = 'https://qstash-us-east-1.upstash.io/';
    assert.equal(publicacaoQStash(destino), 'https://qstash-us-east-1.upstash.io/v2/publish/' + destino);
    process.env.QSTASH_URL = 'https://exemplo.com';
    assert.throws(() => publicacaoQStash(destino), /URL regional/);
  } finally { restaurar(old); }
});
