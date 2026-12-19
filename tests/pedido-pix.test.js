import assert from 'node:assert/strict';
import test from 'node:test';
import { dadosPixPedido, mensagemPedidoPix, registrarDadosPixPedido } from '../api/_lib/pedido-pix.js';
import { prepararRecuperacaoReceitas } from '../api/_lib/email.js';
import { enfileirarAvisoReceitas } from '../api/_lib/fila-whatsapp.js';
import { executarConfirmacaoPix, executarLembreteWhatsAppReceitas } from '../api/processar-entrega.js';
import pagar from '../api/pagar.js';
import statusPedido from '../api/status.js';

const TICKET = 'https://www.mercadopago.com.br/payments/123/ticket';

test('mensagens usam o Pix original e o vencimento em Brasília', () => {
  const id = 'ORDPULSOPIXTESTE123456';
  const order = {
    id, created_date: '2026-12-11T20:00:00Z',
    transactions: { payments: [{
      date_of_expiration: '2026-12-11T21:57:00Z',
      payment_method: { ticket_url: TICKET },
    }] },
  };
  const reg = {
    produto: 'receitas_premium', metodo: 'pix', valor: '37.80',
    nome: 'Ana', email: 'ana@example.com', itens: [{ nome: 'Plano Premium' }, { nome: 'Air Fryer' }],
    pixPedido: { ...dadosPixPedido(order), referencia: 'PULSO-000147' },
  };
  const mensagem = mensagemPedidoPix(reg, id, true);
  const confirmacao = mensagemPedidoPix(reg, id);
  assert.equal(reg.pixPedido.referencia, 'PULSO-000147');
  assert.ok(mensagem.includes(reg.pixPedido.referencia));
  assert.ok(confirmacao.includes(reg.pixPedido.referencia));
  assert.match(confirmacao, /Recebemos seu pedido\. Falta só confirmar o pagamento/);
  assert.doesNotMatch(confirmacao, /pedido do guia/);
  assert.match(mensagemPedidoPix({ ...reg, pixPedido: { link: TICKET } }, id, true), /PULSO-ESTE123456/);
  assert.match(mensagem, /Pix válido até 11\/12\/2026,? 18:57/);
  assert.match(mensagem, /Plano Premium[\s\S]+Air Fryer[\s\S]+37,80/);
  assert.ok(mensagem.includes(TICKET));
  assert.equal(prepararRecuperacaoReceitas(reg, 'rec30').link, TICKET);
  assert.match(prepararRecuperacaoReceitas(reg, 'rec6h').link, /\/receitas\/premium\?/);
  order.transactions.payments[0].payment_method.ticket_url = 'https://exemplo.com/checkout';
  assert.equal(dadosPixPedido(order).link, '');
});

test('confirmação e lembrete têm travas próprias e respeitam autorização e pagamento', async (t) => {
  const originalFetch = globalThis.fetch;
  const env = {
    VERCEL_ENV: 'development', KV_REST_API_URL: 'https://redis.example', KV_REST_API_TOKEN: 'teste',
    CHECKOUT_URL: 'https://checkout.example', QSTASH_TOKEN: 'teste',
    RESEND_API_KEY: 'teste', EVOLUTION_API_URL: 'https://whatsapp.example',
    EVOLUTION_API_KEY: 'teste', EVOLUTION_INSTANCE: 'pulso', MP_ACCESS_TOKEN: 'teste',
    RECUPERACAO_WHATSAPP_RECEITAS: '1', RECUPERACAO_RECEITAS: '1',
    MP_PUBLIC_KEY: 'teste', MP_WEBHOOK_SECRET: 'teste', RECEITAS_ATIVAS: '1',
    RECEITAS_DOWNLOAD_SECRET: 'a'.repeat(64), R2_ACCOUNT_ID: 'a'.repeat(32),
    R2_BUCKET: 'teste', R2_ACCESS_KEY_ID: 'teste', R2_SECRET_ACCESS_KEY: 'teste',
    QSTASH_CURRENT_SIGNING_KEY: 'teste', QSTASH_NEXT_SIGNING_KEY: 'teste',
  };
  const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  t.after(() => {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, env);
  const redis = new Map();
  const emails = new Map();
  const mensagens = [];
  const fila = [];
  const aprovados = new Set();
  const idDoCheckout = 'ORDPULSOCHECKOUTTESTE';
  const resposta = result => ({ ok: true, json: async () => result });
  globalThis.fetch = async (url, options) => {
    if (url === 'https://redis.example') {
      const [op, key, value, ...flags] = JSON.parse(options.body);
      if (op === 'GET') return resposta({ result: redis.get(key) ?? null });
      if (op === 'INCR') {
        const next = (redis.get(key) ?? 0) + 1;
        redis.set(key, next);
        return resposta({ result: next });
      }
      if (op === 'SET') {
        if (flags.includes('NX') && redis.has(key)) return resposta({ result: null });
        redis.set(key, value);
        return resposta({ result: 'OK' });
      }
    }
    if (url === 'https://api.mercadopago.com/v1/orders') {
      return resposta({
        id: idDoCheckout, status: 'action_required',
        transactions: { payments: [{
          date_of_expiration: new Date(Date.now() + 7200000).toISOString(),
          payment_method: { ticket_url: TICKET, qr_code: 'pix-test' },
        }] },
      });
    }
    if (url.startsWith('https://api.mercadopago.com/v1/orders/')) {
      return resposta({ status: aprovados.has(url.split('/').pop()) ? 'processed' : 'action_required',
        transactions: { payments: [{ payment_method: { qr_code: 'pix-test' } }] } });
    }
    if (url === 'https://api.resend.com/emails') {
      emails.set(options.headers['Idempotency-Key'], JSON.parse(options.body));
      return resposta({ id: 'msg' });
    }
    if (url === 'https://whatsapp.example/message/sendText/pulso') {
      mensagens.push(JSON.parse(options.body).text);
      return resposta({});
    }
    if (url.startsWith('https://qstash.upstash.io/v2/publish/')) {
      fila.push({ url, headers: options.headers });
      return resposta({});
    }
    throw new Error('Chamada inesperada: ' + url);
  };
  const criar = (id, autorizado) => redis.set('pulso:dev:chk_order:' + id, JSON.stringify({
    produto: 'receitas_essencial', metodo: 'pix', valor: '19.99',
    email: 'ana@example.com', whatsapp: '5521999999999', nome: 'Ana',
    pixPedido: { link: TICKET, venceEm: Date.now() + 3600000 },
    whatsappRecuperacaoAutorizado: autorizado, whatsappPedidoAutorizado: autorizado,
  }));
  const id = 'ORDPULSO1TESTE';
  criar(id, true);
  await enfileirarAvisoReceitas(id, 'confirmacao');
  await enfileirarAvisoReceitas(id, 'recuperacao');
  assert.match(fila[0].url, /\/confirmacao$/);
  assert.equal(fila[0].headers['Upstash-Delay'], undefined);
  assert.equal(fila[1].headers['Upstash-Delay'], '1800s');

  await Promise.all([executarConfirmacaoPix(id), executarConfirmacaoPix(id)]);
  assert.equal(mensagens.length, 1);
  assert.match(mensagens[0], /Pedido recebido/);
  assert.equal(emails.size, 1);
  assert.match(emails.get('pulso-confirmacao-pix-' + id).text, /Aguardando pagamento/);
  await executarLembreteWhatsAppReceitas(id);
  await executarLembreteWhatsAppReceitas(id);
  assert.equal(mensagens.length, 2);
  assert.match(mensagens[1], /único lembrete/);

  const semAutorizacao = 'ORDPULSO2TESTE';
  criar(semAutorizacao, false);
  await executarConfirmacaoPix(semAutorizacao);
  await executarLembreteWhatsAppReceitas(semAutorizacao);
  assert.equal(emails.size, 2);
  assert.equal(mensagens.length, 2);

  const pago = 'ORDPULSO3TESTE';
  criar(pago, true);
  aprovados.add(pago);
  await executarConfirmacaoPix(pago);
  await executarLembreteWhatsAppReceitas(pago);
  assert.equal(emails.size, 2);
  assert.equal(mensagens.length, 2);

  process.env.RECUPERACAO_RECEITAS = '0';
  let http, body;
  await pagar({
    method: 'POST', headers: {}, body: {
      produto: 'receitas_essencial', metodo: 'pix', email: 'ana@example.com',
      nome: 'Ana', whatsapp: '21999999999', whatsappAutorizado: true, whatsappRecuperacaoAutorizado: true,
    },
  }, { status(code) { http = code; return this; }, json(value) { body = value; } });
  const gravado = JSON.parse(redis.get('pulso:dev:chk_order:' + idDoCheckout));
  assert.equal(http, 200);
  assert.equal(body.pix.copiaECola, 'pix-test');
  assert.equal(gravado.pixPedido.link, TICKET);
  assert.equal(gravado.pixPedido.referencia, 'PULSO-000001');
  assert.match(gravado.pixPedido.retomada, /^[A-Za-z0-9_-]{24}$/);
  assert.match(mensagemPedidoPix(gravado, idDoCheckout), /checkout\.example\/receitas\/essencial#pedido=/);
  assert.match(prepararRecuperacaoReceitas(gravado, 'rec30').link, /#pedido=/);
  const consultar = (produto, token) => statusPedido({ method: 'GET', query: { produto, retomar: token } },
    { setHeader() {}, status(code) { http = code; return this; }, json(value) { body = value; } });
  await consultar('receitas_premium', gravado.pixPedido.retomada);
  assert.equal(http, 404);
  await consultar('receitas_essencial', gravado.pixPedido.retomada);
  assert.equal(http, 200);
  assert.equal(body.pix.copiaECola, 'pix-test');
  assert.equal(body.referencia, 'PULSO-000001');
  assert.equal(body.id, idDoCheckout);
  assert.equal(body.email, undefined);
  redis.set('pulso:dev:chk_order:' + idDoCheckout, JSON.stringify({
    ...gravado, pixPedido: { ...gravado.pixPedido, venceEm: Date.now() - 1000 },
  }));
  await consultar('receitas_essencial', gravado.pixPedido.retomada);
  assert.equal(http, 410);
  assert.equal(body.status, 'expirado');
  const repetido = await registrarDadosPixPedido({ id: idDoCheckout }, 'chk_order:' + idDoCheckout);
  assert.equal(repetido.referencia, gravado.pixPedido.referencia);
  const seguinte = await registrarDadosPixPedido({ id: 'ORDPULSOPROXIMO' }, 'chk_order:ORDPULSOPROXIMO');
  assert.equal(seguinte.referencia, 'PULSO-000002');
  assert.equal(gravado.whatsappPedidoAutorizado, true);
  assert.match(fila[2].url, new RegExp('/' + idDoCheckout + '/confirmacao$'));
});
