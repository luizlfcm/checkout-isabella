import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/testar-entrega.js';

const keys = [
  'TESTE_ENTREGA_ATIVO', 'TESTE_ENTREGA_SECRET', 'TESTE_ENTREGA_EMAIL',
  'TESTE_ENTREGA_WHATSAPP', 'RECEITAS_ATIVAS', 'R2_ACCOUNT_ID', 'R2_BUCKET',
  'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'RECEITAS_DOWNLOAD_SECRET',
  'CHECKOUT_URL', 'EVOLUTION_API_URL', 'EVOLUTION_API_KEY', 'EVOLUTION_INSTANCE',
  'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'RESEND_API_KEY', 'EMAIL_FROM',
  'R2_KEY_RECEITAS_150', 'R2_KEY_SUBSTITUICOES', 'R2_KEY_LISTA',
];

function response() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    setHeader(k, v) { this.headers[k] = v; return this; },
    status(n) { this.statusCode = n; return this; },
    json(b) { this.body = b; return this; },
  };
}

test('teste sem cobrança bloqueia usuários anônimos, valida conexões e envia os PDFs nomeados somente com confirmação', async () => {
  const before = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const oldFetch = globalThis.fetch;
  const store = new Map();
  const chamadas = [];
  const segredo = 'secret-for-testing-1234567890-abcdef-ghijkl';
  try {
    Object.assign(process.env, {
      TESTE_ENTREGA_ATIVO: '0', TESTE_ENTREGA_SECRET: segredo,
      TESTE_ENTREGA_EMAIL: 'cliente@example.test', TESTE_ENTREGA_WHATSAPP: '011 99999-0000',
      RECEITAS_ATIVAS: '0', R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET: 'materiais-privados',
      R2_ACCESS_KEY_ID: 'R2TESTE', R2_SECRET_ACCESS_KEY: 'segredo-r2-de-teste',
      RECEITAS_DOWNLOAD_SECRET: 'b'.repeat(64), CHECKOUT_URL: 'https://checkout.exemplo.com.br',
      EVOLUTION_API_URL: 'https://evolution.exemplo.com.br', EVOLUTION_API_KEY: 'evo-teste',
      EVOLUTION_INSTANCE: 'Isabella', KV_REST_API_URL: 'https://redis.exemplo.com.br',
      KV_REST_API_TOKEN: 'redis-teste', RESEND_API_KEY: 'resend-teste',
      EMAIL_FROM: 'Pulso <teste@send.exemplo.com.br>',
    });
    delete process.env.R2_KEY_RECEITAS_150;
    delete process.env.R2_KEY_SUBSTITUICOES;
    delete process.env.R2_KEY_LISTA;
    globalThis.fetch = async (url, opt = {}) => {
      const uri = String(url);
      chamadas.push({ url: uri, opt });
      if (uri === 'https://redis.exemplo.com.br') {
        const [op, key, value, ...opts] = JSON.parse(opt.body);
        let result;
        if (op === 'PING') result = 'PONG';
        else if (op === 'GET') result = store.get(key) || null;
        else if (op === 'SET') {
          if (opts.includes('NX') && store.has(key)) result = null;
          else { store.set(key, value); result = 'OK'; }
        } else throw new Error('Comando Redis não esperado');
        return { ok: true, json: async () => ({ result }) };
      }
      if (uri.startsWith('https://' + 'a'.repeat(32) + '.r2.cloudflarestorage.com/')) {
        assert.equal(opt.headers.Range, 'bytes=0-0');
        return { status: 206, body: { cancel: async () => {} } };
      }
      if (uri.includes('/instance/connectionState/')) {
        return { ok: true, json: async () => ({ instance: { state: 'open' } }) };
      }
      if (uri.includes('/message/')) {
        return { ok: true, status: 201 };
      }
      if (uri === 'https://api.resend.com/emails') {
        return { ok: true, json: async () => ({ id: 'email-teste-01' }) };
      }
      throw new Error(`Serviço inesperado: ${uri}`);
    };

    const request = (acao, autorizado = true, confirmacao = '') => ({
      method: 'POST', headers: { 'x-test-secret': autorizado ? segredo : 'errado' },
      body: { acao, confirmacao },
    });

    let res = response();
    await handler(request('enviar', true, 'AUTORIZO_O_ENVIO_DE_TESTE'), res);
    assert.equal(res.statusCode, 404);
    assert.equal(chamadas.length, 0);

    process.env.TESTE_ENTREGA_ATIVO = '1';
    res = response();
    await handler(request('verificar', false), res);
    assert.equal(res.statusCode, 401);
    assert.equal(chamadas.length, 0);

    res = response();
    await handler(request('verificar'), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.r2.encontrados, 12);
    assert.equal(chamadas.filter((x) => x.url.includes('/message/') || x.url.includes('resend.com')).length, 0);

    res = response();
    await handler(request('enviar'), res);
    assert.equal(res.statusCode, 400);
    assert.equal(chamadas.filter((x) => x.url.includes('/message/')).length, 0);

    res = response();
    await handler(request('enviar', true, 'AUTORIZO_O_ENVIO_DE_TESTE'), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.totalPdf, 3);
    const evo = chamadas.filter((x) => x.url.includes('/message/')).map((x) => JSON.parse(x.opt.body));
    const documentos = evo.filter((x) => x.mediatype === 'document');
    assert.equal(documentos.length, 3);
    assert.deepEqual(documentos.map((x) => x.fileName), [
      '150-almocos-fitness.pdf', 'guia-de-substituicoes.pdf', 'lista-de-compras-inteligente.pdf',
    ]);
    assert.ok(evo.every((x) => x.number === '5511999990000'));
    assert.ok(evo.some((x) => x.text?.includes('Nenhuma compra foi realizada')));
    const emails = chamadas.filter((x) => x.url === 'https://api.resend.com/emails');
    assert.equal(emails.length, 1);
    const emailBody = JSON.parse(emails[0].opt.body);
    assert.match(emailBody.subject, /\[TESTE\]/);
    assert.equal(emailBody.to[0], 'cliente@example.test');
    assert.equal(emailBody.reply_to, 'suporte@isabellabianchi.com.br');
    assert.match(emailBody.text, /TESTE de entrega/);
    assert.doesNotMatch(emailBody.text, /pagamento.*confirmado/i);
    assert.match(emailBody.html, /Como acessar seus materiais:/);
    assert.match(emailBody.html, /toque ou clique nos links verdes/);
    assert.match(emailBody.html, /Baixar PDF: 150 Almoços Fitness/);
    assert.match(emailBody.text, /clique nos links abaixo/);

    res = response();
    await handler(request('enviar', true, 'AUTORIZO_O_ENVIO_DE_TESTE'), res);
    assert.equal(res.statusCode, 409);
    assert.equal(chamadas.filter((x) => x.url === 'https://api.resend.com/emails').length, 1);
    assert.equal(chamadas.filter((x) => x.url.includes('/message/sendMedia/')).length, 3);

    process.env.RECEITAS_ATIVAS = '1';
    res = response();
    await handler(request('verificar'), res);
    assert.equal(res.statusCode, 404);
  } finally {
    globalThis.fetch = oldFetch;
    for (const [k, value] of Object.entries(before)) {
      if (value == null) delete process.env[k];
      else process.env[k] = value;
    }
  }
});
