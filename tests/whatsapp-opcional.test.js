import test from 'node:test';
import assert from 'node:assert/strict';
import pagar from '../api/pagar.js';
import { processarPedido } from '../api/_lib/pedido.js';
import { executarEntregaWhatsApp } from '../api/processar-entrega.js';
import { entregaWhatsAppAutorizada } from '../api/_lib/receitas.js';

test('ambos os planos: Pix e cartão sem telefone, entrega por e-mail e WhatsApp apenas por opt-in', async () => {
  const config = {
    RECEITAS_ATIVAS:'1', MP_ACCESS_TOKEN:'teste', MP_PUBLIC_KEY:'teste', MP_WEBHOOK_SECRET:'teste',
    KV_REST_API_URL:'https://redis.test', KV_REST_API_TOKEN:'teste',
    RESEND_API_KEY:'teste', EMAIL_FROM:'Pulso <teste@example.com>',
    R2_ACCOUNT_ID:'a'.repeat(32), R2_BUCKET:'guias', R2_ACCESS_KEY_ID:'teste', R2_SECRET_ACCESS_KEY:'teste',
    RECEITAS_DOWNLOAD_SECRET:'b'.repeat(64), CHECKOUT_URL:'https://checkout.test',
    EVOLUTION_API_URL:'https://evolution.test', EVOLUTION_API_KEY:'teste', EVOLUTION_INSTANCE:'teste',
    QSTASH_TOKEN:'teste', QSTASH_CURRENT_SIGNING_KEY:'teste', QSTASH_NEXT_SIGNING_KEY:'teste',
    RECUPERACAO_RECEITAS:'0', DASHBOARD_URL:'', MP_MODO_TESTE:'0', VERCEL_ENV:'test'
  };
  const old = Object.fromEntries(Object.keys(config).map(k => [k,process.env[k]]));
  const original = globalThis.fetch;
  const redis = new Map(), calls = [], orders = new Map(), emails = [], fila = [];
  const json = data => ({ok:true,status:200,json:async()=>data});
  try {
    Object.assign(process.env,config);
    globalThis.fetch = async (url,opt={}) => {
      calls.push(String(url));
      if(url===config.KV_REST_API_URL){
        const [op,key,value,...args]=JSON.parse(opt.body);
        if(op==='GET')return json({result:redis.get(key)??null});
        if(op==='SET'){
          if(args.includes('NX')&&redis.has(key))return json({result:null});
          redis.set(key,value);return json({result:'OK'});
        }
        if(op==='DEL'){redis.delete(key);return json({result:1});}
        if(op==='INCR'){const n=Number(redis.get(key)||0)+1;redis.set(key,n);return json({result:n});}
      }
      if(url==='https://api.mercadopago.com/v1/orders'){
        const id='ORD_TESTE_'+String(orders.size+1).padStart(4,'0');
        const payment=JSON.parse(opt.body).transactions.payments[0];
        const order={id,status:payment.payment_method.id==='pix'?'pending':'processed',transactions:{payments:[payment]}};
        orders.set(id,order);
        return json(order);
      }
      if(String(url).startsWith('https://api.mercadopago.com/v1/orders/'))return json(orders.get(String(url).split('/').pop()));
      if(url==='https://api.resend.com/emails'){emails.push(JSON.parse(opt.body));return json({id:'mail'+emails.length});}
      if(String(url).startsWith('https://qstash.upstash.io/v2/publish/')){fila.push(String(url));return json({messageId:'msg'+fila.length});}
      throw new Error('Requisição inesperada: '+url);
    };
    async function buy(produto, metodo, autorizado, whatsapp) {
      const res={statusCode:0,status(n){this.statusCode=n;return this},json(b){this.body=b;return this}};
      await pagar({method:'POST',headers:{},body:{produto,metodo,nome:'Ana Teste',email:'ana@example.com',
        whatsapp,whatsappAutorizado:autorizado,whatsappRecuperacaoAutorizado:true,
        ...(metodo==='card'?{card:{token:'fake',payment_method_id:'visa',cpf:'52998224725',installments:1}}:{})}},res);
      return res;
    }
    for(const plano of ['receitas_essencial','receitas_premium']){
      for(const metodo of ['pix','card']){
        const res=await buy(plano,metodo,false,'21999999999');
        assert.equal(res.statusCode,200);
        const id=res.body.id;
        const reg=JSON.parse(redis.get('pulso:dev:chk_order:'+id));
        assert.equal(reg.whatsapp,'');
        assert.equal(reg.whatsappAutorizado,false);
        assert.equal(reg.whatsappRecuperacaoAutorizado,false);
        if(metodo==='pix'){orders.get(id).status='processed';await processarPedido(id);}
        assert.equal((await executarEntregaWhatsApp(id)).motivo,'WhatsApp não autorizado');
        assert.ok(redis.has('pulso:dev:chk_receitas_access:'+id));
        assert.doesNotMatch(emails.at(-1).html,/Os PDFs também são enviados como documentos pelo WhatsApp/);
      }
      const antes=orders.size;
      assert.equal((await buy(plano,'pix',true,'123')).statusCode,400);
      assert.equal(orders.size,antes);
      const res=await buy(plano,'pix',true,'21999999999');
      assert.equal(res.statusCode,200);
      const reg=JSON.parse(redis.get('pulso:dev:chk_order:'+res.body.id));
      assert.equal(reg.whatsapp,'5521999999999');
      assert.equal(reg.whatsappAutorizado,true);
      assert.equal(reg.whatsappRecuperacaoAutorizado,true);
      orders.get(res.body.id).status='processed';await processarPedido(res.body.id);
      assert.match(emails.at(-1).html,/Os PDFs também são enviados como documentos pelo WhatsApp/);
    }
    assert.equal(emails.length,6);
    assert.equal(fila.length,2);
    assert.equal(entregaWhatsAppAutorizada({produto:'receitas_essencial',whatsapp:'5521999999999'}),true);
    assert.equal(entregaWhatsAppAutorizada({produto:'receitas_essencial',whatsapp:'5521999999999',whatsappAutorizado:false}),false);
  } finally {
    globalThis.fetch=original;
    for(const [k,v] of Object.entries(old))v==null?delete process.env[k]:process.env[k]=v;
  }
});
