import { timingSafeEqual } from 'node:crypto';
import { testarDashboard } from './_lib/dashboard.js';

// Sondagem autenticada do caminho de produção. Nunca cria pedidos ou vendas.
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  if (req.method !== 'POST') return res.status(405).json({ ok: false });
  const esperado = Buffer.from(process.env.DASHBOARD_WEBHOOK_SECRET || '');
  const recebido = Buffer.from(String(req.headers?.['x-checkout-secret'] || ''));
  if (esperado.length < 24 || recebido.length !== esperado.length || !timingSafeEqual(esperado, recebido)) {
    return res.status(401).json({ ok: false });
  }
  const resultado = await testarDashboard({ meta: req.body?.meta === true });
  if (!resultado.enviado || resultado.resposta?.checkout !== 'pulso' || resultado.resposta?.gravacao !== false) {
    return res.status(502).json({ ok: false, statusDashboard: resultado.status ?? null });
  }
  return res.status(200).json(resultado.resposta);
}
