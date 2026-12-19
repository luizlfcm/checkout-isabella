// Avisa o dashboard de vendas (Ads x Faturamento) das vendas/reembolsos e do status dos pedidos do checkout próprio.
// Configuração (Vercel): DASHBOARD_URL (ex.: https://seu-dashboard.vercel.app) e
// DASHBOARD_WEBHOOK_SECRET (o mesmo valor de CHECKOUT_WEBHOOK_SECRET_PULSO no dashboard).
// Eventos financeiros ficam restritos ao checkout das Receitas em produção.
import { precoTeste } from './produtos.js';

async function enviar(corpo, timeoutMs = 8000) {
  const base = String(process.env.DASHBOARD_URL || '').trim().replace(/\/$/, '');
  const segredo = process.env.DASHBOARD_WEBHOOK_SECRET;
  const sondagem = corpo.evento === 'INTEGRATION_CHECK';
  if (!sondagem && (process.env.VERCEL_ENV !== 'production' || precoTeste() || process.env.MP_MODO_TESTE === '1')) {
    return { enviado: false, motivo: 'modo de teste ou fora de produção', semTentar: true };
  }
  if (!sondagem && !['receitas_essencial', 'receitas_premium'].includes(corpo.produto)) {
    return { enviado: false, motivo: 'produto fora da integração Pulso', semTentar: true };
  }
  if (!base || !segredo) return { enviado: false, motivo: 'dashboard não configurado' };
  try {
    const r = await fetch(`${base}/api/webhooks/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-checkout-secret': segredo },
      body: JSON.stringify(corpo),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) console.error('dashboard: recusou', { evento: corpo.evento, orderId: corpo.pedido, status: r.status });
    return { enviado: r.ok, status: r.status, ...(sondagem ? { resposta: await r.json().catch(() => null) } : {}) };
  } catch (e) {
    console.error('dashboard: falha', e?.message);
    return { enviado: false, motivo: String(e?.message || e) };
  }
}

export function notificarDashboard(evento, orderId, reg, itens, extra = {}) {
  return enviar({
    evento, pedido: orderId, produto: reg.produto, itens, email: reg.email, nome: reg.nome || '', metodo: reg.metodo || 'pix',
    valor: Number(reg.valor), parcelas: reg.parcelas || 1, criadoEm: reg.criadoEm,
    data: extra.data || new Date().toISOString(), recuperada: !!extra.recuperada, atrib: reg.atrib || {}, atribRecuperacao: reg.atribRecuperacao || {},
    tipoApp: extra.tipoApp || '', recompra: !!extra.recompra, atribCliente: extra.atribCliente || {},
  });
}

export function testarDashboard({ meta = false } = {}) {
  return enviar({ evento: 'INTEGRATION_CHECK', catalogo: true, meta: meta === true }, 16000);
}

// Status do pedido (para a aba "Checkout" do dashboard): pendente, aprovado, recusado, expirado, cancelado, reembolsado.
// Timeout curto: este envio pode acontecer enquanto o cliente espera o Pix; se falhar, a próxima consulta do pedido tenta de novo.
export function notificarStatus(orderId, reg, itens, status, detalhe = '') {
  return enviar({
    evento: 'ORDER_STATUS', pedido: orderId, status, detalhe: String(detalhe || '').slice(0, 80),
    produto: reg.produto, itens, valor: Number(reg.valor), parcelas: reg.parcelas || 1,
    email: reg.email, nome: reg.nome || '', metodo: reg.metodo || 'pix',
    criadoEm: reg.criadoEm || new Date().toISOString(), data: new Date().toISOString(), atrib: reg.atrib || {}, atribRecuperacao: reg.atribRecuperacao || {},
  }, 2500);
}
