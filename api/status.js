// Polling do navegador: pergunta ao MP (fonte da verdade) e libera se aprovado.
import { processarPedido } from './_lib/pedido.js';
import { testarDashboard } from './_lib/dashboard.js';
import { precoTeste } from './_lib/produtos.js';

export default async function handler(req, res) {
  // Diagnóstico isolado, sem pedido, Redis, Mercado Pago ou gravação.
  if (req.query.dashboard_check === '1') {
    if (process.env.VERCEL_ENV !== 'preview') return res.status(404).json({ error: 'Não disponível' });
    if (req.method !== 'GET') return res.status(405).json({ error: 'Método não permitido' });
    res.setHeader('Cache-Control', 'private, no-store');
    const r = await testarDashboard();
    return res.status(200).json({
      ambiente: 'preview', destinoConfigurado: Boolean(process.env.DASHBOARD_URL),
      chaveConfigurada: Boolean(process.env.DASHBOARD_WEBHOOK_SECRET),
      modoTesteMP: process.env.MP_MODO_TESTE === '1', precoTeste: Boolean(precoTeste()),
      sondagem: { http: r.status ?? null, respostaOk: r.enviado === true }, gravacao: false
    });
  }
  const id = String(req.query.id || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!id) return res.status(400).json({ error: 'id ausente' });
  try {
    const r = await processarPedido(id);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ status: r.status });
  } catch (e) {
    console.error('status', e);
    return res.status(200).json({ status: 'pendente' });
  }
}
