// Polling do navegador: pergunta ao MP (fonte da verdade) e libera se aprovado.
import { chaveRegistro, processarPedido, statusDetalhado } from './_lib/pedido.js';
import { chaveRetomadaPix, resumoPedidoPix, TOKEN_RETOMADA_PIX } from './_lib/pedido-pix.js';
import { cmd } from './_lib/redis.js';
import { mpFetch } from './_lib/mp.js';
import { ehReceitas } from './_lib/receitas.js';

async function retomarPix(req, res) {
  const token = req.query.retomar;
  const produto = req.query.produto;
  if (typeof token !== 'string' || !TOKEN_RETOMADA_PIX.test(token) || !ehReceitas(produto)) {
    return res.status(404).json({ status: 'indisponivel' });
  }
  try {
    const id = await cmd(['GET', chaveRetomadaPix(token)]);
    const raw = id && await cmd(['GET', chaveRegistro(id)]);
    const reg = raw ? JSON.parse(raw) : null;
    if (!reg || reg.produto !== produto || reg.metodo !== 'pix' || reg.pixPedido?.retomada !== token) {
      return res.status(404).json({ status: 'indisponivel' });
    }

    const { ok, data } = await mpFetch('/v1/orders/' + encodeURIComponent(id));
    if (!ok) return res.status(503).json({ status: 'indisponivel' });
    const status = statusDetalhado(data);
    if (status === 'aprovado') {
      await processarPedido(id);
      return res.status(200).json({ id, status, valor: Number(reg.valor), metaAdsAllowed:(reg.metaAdsAllowed??reg.metaConsentimento)===true, metaConsentimento: reg.metaConsentimento===true });
    }
    if (status !== 'pendente' || reg.pixPedido.venceEm <= Date.now()) {
      return res.status(410).json({ status: status === 'pendente' ? 'expirado' : status });
    }
    const pm = data.transactions?.payments?.[0]?.payment_method;
    if (!pm?.qr_code) return res.status(503).json({ status: 'indisponivel' });
    return res.status(200).json({
      id, status, valor: reg.valor, referencia: resumoPedidoPix(reg, id).referencia,
      pix: { copiaECola: pm.qr_code, qrBase64: pm.qr_code_base64 || '' },
    });
  } catch {
    return res.status(503).json({ status: 'indisponivel' });
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).end();
  if (req.query.retomar !== undefined) return retomarPix(req, res);
  const id = String(req.query.id || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!id) return res.status(400).json({ error: 'id ausente' });
  try {
    const r = await processarPedido(id);
    return res.status(200).json({ status: r.status, ...(r.status==='aprovado' && !r.ignorado ? { valor: r.valor, metaAdsAllowed:(r.metaAdsAllowed??r.metaConsentimento)===true, metaConsentimento: r.metaConsentimento===true } : {}) });
  } catch (e) {
    console.error('status', e);
    return res.status(200).json({ status: 'pendente' });
  }
}
