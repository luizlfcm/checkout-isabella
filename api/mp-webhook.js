// Webhook do Mercado Pago (evento "Order"). Valida assinatura, reconsulta o pedido
// na API do MP e libera/remove acesso. Sempre idempotente.
import { timingSafeEqual } from 'node:crypto';
import { testarDashboard } from './_lib/dashboard.js';
import { assinaturaOk } from './_lib/mp.js';
import { processarPedido } from './_lib/pedido.js';

// Sondagem autenticada do caminho de produção. Nunca cria pedidos ou vendas.
async function diagnosticarDashboard(req, res, body) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  const esperado = Buffer.from(process.env.DASHBOARD_WEBHOOK_SECRET || '');
  const recebido = Buffer.from(String(req.headers?.['x-checkout-secret'] || ''));
  if (esperado.length < 24 || recebido.length !== esperado.length || !timingSafeEqual(esperado, recebido)) {
    return res.status(401).json({ ok: false });
  }
  const resultado = await testarDashboard({ meta: body.meta === true });
  if (!resultado.enviado || resultado.resposta?.checkout !== 'pulso' || resultado.resposta?.gravacao !== false) {
    return res.status(502).json({ ok: false, statusDashboard: resultado.status ?? null });
  }
  return res.status(200).json(resultado.resposta);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido' });
  // Assinatura obrigatória por padrão; MP_WEBHOOK_STRICT=0 só em diagnóstico local.
  const estrito = process.env.MP_WEBHOOK_STRICT !== '0';

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  if (req.query?.diagnostico === 'dashboard') return diagnosticarDashboard(req, res, body);
  const dataId = req.query['data.id'] || body?.data?.id || '';
  const assinaturaValida = assinaturaOk(req, dataId);
  if (!assinaturaValida) {
    if (estrito) return res.status(401).json({ error: 'Assinatura inválida' });
    console.warn('webhook: assinatura inválida, processando mesmo assim (modo não estrito)');
  }
  if (!dataId) return res.status(200).json({ ok: true, ignored: true });

  try {
    const r = await processarPedido(dataId, { repetirDashboard: true });
    return res.status(200).json({ ok: true, ...r });
  } catch (e) {
    console.error('mp-webhook', e);
    return res.status(500).json({ ok: false }); // MP tenta de novo
  }
}
