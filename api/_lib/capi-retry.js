// Retentativas isoladas da entrega: QStash recebe somente o ID interno e assinatura.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { cmd } from './redis.js';
const ORIGIN = 'https://pagamento.isabellabianchi.com.br';
const ID = /^[A-Za-z0-9_-]{1,100}$/;
const TTL = '172800';
const key = id => 'chk_capi_job:' + id;
const sign = id => createHmac('sha256', process.env.QSTASH_TOKEN || '').update('pulso-capi-v1:'+id).digest('hex');
export function validRetry(b) {
  if (process.env.VERCEL_ENV !== 'production' || !process.env.QSTASH_TOKEN || !ID.test(String(b?.capiRetry||'')) || !/^[a-f0-9]{64}$/.test(String(b?.signature||''))) return false;
  return timingSafeEqual(Buffer.from(b.signature,'hex'), Buffer.from(sign(b.capiRetry),'hex'));
}
async function read(id) { const raw=await cmd(['GET',key(id)]); return raw ? JSON.parse(raw) : null; }
async function save(id,s) { await cmd(['SET',key(id),JSON.stringify(s),'EX',TTL]); }
export async function attemptCapi(id, reg, send, first=false) {
  if (process.env.VERCEL_ENV !== 'production' || !ID.test(String(id))) return 'ignored';
  if(first) await cmd(['SET',key(id),JSON.stringify({time:Math.floor(Date.now()/1000),status:'pending',attempts:0}),'NX','EX',TTL]);
  let s=await read(id);
  if(!s || s.status!=='pending') return 'done';
  if(Date.now()/1000-s.time>86400 || s.attempts>=6) { await save(id,{...s,status:'exhausted'}); return 'done'; }
  const lock='chk_capi_lock:'+id;
  if(!await cmd(['SET',lock,'1','NX','EX','60'])) return 'busy';
  try {
    s=await read(id); if(!s || s.status!=='pending') return 'done';
    s.attempts++; await save(id,s);
    const result=await send(reg,id,s.time);
    s.status=result==='ok'?'sent':result==='retry'?'pending':'rejected';
    await save(id,s);
    return s.status==='pending'?'retry':'done';
  } finally { await cmd(['DEL',lock]).catch(()=>{}); }
}
export async function enqueueCapi(id) {
  if(process.env.VERCEL_ENV!=='production'||!process.env.QSTASH_TOKEN) return;
  const base=String(process.env.QSTASH_URL||'https://qstash.upstash.io').replace(/\/+$/,'');
  if(!/^https:\/\/qstash(?:-(?:us-east-1|eu-central-1))?\.upstash\.io$/.test(base)) throw Error('QStash URL inválida');
  const lock='chk_capi_queue:'+id;
  if(!await cmd(['SET',lock,'1','NX','EX','3600']))return;
  try {
    const r=await fetch(base+'/v2/publish/'+ORIGIN+'/api/evento',{method:'POST',headers:{Authorization:'Bearer '+process.env.QSTASH_TOKEN,'Content-Type':'application/json','Upstash-Delay':'30s','Upstash-Retries':'3','Upstash-Deduplication-Id':'pulso-capi-'+id},body:JSON.stringify({capiRetry:id,signature:sign(id)}),signal:AbortSignal.timeout(5000)});
    if(!r.ok)throw Error('QStash HTTP '+r.status);
  } catch(e){await cmd(['DEL',lock]).catch(()=>{});throw e;}
}
export function transientMeta(status,j) {return status===408||status===429||status>=500||j?.error?.is_transient===true;}
