import { createHash } from 'node:crypto';
import { cmd } from './redis.js';

const TTL = '2592000';
const chave = email => 'chk_atrib_origem:' + createHash('sha256').update(email).digest('hex');
const campos = ['utm_source','utm_medium','utm_campaign','utm_content','utm_term','utm_id','src','sck','fbclid','ref','qsid','origem'];
function limpa(entrada, adsAllowed) {
  const result = {};
  for (const k of campos) {
    if (k === 'fbclid' && !adsAllowed) continue;
    const v = String(entrada?.[k] ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0,200);
    if (v) result[k] = v;
  }
  return result;
}
// Uma recuperação mantém a última origem de aquisição conhecida; o canal de
// recuperação vai separado no registro e no payload bruto do dashboard.
export async function atribuirPedidoReceitas(email, entrada, adsAllowed) {
  const atual = limpa(entrada, adsAllowed);
  const recuperacao = atual.utm_source?.toLowerCase() === 'recuperacao';
  if (recuperacao) {
    try {
      const raw = await cmd(['GET', chave(email)]);
      const origem = raw ? limpa(JSON.parse(raw), adsAllowed) : {};
      if (Object.keys(origem).length) return { atrib: origem, atribRecuperacao: atual };
    } catch (e) { console.warn('atribuição: origem indisponível', e?.message); }
    return { atrib: atual, atribRecuperacao: atual };
  }
  // Uma visita sem UTM não apaga a origem conhecida; um novo clique identificado
  // substitui a origem antiga. Identificador publicitário recusado não é salvo.
  if (Object.keys(atual).length) {
    try { await cmd(['SET', chave(email), JSON.stringify(atual), 'EX', TTL]); }
    catch (e) { console.warn('atribuição: não foi possível guardar origem', e?.message); }
  }
  return { atrib: atual, atribRecuperacao: {} };
}
