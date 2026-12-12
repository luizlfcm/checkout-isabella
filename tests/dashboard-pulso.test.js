import assert from 'node:assert/strict';
import test from 'node:test';
import { notificarDashboard, notificarStatus } from '../api/_lib/dashboard.js';
import testar from '../api/mp-webhook.js';

test('dashboard recebe o mesmo produto em status, compra e reembolso, somente em produção', async (t) => {
  const ambiente = {
    VERCEL_ENV: 'production', DASHBOARD_URL: 'https://dash.example.invalid',
    DASHBOARD_WEBHOOK_SECRET: 'fixture-pulso-nao-e-uma-chave-real',
    MP_MODO_TESTE: '0', PRECO_TESTE_CENTAVOS: '',
  };
  const anterior = Object.fromEntries(Object.keys(ambiente).map(chave => [chave, process.env[chave]]));
  const fetchOriginal = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetchOriginal;
    for (const [chave, valor] of Object.entries(anterior)) {
      if (valor === undefined) delete process.env[chave];
      else process.env[chave] = valor;
    }
  });
  Object.assign(process.env, ambiente);
  const recebidos = [];
  globalThis.fetch = async (url, { body, headers }) => {
    assert.equal(url, ambiente.DASHBOARD_URL + '/api/webhooks/checkout');
    assert.equal(headers['x-checkout-secret'], ambiente.DASHBOARD_WEBHOOK_SECRET);
    recebidos.push(JSON.parse(body));
    return Response.json({ ok: true, checkout: 'pulso', gravacao: false });
  };
  const pedido = 'ORDPULSOLOCAL';
  const reg = {
    produto: 'receitas_premium', valor: '37.80', metodo: 'pix',
    criadoEm: '2026-12-11T20:00:00Z', atrib: { utm_campaign: 'teste' },
  };
  const itens = [{ produto_id: 9400002, valor: 29.90 }, { produto_id: 9400003, valor: 7.90 }];
  await notificarStatus(pedido, reg, itens, 'pendente');
  await notificarDashboard('PURCHASE_APPROVED', pedido, reg, itens);
  await notificarDashboard('PURCHASE_REFUNDED', pedido, reg, itens);
  assert.deepEqual(recebidos.map(x => x.evento), ['ORDER_STATUS', 'PURCHASE_APPROVED', 'PURCHASE_REFUNDED']);
  assert.ok(recebidos.every(x => x.produto === reg.produto && x.valor === 37.80 &&
    x.criadoEm === reg.criadoEm && x.itens.length === 2 && x.atrib.utm_campaign === 'teste'));

  process.env.VERCEL_ENV = 'preview';
  assert.equal((await notificarDashboard('PURCHASE_APPROVED', pedido, reg, itens)).semTentar, true);
  process.env.VERCEL_ENV = 'production';
  process.env.MP_MODO_TESTE = '1';
  assert.equal((await notificarStatus(pedido, reg, itens, 'aprovado')).semTentar, true);
  process.env.MP_MODO_TESTE = '0';
  assert.equal((await notificarDashboard('PURCHASE_APPROVED', pedido, { ...reg, produto: 'firme' }, itens)).semTentar, true);
  assert.equal(recebidos.length, 3);

  const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  await testar({ method: 'POST', query: { diagnostico: 'dashboard' }, headers: {} }, res);
  assert.equal(res.code, 401);
  await testar({ method: 'POST', query: { diagnostico: 'dashboard' }, headers: { 'x-checkout-secret': ambiente.DASHBOARD_WEBHOOK_SECRET } }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.gravacao, false);
  assert.deepEqual(recebidos.at(-1), { evento: 'INTEGRATION_CHECK', catalogo: true, meta: false });
});
