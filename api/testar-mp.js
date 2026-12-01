// Verificação isolada do Mercado Pago sandbox. Não registra pedidos,
// não usa Redis e não chama QStash, Evolution, Resend ou Meta.
// Apenas para deployments Preview explicitamente configurados.
import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { mpFetch } from './_lib/mp.js';

const seguro = () =>
  process.env.VERCEL_ENV === 'preview' &&
  process.env.MP_MODO_TESTE === '1' &&
  process.env.RECUPERACAO === '0' &&
  process.env.RECEITAS_ATIVAS !== '1';

function segredo() { return String(process.env.TESTE_MP_SECRET || ''); }

function autorizado(req) {
  const esperado = segredo();
  const recebido = String(req.headers?.['x-test-secret'] || '');
  return esperado.length >= 32 && esperado.length <= 256 &&
    recebido.length === esperado.length &&
    timingSafeEqual(Buffer.from(recebido), Buffer.from(esperado));
}

function prova(id) {
  return createHmac('sha256', segredo()).update(id).digest('hex');
}

const ORDER_RE = /^[A-Za-z0-9_-]{8,100}$/;
const erroMP = (status) => ({ error: 'Mercado Pago sandbox retornou HTTP ' + status + '. Confira credenciais de teste e os logs da Vercel.' });

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido' });
  if (!seguro()) return res.status(404).json({ error: 'Homologação indisponível.' });
  if (!autorizado(req)) return res.status(401).json({ error: 'Senha de homologação inválida.' });
  if (!process.env.MP_ACCESS_TOKEN || !process.env.MP_PUBLIC_KEY) {
    return res.status(412).json({ error: 'Credenciais de teste não configuradas no Preview.' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    if (body.acao === 'criar') {
      const idem = randomUUID();
      const pedido = {
        type: 'online',
        processing_mode: 'automatic',
        total_amount: '10.00',
        external_reference: 'homologacao_isabella_' + idem,
        description: 'Teste de integração - sem entrega de produtos',
        payer: { email: 'testuser' + randomInt(100000000, 999999999) + '@testuser.com', first_name: 'APRO' },
        transactions: { payments: [{ amount: '10.00', payment_method: { id: 'pix', type: 'bank_transfer' }, expiration_time: 'PT2H' }] },
      };
      const r = await mpFetch('/v1/orders', { method: 'POST', body: pedido, idem });
      if (!r.ok || !r.data?.id) return res.status(502).json(erroMP(r.status));
      const id = String(r.data.id);
      if (!ORDER_RE.test(id)) return res.status(502).json({ error: 'ID inesperado do pedido de teste.' });
      return res.status(200).json({ ok: true, id, prova: prova(id), status: String(r.data.status || 'desconhecido') });
    }
    if (body.acao === 'consultar') {
      const id = String(body.id || '');
      const p = String(body.prova || '');
      if (!ORDER_RE.test(id) || !/^[a-f0-9]{64}$/i.test(p)) {
        return res.status(400).json({ error: 'Consulta inválida.' });
      }
      if (!timingSafeEqual(Buffer.from(p, 'hex'), Buffer.from(prova(id), 'hex'))) {
        return res.status(403).json({ error: 'Consulta não autorizada.' });
      }
      const r = await mpFetch('/v1/orders/' + encodeURIComponent(id));
      if (!r.ok || !r.data?.id) return res.status(502).json(erroMP(r.status));
      if (!String(r.data.external_reference || '').startsWith('homologacao_isabella_')) {
        return res.status(403).json({ error: 'Pedido fora da homologação.' });
      }
      return res.status(200).json({
        ok: true, status: String(r.data.status || 'desconhecido'),
        detalhe: String(r.data.transactions?.payments?.[0]?.status_detail || ''),
      });
    }
    return res.status(400).json({ error: 'Ação inválida.' });
  } catch (err) {
    console.error('sandbox MP: erro de homologação', String(err?.message || err).slice(0, 150));
    return res.status(503).json({ error: 'Falha temporária no teste do Mercado Pago.' });
  }
}
