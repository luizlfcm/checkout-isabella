import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import handler from '../api/testar-fila.js';

const keys = ['TESTE_ENTREGA_ATIVO', 'TESTE_ENTREGA_SECRET', 'RECEITAS_ATIVAS',
  'CHECKOUT_URL', 'QSTASH_TOKEN', 'QSTASH_CURRENT_SIGNING_KEY',
  'QSTASH_NEXT_SIGNING_KEY', 'KV_REST_API_URL', 'KV_REST_API_TOKEN',
  'VERCEL_AUTOMATION_BYPASS_SECRET'];

function reply() {
  return { code: 0, body: null, setHeader() {}, status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; } };
}
function jwt(url) {
  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ iss: 'Upstash', sub: url, iat: now,
    nbf: now - 10, exp: now + 300,
    body: createHash('sha256').update('').digest('base64url') })).toString('base64url');
  return h + '.' + p + '.' + createHmac('sha256', 'teste-assinatura').update(h + '.' + p).digest('base64url');
}

test('homologação exige senha, assina o callback e não cria pagamentos ou envios', async () => {
  const env = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  const fetchOriginal = globalThis.fetch;
  const redis = new Map();
  const urls = [];
  const publishes = [];
  let simularErroQstash = true;
  try {
    Object.assign(process.env, {
      TESTE_ENTREGA_ATIVO: '1', RECEITAS_ATIVAS: '0',
      TESTE_ENTREGA_SECRET: 'secret-teste-123456789012345678901234',
      CHECKOUT_URL: 'https://pagamento.teste.com',
      QSTASH_TOKEN: 'qstash-teste', QSTASH_CURRENT_SIGNING_KEY: 'teste-assinatura',
      QSTASH_NEXT_SIGNING_KEY: 'assinatura-futura',
      KV_REST_API_URL: 'https://redis.teste', KV_REST_API_TOKEN: 'redis-teste',
      VERCEL_AUTOMATION_BYPASS_SECRET: 'bypass-teste-nao-real',
    });
    globalThis.fetch = async (url, opts) => {
      urls.push(String(url));
      if (String(url) === 'https://redis.teste') {
        const [op, key, val, ...args] = JSON.parse(opts.body);
        let result = null;
        if (op === 'GET') result = redis.get(key) ?? null;
        if (op === 'SET' && (!args.includes('NX') || !redis.has(key))) {
          redis.set(key, val); result = 'OK';
        }
        if (op === 'DEL') { redis.delete(key); result = 1; }
        return { ok: true, json: async () => ({ result }) };
      }
      if (String(url).startsWith('https://qstash.upstash.io/v2/publish/')) {
        publishes.push(opts.headers);
        if (simularErroQstash) {
          simularErroQstash = false;
          return { ok: false, status: 400,
            text: async () => JSON.stringify({ error: 'Campo inválido: ' + process.env.VERCEL_AUTOMATION_BYPASS_SECRET }) };
        }
        return { ok: true };
      }
      throw new Error('Serviço inesperado: ' + url);
    };
    const bad = reply();
    await handler({ method: 'POST', headers: {}, body: { acao: 'iniciar' } }, bad);
    assert.equal(bad.code, 401);

    const header = { 'x-test-secret': process.env.TESTE_ENTREGA_SECRET };
    const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
    delete process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
    const unconfigured = reply();
    await handler({ method: 'POST', headers: header, body: { acao: 'iniciar' } }, unconfigured);
    assert.equal(unconfigured.code, 412);
    process.env.VERCEL_AUTOMATION_BYPASS_SECRET = bypass;
    const rejectedQstash = reply();
    await handler({ method: 'POST', headers: header, body: { acao: 'iniciar' } }, rejectedQstash);
    assert.equal(rejectedQstash.code, 503);
    assert.match(rejectedQstash.body.error, /HTTP 400/);
    assert.match(rejectedQstash.body.error, /Campo inválido/);
    assert.doesNotMatch(rejectedQstash.body.error, /bypass-teste-nao-real/);
    const started = reply();
    await handler({ method: 'POST', headers: header, body: { acao: 'iniciar' } }, started);
    assert.equal(started.code, 202);
    const id = started.body.id;
    assert.match(id, /^QT[a-f0-9]{32}$/);
    const target = 'https://pagamento.teste.com/api/testar-fila?probe=' + id;
    assert.ok(urls.includes('https://qstash.upstash.io/v2/publish/' + target));
    assert.equal(publishes[1]['Upstash-Forward-x-vercel-protection-bypass'], bypass);
    assert.equal(publishes[1]['Upstash-Redact-Fields'], 'header[x-vercel-protection-bypass]');

    const rejected = reply();
    await handler({ method: 'POST', query: { probe: id }, headers: {} }, rejected);
    assert.equal(rejected.code, 401);

    const callback = reply();
    await handler({ method: 'POST', query: { probe: id },
      headers: { 'upstash-signature': jwt(target) } }, callback);
    assert.equal(callback.code, 200);

    const consulted = reply();
    await handler({ method: 'POST', headers: header,
      body: { acao: 'consultar', id } }, consulted);
    assert.equal(consulted.code, 200);
    assert.equal(consulted.body.ok, true);
    assert.equal(urls.some(x => /mercadopago|evolution|resend/i.test(x)), false);

    process.env.RECEITAS_ATIVAS = '1';
    const disabled = reply();
    await handler({ method: 'POST', headers: header, body: { acao: 'iniciar' } }, disabled);
    assert.equal(disabled.code, 404);
  } finally {
    globalThis.fetch = fetchOriginal;
    for (const [key, val] of Object.entries(env)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
});
