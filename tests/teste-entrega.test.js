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
  const oldSetTimeout = globalThis.setTimeout;
  // Este teste integra o endpoint com mocks. Simula a passagem dos 7 segundos
  // sem esperar 91 segundos reais; o teste unitário confere 7000 ms por pausa.
  globalThis.setTimeout = (fn, ms, ...args) => ms === 7000
    ? (queueMicrotask(() => fn(...args)), 0)
    : oldSetTimeout(fn, ms, ...args);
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
        assert.ok(['bytes=0-0', 'bytes=0-4'].includes(opt.headers.Range));
        if (opt.headers.Range === 'bytes=0-4') {
          return { status: 206, arrayBuffer: async () => Uint8Array.from([37,80,68,70,45]).buffer };
        }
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

    const request = (acao, autorizado = true, confirmacao = '', selecao = {}) => ({
      method: 'POST', headers: { 'x-test-secret': autorizado ? segredo : 'errado' },
      body: { acao, confirmacao, ...selecao },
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
    await handler(request('verificar', true, '', { produto: 'receitas_premium', bumps: ['airfryer_60', 'sobremesas_60', 'fibermaxxing_30'] }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.previa.totalPdf, 12);
    assert.equal(res.body.previa.arquivos.length, 12);
    assert.ok(res.body.previa.arquivos.includes('Fibermaxxing — Planner e Checklists'));
    assert.equal(chamadas.filter((x) => x.url.includes('/message/') || x.url.includes('resend.com')).length, 0);

    for (const [produto, bumps, total] of [
      ['receitas_premium', [], 8],
      ['receitas_essencial', ['airfryer_60'], 4],
      ['receitas_essencial', ['sobremesas_60'], 4],
      ['receitas_essencial', ['fibermaxxing_30'], 5],
      ['receitas_essencial', ['airfryer_60', 'sobremesas_60'], 5],
      ['receitas_essencial', ['airfryer_60', 'sobremesas_60', 'fibermaxxing_30'], 7],
    ]) {
      res = response();
      await handler(request('verificar', true, '', { produto, bumps }), res);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.previa.totalPdf, total);
    }
    assert.equal(chamadas.filter((x) => x.url.includes('/message/') || x.url.includes('resend.com')).length, 0);

    for (const selecao of [
      { produto: 'produto_inexistente' },
      { produto: 'receitas_premium', bumps: ['combo_air_sobremesas'] },
      { produto: 'receitas_premium', bumps: ['airfryer_60', 'airfryer_60'] },
      { produto: 'receitas_premium', bumps: 'airfryer_60' },
    ]) {
      res = response();
      await handler(request('enviar', true, 'AUTORIZO_O_ENVIO_DE_TESTE', selecao), res);
      assert.equal(res.statusCode, 400);
    }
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
    assert.equal(evo.length, 5); // mensagem inicial + 3 PDFs + conclusão
    assert.equal(evo[0].number, '5511999990000');
    assert.match(evo[0].text, /TESTE DE ENTREGA/);
    assert.match(evo[0].text, /3 arquivos PDF diretamente neste WhatsApp/);
    assert.equal(chamadas.filter(x => x.url.includes('/message/sendMedia/')).length, 3);
    const midiasBasico = chamadas.filter(x => x.url.includes('/message/sendMedia/')).map(x => JSON.parse(x.opt.body));
    assert.ok(midiasBasico.every(x => x.mediatype === 'document' && x.mimetype === 'application/pdf'));
    assert.ok(midiasBasico.every(x => new URL(x.media).hostname.endsWith('.r2.cloudflarestorage.com')));
    const emails = chamadas.filter((x) => x.url === 'https://api.resend.com/emails');
    assert.equal(emails.length, 1);
    const emailBody = JSON.parse(emails[0].opt.body);
    assert.match(emailBody.subject, /\[TESTE\]/);
    assert.equal(emailBody.to[0], 'cliente@example.test');
    assert.equal(emailBody.reply_to, 'suporte@isabellabianchi.com.br');
    assert.match(emailBody.text, /TESTE TÉCNICO/);
    assert.doesNotMatch(emailBody.text, /pagamento.*confirmado/i);
    assert.match(emailBody.html, /Como aproveitar seus materiais/);
    assert.match(emailBody.html, /ABRIR E BAIXAR PDF/);
    assert.match(emailBody.html, /150 Almoços Fitness/);
    assert.match(emailBody.text, /PDFs disponíveis/);
    assert.match(emailBody.html, /cid:pulso-logo/);
    assert.match(emailBody.html, /Luiz Miranda · Treinador Esportivo/);
    assert.equal(emailBody.attachments.length, 1);
    assert.equal(emailBody.attachments[0].content_id, 'pulso-logo');
    assert.equal(emailBody.attachments[0].filename, 'pulso-logo.png');
    assert.match(emailBody.attachments[0].content, /^iVBORw0KGgo/);
    assert.equal(emailBody.attachments[0].content.length > 10000, true);
    assert.equal((emailBody.html.match(/ABRIR E BAIXAR PDF/g) || []).length, 3);

    // A trava de uma hora foi removida do Preview: valida Premium + extras
    // sem cobrar nem misturar materiais de clientes.
    res = response();
    await handler(request('enviar', true, 'AUTORIZO_O_ENVIO_DE_TESTE', {
      produto: 'receitas_premium', bumps: ['airfryer_60', 'sobremesas_60', 'fibermaxxing_30'],
    }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.totalPdf, 12);
    assert.equal(res.body.plano, 'receitas_premium');
    assert.equal(res.body.bumps.length, 3);
    const enviados = chamadas.filter(x => x.url.includes('/message/sendText/')).map(x => JSON.parse(x.opt.body));
    assert.equal(enviados.length, 4); // intro e conclusão de cada pedido
    assert.match(enviados[2].text, /12 arquivos PDF diretamente neste WhatsApp/);
    assert.equal(chamadas.filter(x => x.url.includes('/message/sendMedia/')).length, 15);
    const midiasPremium = chamadas.filter(x => x.url.includes('/message/sendMedia/')).slice(3).map(x => JSON.parse(x.opt.body));
    assert.equal(midiasPremium.length, 12);
    assert.ok(midiasPremium.every(x => x.media.includes('.r2.cloudflarestorage.com/')));
    assert.ok(midiasPremium.every(x => /\.pdf$/.test(new URL(x.media).pathname)));
    const emailsPremium = chamadas.filter((x) => x.url === 'https://api.resend.com/emails');
    assert.equal(emailsPremium.length, 2);
    const corpoPremium = JSON.parse(emailsPremium[1].opt.body);
    assert.match(corpoPremium.subject, /Premium/);
    assert.equal((corpoPremium.html.match(/ABRIR E BAIXAR PDF/g) || []).length, 12);
    assert.match(corpoPremium.html, /12 PDFs da seleção/i);
    assert.match(corpoPremium.html, /Fibermaxxing/);
    assert.match(corpoPremium.html, /Pulso Saúde em Movimento/);
    assert.match(corpoPremium.html, /Equipe Pulso · Isabella Bianchi e Luiz Miranda/);
    assert.doesNotMatch(corpoPremium.html, /firme-compacto/);
    assert.equal(corpoPremium.attachments.length, 1);

    res = response();
    await handler(request('enviar', true, 'AUTORIZO_O_ENVIO_DE_TESTE'), res);
    assert.equal(res.statusCode, 200); // Preview permite novo teste após confirmação
    assert.equal(chamadas.filter((x) => x.url === 'https://api.resend.com/emails').length, 3);
    assert.equal(chamadas.filter((x) => x.url.includes('/message/sendMedia/')).length, 18);

    process.env.RECEITAS_ATIVAS = '1';
    res = response();
    await handler(request('verificar'), res);
    assert.equal(res.statusCode, 404);
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.setTimeout = oldSetTimeout;
    for (const [k, value] of Object.entries(before)) {
      if (value == null) delete process.env[k];
      else process.env[k] = value;
    }
  }
});


test('e-mail isolado exige Preview, não cria cobrança e nunca chama WhatsApp', async () => {
  const envKeys = [
    'VERCEL_ENV','MP_MODO_TESTE','TESTE_ENTREGA_ATIVO','RECEITAS_ATIVAS','TESTE_ENTREGA_SECRET',
    'TESTE_ENTREGA_EMAIL','TESTE_ENTREGA_WHATSAPP','KV_REST_API_URL','KV_REST_API_TOKEN',
    'RESEND_API_KEY','CHECKOUT_URL','R2_ACCOUNT_ID','R2_BUCKET','R2_ACCESS_KEY_ID','R2_SECRET_ACCESS_KEY',
    'RECEITAS_DOWNLOAD_SECRET','EMAIL_FROM',
  ];
  const before = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  const previousFetch = globalThis.fetch;
  const sent = [];
  const cache = new Map();
  try {
    Object.assign(process.env,{
      VERCEL_ENV:'preview',MP_MODO_TESTE:'1',RECEITAS_ATIVAS:'0',TESTE_ENTREGA_ATIVO:'1',
      TESTE_ENTREGA_SECRET:'segredo-email-only-test-12345678901234567890',
      TESTE_ENTREGA_EMAIL:'comprador@example.test',TESTE_ENTREGA_WHATSAPP:'21999999999',
      KV_REST_API_URL:'https://redis-only.mock.invalid',KV_REST_API_TOKEN:'token-only-test',
      RESEND_API_KEY:'token-resend-only-test',CHECKOUT_URL:'https://preview.mock.invalid',
      R2_ACCOUNT_ID:'a'.repeat(32),R2_BUCKET:'materiais-testes',R2_ACCESS_KEY_ID:'id-test',
      R2_SECRET_ACCESS_KEY:'key-test',RECEITAS_DOWNLOAD_SECRET:'b'.repeat(64),
      EMAIL_FROM:'Pulso <pulso@example.test>'
    });
    globalThis.fetch=async(url,options={})=>{
      const u=String(url);
      if(u==='https://redis-only.mock.invalid'){
        const [operation,k,v,...rest]=JSON.parse(options.body);
        if(operation==='SET'){
          if(rest.includes('NX')&&cache.has(k))return {ok:true,json:async()=>({result:null})};
          cache.set(k,v);return {ok:true,json:async()=>({result:'OK'})};
        }
        if(operation==='DEL'){cache.delete(k);return {ok:true,json:async()=>({result:1})};}
        throw Error('Comando Redis inesperado: '+operation);
      }
      if(u==='https://api.resend.com/emails'){
        sent.push(JSON.parse(options.body));return {ok:true,json:async()=>({id:'resend-mock-id'})};
      }
      throw Error('Rede proibida no teste isolado: '+u);
    };
    const req={method:'POST',headers:{'x-test-secret':process.env.TESTE_ENTREGA_SECRET},body:{
      acao:'enviar-email',produto:'receitas_essencial',bumps:[],confirmacao:'AUTORIZO_EMAIL_TESTE'
    }};
    const res=response();
    await handler(req,res);
    assert.equal(res.statusCode,200);
    assert.equal(res.body.ok,true);
    assert.equal(res.body.totalPdf,3);
    assert.equal(sent.length,1);
    assert.deepEqual(sent[0].to,['comprador@example.test']);
    assert.match(sent[0].html,/X-Amz-Expires=86400/);
    assert.match(sent[0].text,/24 horas/);
    assert.doesNotMatch(sent[0].text,/preview\.mock\.invalid\/api\/baixar-receitas/);
    const again=response();
    await handler(req,again);
    assert.equal(again.statusCode,409);
    assert.equal(sent.length,1);
    process.env.VERCEL_ENV='production';
    const prod=response();
    await handler(req,prod);
    assert.equal(prod.statusCode,404);
  }finally{
    globalThis.fetch=previousFetch;
    for(const [k,v]of Object.entries(before)){if(v==null)delete process.env[k];else process.env[k]=v;}
  }
});
