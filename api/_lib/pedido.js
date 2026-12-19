// Processa um pedido do Mercado Pago: consulta a verdade na API do MP e
// libera/remove acesso no Upstash. Idempotente — webhook, polling e retorno do
// cartão podem chamar à vontade.
import { createHash } from 'crypto';
import { attemptCapi, enqueueCapi, transientMeta } from './capi-retry.js';
import { cmd } from './redis.js';
import { definirAcessos } from './entrega.js';
import { mpFetch } from './mp.js';
import { PRODUTOS, calcular, envId, metaPixelId } from './produtos.js';
import { notificarDashboard, notificarStatus } from './dashboard.js';
import { enviarEntrega, enviarReembolso } from './email.js';
import { cancelarRecuperacao } from './recuperacao.js';
import { chaveCompradorReceitas } from './desconto-recuperacao.js';
import { ehReceitas, definirAcessoReceitas, entregaWhatsAppAutorizada } from './receitas.js';
import { enfileirarWhatsApp, enfileirarTarefaPedido } from './fila-whatsapp.js';
import { entregarEmailPedido } from './email-pedido.js';

const APROVADO = ['processed', 'accredited'];
const REEMBOLSO = ['refunded', 'charged_back', 'chargeback']; // reembolso parcial NÃO remove acesso

export const chaveRegistro = (id) => `chk_order:${id}`;

export async function salvarRegistro(id, reg) {
  await cmd(['SET', chaveRegistro(id), JSON.stringify(reg), 'EX', String(60 * 60 * 24 * 30)]);
}

export function statusSimples(order) {
  const s = String(order?.status || '').toLowerCase();
  const det = String(order?.transactions?.payments?.[0]?.status_detail || '').toLowerCase();
  if (APROVADO.includes(s) || det === 'accredited') return 'aprovado';
  if (REEMBOLSO.includes(s)) return 'reembolsado';
  if (['canceled', 'cancelled', 'expired', 'failed', 'rejected'].includes(s)) return 'falhou';
  return 'pendente';
}

// Status detalhado para a aba "Checkout" do dashboard (statusSimples continua decidindo a liberação).
export function statusDetalhado(order) {
  const s = statusSimples(order);
  if (s !== 'falhou') return s;
  const o = String(order?.status || '').toLowerCase();
  if (o === 'expired') return 'expirado';
  if (o === 'canceled' || o === 'cancelled') return 'cancelado';
  return 'recusado';
}

// Avisa o dashboard quando o status do pedido muda (uma vez por status; se o envio falhar, a próxima consulta tenta de novo).
export async function registrarStatus(orderId, reg, status, detalhe = '') {
  try {
    const chave = `chk_st:${orderId}`;
    if ((await cmd(['GET', chave])) === status) return true;
    const r = await notificarStatus(orderId, reg, itensDoPedido(reg), status, detalhe);
    if (r.enviado) await cmd(['SET', chave, status, 'EX', String(60 * 60 * 24 * 90)]);
    else if (!r.semTentar) console.warn('pedido: status não enviado ao dashboard', { orderId, status, motivo: r.motivo, http: r.status });
    return r.enviado || r.semTentar === true;
  } catch (e) { console.error('pedido: registrarStatus', e?.message); return false; }
}

async function anotarCapi(id, info) {
  // Guarda por 7 dias o resultado do envio ao Meta de cada venda (chave chk_capi:<pedido> no Redis), para diagnóstico: os logs da Vercel só mostram 1 hora.
  try { await cmd(['SET', `chk_capi:${id}`, JSON.stringify({ ...info, quando: new Date().toISOString() }), 'EX', String(60 * 60 * 24 * 7)]); } catch (e) { /* só diagnóstico */ }
}

async function capiPurchase(reg, id, eventTime) {
  // Exatamente o mesmo ID usado pelo Pixel do navegador (inclusive nos dois planos de receitas).
  const pixel = metaPixelId(reg.produto);
  const tok = process.env[`META_CAPI_TOKEN_${envId(reg.produto)}`] || (String(reg.produto).startsWith('receitas_') ? process.env.META_CAPI_TOKEN_RECEITAS : '') || process.env.META_CAPI_TOKEN;
  if (!pixel || !tok) { console.warn('capi: pixel/token ausente', { produto: reg.produto, temPixel: !!pixel, temToken: !!tok }); await anotarCapi(id, { resultado: 'nao_enviado', motivo: 'pixel ou token ausente', temPixel: !!pixel, temToken: !!tok }); return 'rejected'; }
  const sha = (v) => createHash('sha256').update(String(v).trim().toLowerCase()).digest('hex');
  const body = {
    data: [{
      event_name: 'Purchase',
      event_time: eventTime,
      event_id: `purchase_${id}`,
      action_source: 'website',
      event_source_url: reg.url || undefined,
      user_data: {
        em: [sha(reg.email)],
        fbp: reg.fbp || undefined,
        fbc: reg.fbc || undefined,
        client_ip_address: reg.ip || undefined,
        client_user_agent: reg.ua || undefined,
        fn: reg.nome ? [sha(String(reg.nome).split(/\s+/)[0])] : undefined,
        country: [sha('br')],
      },
      custom_data: { currency: 'BRL', value: Number(reg.valor), content_name: PRODUTOS[reg.produto]?.nome },
    }],
  };
  const testCode = process.env[`META_TEST_CODE_${envId(reg.produto)}`] || process.env.META_TEST_CODE;
  if (testCode) body.test_event_code = testCode;
  try {
    const r = await fetch(`https://graph.facebook.com/v26.0/${pixel}/events?access_token=${encodeURIComponent(tok)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || Number(j?.events_received)!==1) { console.error('capi: Meta recusou o Purchase', { produto: reg.produto, status: r.status, erro: j?.error?.message }); await anotarCapi(id, { resultado: 'recusado', http: r.status, erro: j?.error?.message || '', produto: reg.produto, pixel }); }
    else { console.log('capi: Purchase enviado', { produto: reg.produto, recebidos: j?.events_received }); await anotarCapi(id, { resultado: 'enviado', recebidos: j?.events_received, produto: reg.produto, pixel, modoTeste: !!testCode }); }
    return r.ok && Number(j?.events_received)===1 ? 'ok' : transientMeta(r.status,j) || r.ok ? 'retry' : 'rejected';
  } catch (e) {
    console.error('capi: falha de rede', e?.message);
    await anotarCapi(id, { resultado: 'erro_rede', erro: String(e?.message || e) });
    return 'retry';
  }
}

// Itens do pedido para o dashboard (registros antigos, sem "itens", são recalculados).
const itensDoPedido = (reg) => reg.itens || calcular(reg.produto, reg.bumps || [], reg.desconto === 'saida10', reg.avulso || '')?.itens || [];

// Marca o evento apenas depois que o dashboard confirma a gravação idempotente.
// Guarda a origem do PRIMEIRO pedido aprovado do e-mail (só de compra pelo funil, nunca de link avulso do app) e devolve a etiqueta desta venda.
async function origemDoCliente(orderId, reg) {
  try {
    const email = String(reg.email || '').trim().toLowerCase();
    if (!email) return {};
    const chave = `chk_orig:${email}`;
    if (!reg.avulso) await cmd(['SET', chave, JSON.stringify({ pedido: orderId, produto: reg.produto, atrib: reg.atrib || {}, data: new Date().toISOString() }), 'NX']).catch(() => {});
    const raw = await cmd(['GET', chave]).catch(() => null);
    const orig = raw ? JSON.parse(raw) : null;
    const outroPedido = !!orig && orig.pedido !== orderId;
    const tipoApp = reg.avulso ? String(reg.avulso) : '';
    const recompra = !tipoApp && outroPedido;
    return { tipoApp, recompra, atribCliente: (tipoApp || recompra) && outroPedido ? (orig.atrib || {}) : {} };
  } catch (e) { return {}; }
}

async function avisarDashboard(evento, orderId, reg, chave, data) {
  try {
    if (await cmd(['GET', chave])) return true;
    const recuperada = evento === 'PURCHASE_APPROVED' && (!!reg.atribRecuperacao?.utm_source || !!(await cmd(['GET', `chk_recup:${orderId}`]).catch(() => null)));
    const origem = evento === 'PURCHASE_APPROVED' ? await origemDoCliente(orderId, reg) : {};
    const r = await notificarDashboard(evento, orderId, reg, itensDoPedido(reg), { recuperada, ...origem, data });
    console.log('pedido: dashboard', { orderId, evento, enviado: r.enviado, motivo: r.motivo, status: r.status });
    if (r.enviado) await cmd(['SET', chave, '1', 'EX', String(60 * 60 * 24 * 90)]);
    return r.enviado || r.semTentar === true;
  } catch (erro) {
    console.error('pedido: falha ao sincronizar dashboard', { orderId, evento, motivo: erro?.message });
    return false;
  }
}

export async function processarPedido(orderId, { repetirDashboard = false } = {}) {
  const { ok, data: order } = await mpFetch(`/v1/orders/${encodeURIComponent(orderId)}`);
  if (!ok) throw new Error(`MP order ${orderId} indisponível`);
  const status = statusSimples(order);

  const raw = await cmd(['GET', chaveRegistro(orderId)]);
  if (!raw) return { status, ignorado: true }; // pedido que não é deste checkout
  const reg = JSON.parse(raw);
  const produto = PRODUTOS[reg.produto];
  if (!produto) return { status, ignorado: true };

  const statusNoDashboard = await registrarStatus(orderId, reg, statusDetalhado(order), order?.transactions?.payments?.[0]?.status_detail);
  let eventoNoDashboard = true;
  let emailSemFila = false;

  if (status === 'aprovado') {
    if (ehReceitas(reg.produto)) await definirAcessoReceitas(orderId, reg, true);
    else await definirAcessos(reg.email, reg.flags, true, orderId); // Programa FIRME
    const primeira = await cmd(['SET', `chk_paid:${orderId}`, '1', 'NX', 'EX', String(60 * 60 * 24 * 90)]);
    console.log('pedido: aprovado, acesso liberado', { orderId, produto: reg.produto, flags: reg.flags, primeiraConfirmacao: !!primeira });
    // Links avulsos (compra de dentro do app, de quem já é aluno) não vão para a API de Conversões da Meta, para não distorcer a otimização dos anúncios (CAPI_AVULSOS=1 liga).
    // Respeitar a opção de publicidade; isso NÃO interfere na entrega dos PDFs.
    if ((!reg.avulso || process.env.CAPI_AVULSOS === '1') &&
        (!ehReceitas(reg.produto) || (reg.metaAdsAllowed??reg.metaConsentimento) === true)) {
      try { const result=await attemptCapi(String(orderId),reg,capiPurchase,!!primeira); if(result==='retry') await enqueueCapi(String(orderId)); }
      catch(e){console.error('capi: fila/estado indisponível',e?.message);}
    }
    // Recuperação de vendas: cancela lembretes pendentes e registra se esta venda foi recuperada.
    if (ehReceitas(reg.produto)) {
      // Comprou qualquer plano de receitas: cessar recuperação de ambos.
      for (const sku of ['receitas_essencial', 'receitas_premium']) {
        await cmd(['SET', chaveCompradorReceitas(sku, reg.email), '1', 'EX', String(60 * 60 * 24 * 90)]);
      }
      const rec1 = await cancelarRecuperacao('receitas_essencial', reg.email);
      const rec2 = await cancelarRecuperacao('receitas_premium', reg.email);
      if (primeira && (rec1.recuperada || rec2.recuperada)) {
        await cmd(['SET', `chk_recup:${orderId}`, '1', 'EX', String(60 * 60 * 24 * 90)]).catch(() => {});
      }
    } else {
      const rc = await cancelarRecuperacao(reg.produto, reg.email, reg.avulso);
      if (primeira && rc.recuperada) {
        await cmd(['SET', `chk_recup:${orderId}`, '1', 'EX', String(60 * 60 * 24 * 90)]).catch(() => {});
      }
    }
    // E-mail de entrega: uma única vez por pedido; se falhar, libera a trava para tentar de novo.
    if (ehReceitas(reg.produto)) {
      let entregue;
      try { entregue = await entregarEmailPedido(orderId, reg); }
      catch { entregue = { ok: false }; }
      if (!entregue.ok) {
        try { await enfileirarTarefaPedido(orderId, 'email'); }
        catch (e) { emailSemFila = true; console.error('pedido: não foi possível agendar reenvio de e-mail', { orderId, erro:e?.message }); }
      }
    } else {
    const mailTrava = await cmd(['SET', `chk_mail:${orderId}`, '1', 'NX', 'EX', String(60 * 60 * 24 * 90)]);
    if (mailTrava) {
      try {
        const r = await enviarEntrega(reg, orderId);
        console.log('pedido: e-mail de entrega', { orderId, enviado: r.enviado, motivo: r.motivo });
        if (!r.enviado) await cmd(['DEL', `chk_mail:${orderId}`]);
      } catch (e) { console.error('email entrega', e); await cmd(['DEL', `chk_mail:${orderId}`]).catch(() => {}); }
    }
    }
    if (entregaWhatsAppAutorizada(reg)) {
      // A aprovação não espera a Evolution enviar até 12 PDFs. O QStash
      // persiste a tarefa, enquanto a entrega idempotente roda em outra função.
      // Falha ao colocar na fila lança erro para permitir reprocessar o pedido.
      const fila = await enfileirarWhatsApp(orderId);
      console.log('pedido: WhatsApp agendado', { orderId, ...fila });
    }
    const atualizado = Date.parse(order.last_updated_date);
    eventoNoDashboard = await avisarDashboard('PURCHASE_APPROVED', orderId, reg, `chk_dash:${orderId}`,
      Number.isFinite(atualizado) ? new Date(atualizado).toISOString() : undefined);
  } else if (status === 'reembolsado') {
    if (ehReceitas(reg.produto)) await definirAcessoReceitas(orderId, reg, false);
    else await definirAcessos(reg.email, reg.flags, false, orderId);
    console.log('pedido: reembolsado, acesso removido', { orderId, produto: reg.produto });
    const trava = await cmd(['SET', `chk_refmail:${orderId}`, '1', 'NX', 'EX', String(60 * 60 * 24 * 90)]);
    if (trava) {
      try {
        const r = await enviarReembolso(reg);
        console.log('pedido: e-mail de reembolso', { orderId, enviado: r.enviado, motivo: r.motivo });
        if (!r.enviado) await cmd(['DEL', `chk_refmail:${orderId}`]);
      } catch (e) { console.error('email reembolso', e); await cmd(['DEL', `chk_refmail:${orderId}`]).catch(() => {}); }
    }
    eventoNoDashboard = await avisarDashboard('PURCHASE_REFUNDED', orderId, reg, `chk_dashref:${orderId}`);
  }
  // O webhook pode ser repetido pelo Mercado Pago sem bloquear a tela de sucesso do comprador.
  if (repetirDashboard && ehReceitas(reg.produto) && (!statusNoDashboard || !eventoNoDashboard || emailSemFila)) {
    throw new Error('Dashboard ou fila de e-mail não confirmou o evento da Pulso');
  }
  return { status, email: reg.email, ...(status==='aprovado' ? { valor: Number(reg.valor), metaAdsAllowed:(reg.metaAdsAllowed??reg.metaConsentimento)===true, metaConsentimento: reg.metaConsentimento===true } : {}) };
}

// Apenas a fila autenticada. Não repete entrega ou notificações.
export async function retryCapiPurchase(id){
  const raw=await cmd(['GET',chaveRegistro(id)]); if(!raw||!await cmd(['GET','chk_paid:'+id]))return 'done';
  const reg=JSON.parse(raw); if((reg.avulso&&process.env.CAPI_AVULSOS!=='1')||(ehReceitas(reg.produto)&&(reg.metaAdsAllowed??reg.metaConsentimento)!==true))return 'done';
  const {ok,data}=await mpFetch('/v1/orders/'+encodeURIComponent(id)); if(!ok)return 'retry'; if(statusSimples(data)!=='aprovado')return 'done';
  return attemptCapi(id,reg,capiPurchase);
}
