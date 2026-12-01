import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/testar-mp.js';

const variaveis = ['VERCEL_ENV','MP_MODO_TESTE','RECUPERACAO','RECEITAS_ATIVAS',
  'TESTE_MP_SECRET','MP_ACCESS_TOKEN','MP_PUBLIC_KEY'];

function response() {
  return { code: 0, body: null, setHeader() {}, status(code) { this.code=code; return this; },
    json(data) { this.body=data; return this; } };
}

test('Pix sandbox exige Preview e segredo, sem Redis/entrega/pagamento real', async () => {
  const antes = Object.fromEntries(variaveis.map(k => [k, process.env[k]]));
  const fetchAnterior = globalThis.fetch;
  const requisicoes = [];
  const segredo = 'senha-teste-' + 'x'.repeat(50);
  try {
    Object.assign(process.env, {
      VERCEL_ENV:'preview', MP_MODO_TESTE:'1', RECUPERACAO:'0',
      RECEITAS_ATIVAS:'0', TESTE_MP_SECRET:segredo,
      MP_ACCESS_TOKEN:'sandbox-ficticio', MP_PUBLIC_KEY:'publica-ficticia'
    });
    globalThis.fetch = async (url, options={}) => {
      requisicoes.push(String(url));
      assert.match(String(url), /^https:\/\/api\.mercadopago\.com\/v1\/orders/);
      assert.equal(options.headers.Authorization, 'Bearer sandbox-ficticio');
      if (options.method === 'POST') {
        const req = JSON.parse(options.body);
        assert.equal(req.payer.first_name, 'APRO');
        assert.match(req.payer.email, /^testuser\d+@testuser\.com$/);
        assert.equal(req.total_amount, '10.00');
        assert.match(req.external_reference, /^homologacao_isabella_/);
        assert.equal(req.transactions.payments[0].payment_method.id,'pix');
        return {ok:true,status:201,json:async()=>({id:'ORD1234567890',status:'action_required'})};
      }
      return {ok:true,status:200,json:async()=>({
        id:'ORD1234567890',status:'processed',
        external_reference:'homologacao_isabella_teste',
        transactions:{payments:[{status_detail:'accredited'}]}
      })};
    };

    const naoAutorizado = response();
    await handler({method:'POST',headers:{},body:{acao:'criar'}},naoAutorizado);
    assert.equal(naoAutorizado.code,401);
    assert.equal(requisicoes.length,0);

    const autorizado = { 'x-test-secret': segredo };
    const criado = response();
    await handler({method:'POST',headers:autorizado,body:{acao:'criar'}},criado);
    assert.equal(criado.code,200);
    assert.equal(criado.body.id,'ORD1234567890');
    assert.equal(criado.body.status,'action_required');
    assert.match(criado.body.prova,/^[a-f0-9]{64}$/);

    const consultaSemProva = response();
    await handler({method:'POST',headers:autorizado,body:{
      acao:'consultar',id:criado.body.id,prova:'a'.repeat(64)
    }},consultaSemProva);
    assert.equal(consultaSemProva.code,403);

    const consultado = response();
    await handler({method:'POST',headers:autorizado,body:{
      acao:'consultar',id:criado.body.id,prova:criado.body.prova
    }},consultado);
    assert.equal(consultado.code,200);
    assert.equal(consultado.body.status,'processed');
    assert.equal(consultado.body.detalhe,'accredited');
    assert.equal(requisicoes.length,2);
    assert.equal(requisicoes.some(u=>/evolution|resend|qstash|redis|supabase|facebook/.test(u)),false);

    process.env.VERCEL_ENV='production';
    const producao = response();
    await handler({method:'POST',headers:autorizado,body:{acao:'criar'}},producao);
    assert.equal(producao.code,404);
    process.env.VERCEL_ENV='preview';
    process.env.RECUPERACAO='1';
    const recuperacao = response();
    await handler({method:'POST',headers:autorizado,body:{acao:'criar'}},recuperacao);
    assert.equal(recuperacao.code,404);
    process.env.RECUPERACAO='0';
    process.env.RECEITAS_ATIVAS='1';
    const comVendas = response();
    await handler({method:'POST',headers:autorizado,body:{acao:'criar'}},comVendas);
    assert.equal(comVendas.code,404);
  } finally {
    globalThis.fetch=fetchAnterior;
    for (const [k,v] of Object.entries(antes)) {
      if(v === undefined) delete process.env[k]; else process.env[k]=v;
    }
  }
});
