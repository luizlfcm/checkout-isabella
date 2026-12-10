import { testarDashboard } from './_lib/dashboard.js';
import { precoTeste } from './_lib/produtos.js';

export default async function handler(req, res) {
  if (process.env.VERCEL_ENV !== 'preview') return res.status(404).json({ error: 'Não disponível' });
  if (req.method !== 'GET') return res.status(405).json({ error: 'Método não permitido' });
  res.setHeader('Cache-Control', 'private, no-store');
  const r = await testarDashboard();
  return res.status(200).json({
    ambiente: 'preview',
    destinoConfigurado: Boolean(process.env.DASHBOARD_URL),
    chaveConfigurada: Boolean(process.env.DASHBOARD_WEBHOOK_SECRET),
    modoTesteMP: process.env.MP_MODO_TESTE === '1',
    precoTeste: Boolean(precoTeste()),
    sondagem: { http: r.status ?? null, respostaOk: r.enviado === true },
    gravacao: false
  });
}
