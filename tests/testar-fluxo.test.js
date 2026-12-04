import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/testar-fluxo.js';

const keys=['VERCEL_ENV','MP_MODO_TESTE','RECEITAS_ATIVAS','TESTE_ENTREGA_ATIVO',
 'TESTE_ENTREGA_SECRET','TESTE_ENTREGA_EMAIL','TESTE_ENTREGA_WHATSAPP',
 'MP_ACCESS_TOKEN','MP_PUBLIC_KEY','MP_WEBHOOK_SECRET',
 'R2_ACCOUNT_ID','R2_BUCKET','R2_ACCESS_KEY_ID','R2_SECRET_ACCESS_KEY',
 'QSTASH_TOKEN','QSTASH_CURRENT_SIGNING_KEY','QSTASH_NEXT_SIGNING_KEY',
 'RESEND_API_KEY','EVOLUTION_API_URL','EVOLUTION_API_KEY','EVOLUTION_INSTANCE',
 'KV_REST_API_URL','KV_REST_API_TOKEN','CHECKOUT_URL','RECEITAS_DOWNLOAD_SECRET',
 'VERCEL_AUTOMATION_BYPASS_SECRET','META_PIXEL_ID','META_PIXEL_ID_RECEITAS_PREMIUM'];
const reply=()=>({code:0,body:null,setHeader(){},status(n){this.code=n;return this},json(x){this.body=x;return this}});
const id='ORDTESTEINTEGRADO123456789';
test('homologação integrada só aceita Preview autorizado, token de teste e destinatários fixos',async()=>{
 const old=Object.fromEntries(keys.map(k=>[k,process.env[k]])), orig=globalThis.fetch;
 const urls=[], emails=[], redis=new Map();
 try{
  Object.assign(process.env,{
   VERCEL_ENV:'preview',MP_MODO_TESTE:'1',RECEITAS_ATIVAS:'0',TESTE_ENTREGA_ATIVO:'1',
   TESTE_ENTREGA_SECRET:'senha-teste-com-mais-de-trinta-e-dois-caracteres',
   TESTE_ENTREGA_EMAIL:'teste@example.test',TESTE_ENTREGA_WHATSAPP:'21999999999',
   MP_ACCESS_TOKEN:'token-mp-sandbox-mock',MP_PUBLIC_KEY:'public-test',
   MP_WEBHOOK_SECRET:'segredo-webhook-teste',
   QSTASH_TOKEN:'qstash-mock',QSTASH_CURRENT_SIGNING_KEY:'assinatura-mock',
   QSTASH_NEXT_SIGNING_KEY:'proxima-mock',
   RESEND_API_KEY:'resend-mock',EVOLUTION_API_URL:'https://evo.mock.invalid',EVOLUTION_API_KEY:'evo-mock',EVOLUTION_INSTANCE:'mock',
   KV_REST_API_URL:'https://redis.mock.invalid',KV_REST_API_TOKEN:'redis-mock',
   CHECKOUT_URL:'https://preview.mock.invalid',RECEITAS_DOWNLOAD_SECRET:'abcdef'.repeat(10),
   VERCEL_AUTOMATION_BYPASS_SECRET:'bypass-mock',
   R2_ACCOUNT_ID:'a'.repeat(32),R2_BUCKET:'materiais-privados',
   R2_ACCESS_KEY_ID:'R2MOCK',R2_SECRET_ACCESS_KEY:'r2-test-secret-only',
   META_PIXEL_ID:'',META_PIXEL_ID_RECEITAS_PREMIUM:'',
  });
  globalThis.fetch=async(url,opts={})=>{
   const u=String(url);urls.push(u);
   if(u==='https://redis.mock.invalid'){
    const args=JSON.parse(opts.body),[op,k,v]=args;
    if(op==='GET')return {ok:true,json:async()=>({result:redis.get(k)??null})};
    if(op==='SET'){
     if(args.includes('NX')&&redis.has(k))return {ok:true,json:async()=>({result:null})};
     redis.set(k,v);return {ok:true,json:async()=>({result:'OK'})};
    }
    if(op==='DEL'){redis.delete(k);return {ok:true,json:async()=>({result:1})};}
    throw Error('Redis operation unexpected');
   }
   if(u==='https://api.mercadopago.com/v1/orders'&&opts.method==='POST'){
    const p=JSON.parse(opts.body);
    assert.equal(p.payer.first_name,'APRO');
    assert.match(p.payer.email,/^testuser\d+@testuser\.com$/);
    assert.equal(p.total_amount,'10.00');
    assert.match(p.external_reference,/^homologacao_integrada_pulso_/);
    return {ok:true,status:201,json:async()=>({id,status:'action_required'})};
   }
   if(u==='https://api.mercadopago.com/v1/orders/'+id&&opts.method==='GET')
    return {ok:true,status:200,json:async()=>({id,status:'processed',transactions:{payments:[{status_detail:'accredited'}]}})};
   if(u==='https://api.resend.com/emails'){
    emails.push(JSON.parse(opts.body));return {ok:true,json:async()=>({id:'resend-mock'})};
   }
   if(u.startsWith('https://qstash.upstash.io/v2/publish/'))
    return {ok:true,json:async()=>({messageId:'qstash-mock'})};
   throw Error('REDE NAO PERMITIDA: '+u);
  };
  const bad=reply();
  await handler({method:'POST',headers:{},body:{acao:'iniciar'}},bad);
  assert.equal(bad.code,401);
  assert.deepEqual(urls,[]);
  const headers={'x-test-secret':process.env.TESTE_ENTREGA_SECRET};
  const noConfirmation=reply();
  await handler({method:'POST',headers,body:{acao:'iniciar'}},noConfirmation);
  assert.equal(noConfirmation.code,400);
  const created=reply();
  await handler({method:'POST',headers,body:{acao:'iniciar',confirmacao:'AUTORIZO_SANDBOX_E_ENVIO_TESTE',email:'outra@example.test',whatsapp:'5511999999999'}},created);
  assert.equal(created.code,200);
  assert.equal(created.body.id,id);
  assert.match(created.body.prova,/^[0-9a-f]{64}$/);
  assert.equal(JSON.parse(redis.get('chk_order:'+id)).email,'teste@example.test');
  assert.equal(JSON.parse(redis.get('chk_order:'+id)).whatsapp,'5521999999999');
  assert.equal(JSON.parse(redis.get('chk_order:'+id)).testeHomologacao,true);
  const repeated=reply();
  await handler({method:'POST',headers,body:{acao:'iniciar',confirmacao:'AUTORIZO_SANDBOX_E_ENVIO_TESTE'}},repeated);
  assert.equal(repeated.code,409);
  const wrong=reply();
  await handler({method:'POST',headers,body:{acao:'consultar',id,prova:'a'.repeat(64)}},wrong);
  assert.equal(wrong.code,403);
  const status=reply();
  await handler({method:'POST',headers,body:{acao:'consultar',id,prova:created.body.prova}},status);
  assert.equal(status.code,200);
  assert.equal(status.body.pagamento,'aprovado');
  assert.equal(status.body.pdfs,12);
  assert.equal(status.body.emailSolicitado,true);
  assert.equal(status.body.filaQStash,true);
  assert.equal(emails.length,1);
  assert.match(emails[0].html,/HOMOLOGAÇÃO SANDBOX/);
  assert.match(emails[0].html,/links diretos do R2 válidos por 24 horas/);
  assert.match(emails[0].text,/links diretos de teste do R2 expiram em 24 horas/i);
  assert.match(emails[0].html,/X-Amz-Expires=86400/);
  assert.ok(emails[0].text.includes('.r2.cloudflarestorage.com/'));
  assert.doesNotMatch(emails[0].text,/preview\.mock\.invalid\/api\/baixar-receitas/);
  assert.doesNotMatch(emails[0].html,/bypass-mock/);
  assert.equal((emails[0].html.match(/ABRIR E BAIXAR PDF/g)||[]).length,12);
  assert.equal(urls.some(u=>u.includes('facebook.com')||u.includes('/cancel')),false);
  process.env.VERCEL_ENV='production';
  const prod=reply();
  await handler({method:'POST',headers,body:{acao:'iniciar',confirmacao:'AUTORIZO_SANDBOX_E_ENVIO_TESTE'}},prod);
  assert.equal(prod.code,404);
 }finally{
  globalThis.fetch=orig;
  for(const [k,v]of Object.entries(old))if(v==null)delete process.env[k];else process.env[k]=v;
 }
});
