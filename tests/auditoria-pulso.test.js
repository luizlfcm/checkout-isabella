import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import pagar from '../api/pagar.js';
import worker, { executarReenvioEmail, executarPendenciaPix } from '../api/processar-entrega.js';
import { destinoTarefaPedido } from '../api/_lib/fila-whatsapp.js';
import { processarPedido } from '../api/_lib/pedido.js';
import { atribuirPedidoReceitas } from '../api/_lib/atribuicao.js';

test('produção simulada: Pix rápido, fila autenticada, e-mail retomado, recuperação e atribuição preservadas', async t => {
  const env = {
    VERCEL_ENV:'production', RECEITAS_ATIVAS:'0', RECEITAS_PRODUCAO_ATIVAS:'1', MP_MODO_TESTE:'0', MP_ACCESS_TOKEN:'fixture', MP_PUBLIC_KEY:'fixture', MP_WEBHOOK_SECRET:'fixture',
    KV_REST_API_URL:'https://redis.test', KV_REST_API_TOKEN:'fixture', RESEND_API_KEY:'fixture', R2_ACCOUNT_ID:'a'.repeat(32), R2_BUCKET:'pdfs', R2_ACCESS_KEY_ID:'fixture', R2_SECRET_ACCESS_KEY:'fixture', RECEITAS_DOWNLOAD_SECRET:'x'.repeat(64),
    CHECKOUT_URL:'https://checkout.test', EVOLUTION_API_URL:'https://evolution.test', EVOLUTION_API_KEY:'fixture', EVOLUTION_INSTANCE:'fixture',
    QSTASH_URL:'https://qstash.upstash.io', QSTASH_TOKEN:'fixture', QSTASH_CURRENT_SIGNING_KEY:'fixture', QSTASH_NEXT_SIGNING_KEY:'fixture2',
    RECUPERACAO_RECEITAS:'1', RECUPERACAO_WHATSAPP_RECEITAS:'1', DASHBOARD_URL:'https://dash.test', DASHBOARD_WEBHOOK_SECRET:'fixture'
  };
  const old = Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  const orig = globalThis.fetch; t.after(()=>{ globalThis.fetch=orig; for(const [k,v] of Object.entries(old)) v==null?delete process.env[k]:process.env[k]=v; });
  Object.assign(process.env, env);
  const kv=new Map(), orders=new Map(), mail=[], queue=[], dash=[];
  const json = (j,status=200)=>new Response(JSON.stringify(j),{status,headers:{'Content-Type':'application/json'}});
  let failMail=true, failPendencia=false;
  globalThis.fetch=async(url,o={})=>{
    url=String(url);
    if(url===env.KV_REST_API_URL){
      const [op,key,v,...args]=JSON.parse(o.body);
      if(op==='GET') return json({result:kv.get(key)??null});
      if(op==='SET'){if(args.includes('NX')&&kv.has(key))return json({result:null});kv.set(key,v);return json({result:'OK'});}
      if(op==='DEL'){kv.delete(key);return json({result:1});}
      if(op==='INCR'){const n=Number(kv.get(key)||0)+1;kv.set(key,n);return json({result:n});}
    }
    if(url==='https://api.mercadopago.com/v1/orders'){
      const b=JSON.parse(o.body); const id='ORD_TEST_PULSO_'+String(orders.size+1);
      const order={id,status:'pending',created_date:new Date().toISOString(),transactions:{payments:[{...b.transactions.payments[0],payment_method:{id:'pix',qr_code:'PIX_SIMULADO',qr_code_base64:'AA=='}}]}};
      orders.set(id,order);return json(order);
    }
    if(url.startsWith('https://api.mercadopago.com/v1/orders/')) return json(orders.get(url.split('/').at(-1)));
    if(url.startsWith('https://qstash.upstash.io/v2/publish/')){
      queue.push({url,body:o.body,headers:o.headers});
      if(failPendencia&&url.endsWith('/pendencia')) return json({},503);
      return json({messageId:'job'+queue.length});
    }
    if(url==='https://api.resend.com/emails'){
      const body=JSON.parse(o.body);mail.push({body,headers:o.headers});
      if(!body.scheduled_at&&failMail){failMail=false;return json({message:'simulado'},503);}
      return json({id:'mail'+mail.length});
    }
    if(url.includes('api.resend.com/emails/')&&url.endsWith('/cancel')) return json({});
    if(url==='https://dash.test/api/webhooks/checkout'){dash.push(JSON.parse(o.body));return json({ok:true});}
    throw new Error('URL inesperada no mock: '+url);
  };
  const resp=()=>({statusCode:0,status(n){this.statusCode=n;return this},setHeader(){},json(b){this.body=b;return this}});
  async function buy(email,atrib={}){
    const r=resp();await pagar({method:'POST',headers:{},body:{produto:'receitas_essencial',metodo:'pix',nome:'Ana Teste',email,whatsappAutorizado:false,atrib,metaAdsAllowed:false}},r);return r;
  }
  const r=await buy('ana@example.test',{utm_source:'facebook',utm_campaign:'campanha1',utm_content:'criativo1'});
  assert.equal(r.statusCode,200);
  assert.equal(r.body.pix.copiaECola,'PIX_SIMULADO');
  const id=r.body.id;
  assert.equal(mail.length,0,'nenhum Resend na resposta do Pix');
  assert.equal(dash.length,0,'dashboard fica para worker');
  assert.ok(queue.some(q=>q.url.endsWith('/pendencia')&&q.body===''));
  let res=resp();await worker({method:'POST',headers:{},query:{pedido:id,tarefa:'pendencia'}},res);assert.equal(res.statusCode,401);
  const token=(destino)=>{
    const now=Math.floor(Date.now()/1000);
    const a=Buffer.from(JSON.stringify({alg:'HS256',typ:'JWT'})).toString('base64url');
    const b=Buffer.from(JSON.stringify({iss:'Upstash',sub:destino,nbf:now-1,exp:now+60,body:createHash('sha256').update('').digest('base64url')})).toString('base64url');
    return a+'.'+b+'.'+createHmac('sha256','fixture').update(a+'.'+b).digest('base64url');
  };
  res=resp();await worker({method:'POST',headers:{'upstash-signature':token(destinoTarefaPedido(id,'pendencia'))},query:{pedido:id,tarefa:'pendencia'}},res);
  assert.equal(res.statusCode,200);
  assert.equal(mail.filter(m=>m.body.scheduled_at).length,3);
  assert.ok(queue.some(q=>q.url.endsWith('/confirmacao')));
  assert.equal(dash[0].evento,'ORDER_STATUS');
  orders.get(id).status='processed';
  await processarPedido(id);
  assert.ok(queue.some(q=>q.url.endsWith('/email')),'falha do Resend agenda reenvio');
  assert.equal(kv.has('pulso:chk_mail:'+id),false);
  assert.equal((await executarReenvioEmail(id)).ok,true);
  assert.equal(kv.get('pulso:chk_mail:'+id),'1');
  const qtd=mail.length;assert.equal((await executarReenvioEmail(id)).ok,true);assert.equal(mail.length,qtd);
  const enviados=mail.filter(m=>!m.body.scheduled_at);
  assert.equal(enviados[0].headers['Idempotency-Key'],enviados[1].headers['Idempotency-Key']);
  const r2=await buy('ana@example.test',{utm_source:'recuperacao',utm_medium:'email',utm_campaign:'rec24h'});
  const reg=JSON.parse(kv.get('pulso:chk_order:'+r2.body.id));
  assert.equal(reg.atrib.utm_campaign,'campanha1');
  assert.equal(reg.atribRecuperacao.utm_campaign,'rec24h');
  assert.equal(reg.atribRecuperacao.utm_medium,'email');
  await atribuirPedidoReceitas('privacidade@example.test',{utm_source:'facebook',fbclid:'id-teste'},true);
  const rec=await atribuirPedidoReceitas('privacidade@example.test',{utm_source:'recuperacao'},false);
  assert.equal(rec.atrib.fbclid,undefined,'recusa atual não propaga identificador de anúncio antigo');
  // Fila indisponível: resposta ainda retorna Pix e o caminho legado mantém a recuperação.
  failPendencia=true;
  const n=mail.length;
  const fallback=await buy('outra@example.test');
  assert.equal(fallback.statusCode,200);
  assert.equal(mail.length,n+3);
  assert.equal((await executarPendenciaPix('ORD_INEXISTENTE')).ok,false);
});
