// Repassa eventos do navegador (PageView, ViewContent, InitiateCheckout, AddPaymentInfo) ao Meta pela
// API de Conversões, com o MESMO event_id do pixel do navegador (o Meta deduplica).
// O Purchase é enviado em outro ponto (pedido.js), quando o pagamento é confirmado.
import { createHash } from 'crypto';
import { cmd } from './_lib/redis.js';
import { validRetry } from './_lib/capi-retry.js';
import { retryCapiPurchase } from './_lib/pedido.js';
import { PRODUTOS, envId, metaPixelId } from './_lib/produtos.js';

const PERMITIDOS = new Set(['PageView', 'ViewContent', 'Lead', 'InitiateCheckout', 'AddPaymentInfo']);
const sha = (v) => createHash('sha256').update(String(v).trim().toLowerCase()).digest('hex');

// O link de recuperação pode ter e-mail e cupom pessoal em query. Nunca enviar
// esses dados em event_source_url da CAPI das receitas; preservar só origem e rota.
export function urlSemDadosDeCompra(valor) {
  try {
    const u = new URL(String(valor || ''));
    if (u.protocol !== 'https:') return undefined;
    return (u.origin + u.pathname).slice(0, 300);
  } catch { return undefined; }
}

export default async function handler(req, res) {
  // A PV e o quiz ficam em outro domínio e chamam esta rota (beacon text/plain, sem preflight).
  res.setHeader('Access-Control-Allow-Origin', process.env.QUIZ_ORIGIN || '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).end();
  try {
    const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    if(b.capiRetry){if(!validRetry(b))return res.status(401).end();const result=await retryCapiPurchase(String(b.capiRetry));return res.status(['retry','busy'].includes(result)?503:200).end();}
    if(process.env.VERCEL_ENV!=='production')return res.status(204).end();
    const id = String(b.produto || '');
    const p = PRODUTOS[id];
    const evento = String(b.evento || '');
    const eid = String(b.id || '');
    if (!p || !PERMITIDOS.has(evento) || !/^[A-Za-z0-9_-]{6,60}$/.test(eid)) return res.status(204).end();
    // Para a Pulso, respeitar a preferência de publicidade: não compartilhar
    // identificadores, IP, navegação ou e-mail com a API de Conversões.
    if (id.startsWith('receitas_') && (b.metaAdsAllowed??b.metaConsentimento) !== true) return res.status(204).end();

    if(id.startsWith('receitas_')){
      const source=urlSemDadosDeCompra(b.url||req.headers.referer);
      const origin=source&&new URL(source).origin;
      const pv=origin==='https://receitas.isabellabianchi.com.br';
      if(!origin||(!pv&&origin!=='https://pagamento.isabellabianchi.com.br')||(req.headers.origin&&req.headers.origin!==origin))return res.status(204).end();
      // A expansão da CAPI à PV depende da categoria/permissões confirmadas no Gerenciador de Eventos.
      if(pv&&(process.env.META_RECEITAS_PV_CAPI_ALLOWED!=='1'||!['PageView','ViewContent'].includes(evento)))return res.status(204).end();
      const bucket='chk_meta_rate:'+sha(String(req.headers['x-forwarded-for']||'').split(',')[0]+':'+id)+':'+Math.floor(Date.now()/60000);
      await cmd(['SET',bucket,'0','NX','EX','120']);
      if(Number(await cmd(['INCR',bucket]))>90)return res.status(429).end();
    }
    const pixel = metaPixelId(id);
    const tok = process.env[`META_CAPI_TOKEN_${envId(id)}`] || (id.startsWith('receitas_') ? process.env.META_CAPI_TOKEN_RECEITAS : '') || process.env.META_CAPI_TOKEN;
    if (!pixel || !tok) return res.status(204).end();

    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const user = { client_user_agent: String(req.headers['user-agent'] || '').slice(0, 250), country: [sha('br')] };
    if (ip) user.client_ip_address = ip;
    if (b.fbp) user.fbp = String(b.fbp).slice(0, 100);
    if (b.fbc) user.fbc = String(b.fbc).slice(0, 150);
    const email = String(b.email || '').trim().toLowerCase();
    if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 120) user.em = [sha(email)];
    const fn = String(b.nome || '').trim().split(/\s+/)[0];
    if (fn && fn.length <= 40) user.fn = [sha(fn)];

    const evt = {
      event_name: evento,
      event_time: Math.floor(Date.now() / 1000),
      event_id: eid,
      action_source: 'website',
      event_source_url: id.startsWith('receitas_')
        ? urlSemDadosDeCompra(b.url || req.headers.referer)
        : String(b.url || req.headers.referer || '').slice(0, 300) || undefined,
      user_data: user,
    };
    const valor = Number(b.valor);
    if (evento !== 'PageView' && evento !== 'ViewContent' && evento !== 'Lead' && valor > 0 && valor < 10000) {
      evt.custom_data = { currency: 'BRL', value: valor, content_name: p.nome };
    }
    const body = { data: [evt] };
    const testCode = process.env[`META_TEST_CODE_${envId(id)}`] || process.env.META_TEST_CODE;
    if (testCode) body.test_event_code = testCode;

    const r = await fetch(`https://graph.facebook.com/v26.0/${pixel}/events?access_token=${encodeURIComponent(tok)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      console.error('capi evento: Meta recusou', { evento, produto: id, status: r.status, erro: j?.error?.message });
    }
  } catch (e) {
    console.error('capi evento: falha', e?.message);
    if(req.body?.capiRetry || (typeof req.body==='string' && req.body.includes('capiRetry')))return res.status(503).end();
  }
  return res.status(204).end();
}
