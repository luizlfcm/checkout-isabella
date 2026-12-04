// Homologação integrada, 100% offline: nenhum serviço externo é chamado.
// Um webhook Order assinado aprova o pedido; Redis concede acesso, Resend prepara
// links privados, QStash agenda o worker e Evolution recebe todos os PDFs comprados.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import webhook from '../api/mp-webhook.js';
import worker, { executarEntregaWhatsApp } from '../api/processar-entrega.js';
import { salvarRegistro } from '../api/_lib/pedido.js';
import { arquivosDaCompra } from '../api/_lib/receitas.js';
import { destinoWhatsApp } from '../api/_lib/fila-whatsapp.js';

const ID = 'ORDTSTINTEGRATION1234567890';
const URL = 'https://checkout.mock.invalid';
const REDIS = 'https://redis.mock.invalid';
const MP = 'https://api.mercadopago.com/v1/orders/' + ID;
const REG = {
  produto: 'receitas_premium',
  bumps: ['airfryer_60', 'sobremesas_60', 'fibermaxxing_30'],
  email: 'compradora@example.test',
  nome: 'Ana Teste',
  whatsapp: '5521999999999',
  flags: ['receitas_premium'],
  valor: '61.60',
  metodo: 'pix',
  parcelas: 1,
  criadoEm: '2026-12-03T00:00:00.000Z',
  atrib: {},
};

function resposta() {
  return {
    code: 0, body: undefined, headers: {},
    setHeader(k,v) { this.headers[k] = v; },
    status(n) { this.code = n; return this; },
    json(x) { this.body = x; return this; },
  };
}
function assinaturaMP() {
  const ts = String(Math.floor(Date.now() / 1000));
  const requestId = 'request-id-integracao-mock';
  const manifest = 'id:' + ID.toLowerCase() + ';request-id:' + requestId + ';ts:' + ts + ';';
  return {
    'x-request-id': requestId,
    'x-signature': 'ts=' + ts + ',v1=' +
      createHmac('sha256', process.env.MP_WEBHOOK_SECRET).update(manifest).digest('hex'),
  };
}
function assinaturaFila(destino) {
  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({
    iss: 'Upstash', sub: destino, nbf: now - 5, exp: now + 300, iat: now,
    body: createHash('sha256').update('').digest('base64url'),
  })).toString('base64url');
  return h + '.' + p + '.' +
    createHmac('sha256', process.env.QSTASH_CURRENT_SIGNING_KEY)
      .update(h + '.' + p).digest('base64url');
}
const json = (value) => ({ ok: true, status: 200, json: async () => value });

test('webhook Order assinado -> Redis -> Resend 12 links -> QStash -> 12 PDFs Evolution sem duplicação', async () => {
  const originalFetch = globalThis.fetch;
  const envValues = {
    RECEITAS_ATIVAS: '0',
    MP_MODO_TESTE: '1', MP_WEBHOOK_STRICT: '1',
    MP_WEBHOOK_SECRET: 'segredo-integracao-mock-local',
    MP_ACCESS_TOKEN: 'mp-mock-only',
    KV_REST_API_URL: REDIS, KV_REST_API_TOKEN: 'redis-mock-only',
    RESEND_API_KEY: 'resend-mock-only', EMAIL_FROM: 'Pulso <pulso@example.test>',
    CHECKOUT_URL: URL, RECEITAS_DOWNLOAD_SECRET: 'abc123'.repeat(10),
    EVOLUTION_API_URL: 'https://evolution.mock.invalid',
    EVOLUTION_API_KEY: 'evolution-mock-only', EVOLUTION_INSTANCE: 'mock',
    QSTASH_TOKEN: 'qstash-mock-only',
    QSTASH_CURRENT_SIGNING_KEY: 'assinatura-qstash-mock',
    QSTASH_NEXT_SIGNING_KEY: 'assinatura-qstash-futura-mock',
    VERCEL_ENV: 'preview',
    VERCEL_AUTOMATION_BYPASS_SECRET: 'bypass-da-vercel-apenas-mock',
    R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET: 'materiais-privados',
    R2_ACCESS_KEY_ID: 'R2MOCK', R2_SECRET_ACCESS_KEY: 'mock-r2-signing-key',
    DASHBOARD_URL: '', DASHBOARD_WEBHOOK_SECRET: '',
    META_PIXEL_ID: '', META_CAPI_TOKEN: '',
    META_PIXEL_ID_RECEITAS_PREMIUM: '', META_CAPI_TOKEN_RECEITAS_PREMIUM: '',
  };
  const saved = Object.fromEntries(Object.keys(envValues).map(k => [k, process.env[k]]));
  const redis = new Map();
  const redisCalls = [];
  const mails = [];
  const queue = [];
  const texts = [];
  const media = [];
  try {
    Object.assign(process.env, envValues);
    globalThis.fetch = async (input, options = {}) => {
      const url = String(input);
      if (url === REDIS) {
        const args = JSON.parse(options.body);
        redisCalls.push(args);
        const [op, key, value] = args;
        if (op === 'GET') return json({ result: redis.get(key) ?? null });
        if (op === 'DEL') {
          const had = redis.delete(key);
          return json({ result: had ? 1 : 0 });
        }
        if (op === 'SET') {
          if (args.includes('NX') && redis.has(key)) return json({ result: null });
          redis.set(key, value);
          return json({ result: 'OK' });
        }
        throw Error('Redis mock não implementa: ' + op);
      }
      if (url === MP) {
        assert.equal(options.method, 'GET');
        assert.equal(options.headers.Authorization, 'Bearer mp-mock-only');
        return json({ id: ID, status: 'processed',
          transactions: { payments: [{ status: 'processed', status_detail: 'accredited' }] } });
      }
      if (url === 'https://api.resend.com/emails') {
        assert.equal(options.method, 'POST');
        mails.push(JSON.parse(options.body));
        return json({ id: 'resend-envio-mock' });
      }
      if (url.startsWith('https://qstash.upstash.io/v2/publish/')) {
        assert.equal(options.method, 'POST');
        queue.push({ url, headers: options.headers, body: options.body });
        return json({ messageId: 'qstash-msg-mock' });
      }
      if (url.includes('.r2.cloudflarestorage.com/')) {
        assert.equal(options.headers.Range, 'bytes=0-4');
        return { status: 206, arrayBuffer: async () => Uint8Array.from([37,80,68,70,45]).buffer };
      }
      if (url.startsWith('https://evolution.mock.invalid/message/')) {
        const data = JSON.parse(options.body);
        if (url.includes('/sendText/')) texts.push(data);
        else if (url.includes('/sendMedia/')) media.push(data);
        else throw Error('Rota Evolution desconhecida');
        return { ok: true, status: 201 };
      }
      throw Error('ACESSO EXTERNO PROIBIDO NO TESTE: ' + url);
    };

    // O pedido já existe somente no Redis simulado: NÃO chama /api/pagar
    // e NÃO cria uma operação no Mercado Pago, nem mesmo sandbox.
    await salvarRegistro(ID, REG);
    const mpReq = {
      method: 'POST', query: {}, headers: assinaturaMP(),
      body: { type: 'order', data: { id: ID } },
    };
    const recebido = resposta();
    await webhook(mpReq, recebido);
    assert.equal(recebido.code, 200);
    assert.equal(recebido.body.ok, true);
    assert.equal(recebido.body.status, 'aprovado');
    assert.equal(redis.get('chk_paid:' + ID), '1');

    const acesso = JSON.parse(redis.get('chk_receitas_access:' + ID));
    const expected = arquivosDaCompra(REG.produto, REG.bumps);
    assert.equal(expected.length, 12);
    assert.equal(acesso.ativo, true);
    assert.deepEqual(acesso.slugs, expected.map(a => a.slug));
    const gravacao = redisCalls.find(a => a[0] === 'SET' && a[1] === 'chk_receitas_access:' + ID);
    assert.deepEqual(gravacao.slice(0, 3), ['SET', 'chk_receitas_access:' + ID, JSON.stringify(acesso)]);
    assert.equal(gravacao.includes('EX'), false, 'acesso não pode expirar após 48h');

    assert.equal(mails.length, 1);
    assert.deepEqual(mails[0].to, [REG.email]);
    assert.match(mails[0].html, /Pulso Saúde em Movimento/);
    assert.equal((mails[0].html.match(/ABRIR E BAIXAR PDF/g) || []).length, 12);
    assert.equal((mails[0].text.match(/\/api\/baixar-receitas\?t=/g) || []).length, 12);
    assert.equal(mails[0].attachments?.[0]?.content_id, 'pulso-logo');

    assert.equal(queue.length, 1);
    const destino = destinoWhatsApp(ID);
    assert.equal(queue[0].url, 'https://qstash.upstash.io/v2/publish/' + destino);
    assert.equal(queue[0].body, '');
    assert.equal(queue[0].headers['Upstash-Forward-x-vercel-protection-bypass'], 'bypass-da-vercel-apenas-mock');
    assert.equal(queue[0].headers['Upstash-Redact-Fields'], 'header[x-vercel-protection-bypass]');

    // Pausas injetadas: verifica 7s entre os 12 PDFs sem aguardar tempo real.
    const pausas = [];
    const primeiraEntrega = await executarEntregaWhatsApp(ID, {
      aguardar: async ms => { pausas.push(ms); },
    });
    assert.equal(primeiraEntrega.ok, true);
    assert.equal(pausas.length, 11);
    assert.ok(pausas.every(ms => ms === 7000));
    // Endpoint real deve validar JWT também quando a entrega já estiver concluída.
    const w = resposta();
    await worker({ method: 'POST', query: { pedido: ID },
      headers: { 'upstash-signature': assinaturaFila(destino) } }, w);
    assert.equal(w.code, 200);
    assert.equal(w.body.ok, true);
    assert.equal(redis.get('chk_wa:' + ID), '1');
    assert.equal(media.length, 12, 'envia exatamente 12 PDFs como documentos');
    assert.equal(texts.length, 2, 'mensagem inicial e confirmação final');
    assert.match(texts[0].text, /12 arquivos PDF diretamente neste WhatsApp/);
    assert.ok(media.every(m => m.mediatype === 'document' && m.mimetype === 'application/pdf'));
    assert.ok(media.every(m => new globalThis.URL(m.media).hostname.endsWith('.r2.cloudflarestorage.com')));
    assert.ok(media.every(m => new globalThis.URL(m.media).pathname.endsWith('.pdf')));
    assert.ok(media.every(m => new globalThis.URL(m.media).searchParams.has('X-Amz-Signature')));


    const outraNotificacao = resposta();
    await webhook(mpReq, outraNotificacao);
    assert.equal(outraNotificacao.code, 200);
    assert.equal(mails.length, 1, 'webhook duplicado não reenviou e-mail');
    assert.equal(queue.length, 1, 'webhook duplicado não reenfileirou');
    const workerRepetido = resposta();
    await worker({ method: 'POST', query: { pedido: ID },
      headers: { 'upstash-signature': assinaturaFila(destino) } }, workerRepetido);
    assert.equal(workerRepetido.code, 200);
    assert.equal(media.length, 12, 'worker repetido não reenvia PDFs');
    assert.equal(texts.length, 2, 'worker repetido não reenvia mensagens');
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
