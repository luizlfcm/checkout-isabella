// Prova isolada do QStash: publicação, chamada assinada de volta e Redis.
// Nunca cria pedidos, libera PDFs, chama Mercado Pago, Evolution ou Resend.
// Só funciona durante a homologação, protegida pela mesma chave do teste de entrega.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { cmd } from './_lib/redis.js';
import { assinaturaQStashValida } from './_lib/fila-whatsapp.js';

const ID_RE = /^QT[a-f0-9]{32}$/;
const CHAVE = (id) => 'chk_qstash_teste:' + id;
const ATIVO = () => process.env.TESTE_ENTREGA_ATIVO === '1' && process.env.RECEITAS_ATIVAS !== '1';

function autorizado(req) {
  const esperado = String(process.env.TESTE_ENTREGA_SECRET || '');
  const recebido = String(req.headers?.['x-test-secret'] || '');
  if (esperado.length < 32 || recebido.length !== esperado.length || recebido.length > 256) return false;
  return timingSafeEqual(Buffer.from(esperado), Buffer.from(recebido));
}

function destino(id) {
  const base = String(process.env.CHECKOUT_URL || '').replace(/\/$/, '');
  if (!base.startsWith('https://') || !ID_RE.test(id)) throw new Error('Destino do teste inválido');
  return base + '/api/testar-fila?probe=' + id;
}

// Mantém o motivo devolvido pela API do QStash sem revelar credenciais no navegador.
async function motivoSeguroQStash(res, bypass) {
  const corpo = String(await res.text().catch(() => '')).slice(0, 4096);
  let msg = corpo;
  try {
    const json = JSON.parse(corpo);
    msg = typeof json?.error === 'string' ? json.error :
      typeof json?.message === 'string' ? json.message : corpo;
  } catch { /* resposta não JSON */ }
  for (const segredo of [bypass, process.env.QSTASH_TOKEN, process.env.KV_REST_API_TOKEN]) {
    if (typeof segredo === 'string' && segredo.length >= 8) msg = msg.split(segredo).join('[oculto]');
  }
  msg = msg.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [oculto]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[url]')
    .replace(/[A-Za-z0-9+/_=-]{48,}/g, '[oculto]')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim().slice(0, 240);
  return msg || 'sem descrição da API';
}

async function publicar() {
  if (!process.env.QSTASH_TOKEN || !process.env.QSTASH_CURRENT_SIGNING_KEY || !process.env.QSTASH_NEXT_SIGNING_KEY) {
    return { status: 412, body: { error: 'Credenciais do QStash incompletas.' } };
  }

  const bypass = String(process.env.VERCEL_AUTOMATION_BYPASS_SECRET || '').trim();
  if (!bypass) {
    return { status: 412, body: { error: 'Chave de automação da Vercel indisponível neste deployment Preview. Confirme a variável de sistema e faça um novo deploy.' } };
  }

  const id = 'QT' + randomBytes(16).toString('hex');
  const trava = await cmd(['SET', 'chk_qstash_teste:limite', id, 'NX', 'EX', '3600']);
  if (trava !== 'OK') return { status: 429, body: { error: 'Já houve teste da fila recentemente. Aguarde uma hora.' } };

  try {
    await cmd(['SET', CHAVE(id), 'pendente', 'EX', '900']);
    const r = await fetch('https://qstash.upstash.io/v2/publish/' + destino(id), {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + String(process.env.QSTASH_TOKEN).trim(),
        'Content-Type': 'text/plain',
        'Upstash-Method': 'POST',
        'Upstash-Delay': '3s',
        'Upstash-Retries': '2',
        'Upstash-Deduplication-Id': 'teste-' + id,
        // QStash repassa o segredo apenas para o endpoint Vercel protegido.
        'Upstash-Forward-x-vercel-protection-bypass': bypass,
        // Não expor o segredo de automação nos logs de mensagens do QStash.
        'Upstash-Redact-Fields': 'header[x-vercel-protection-bypass]',
      },
      body: '',
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) {
      const motivo = await motivoSeguroQStash(r, bypass);
      console.warn('qstash: publicação recusada', { http: r.status, motivo });
      throw new Error('QStash recusou a publicação (HTTP ' + r.status + '): ' + motivo);
    }
    return { status: 202, body: { ok: true, id, estado: 'aguardando retorno assinado' } };
  } catch (e) {
    await cmd(['DEL', CHAVE(id)]).catch(() => {});
    await cmd(['DEL', 'chk_qstash_teste:limite']).catch(() => {});
    return { status: 503, body: { error: e?.message || 'Falha ao publicar teste no QStash.' } };
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });
  if (!ATIVO()) return res.status(404).json({ error: 'Teste indisponível.' });

  const probe = typeof req.query?.probe === 'string' ? req.query.probe : '';
  if (probe) {
    if (!ID_RE.test(probe)) return res.status(400).json({ error: 'Identificador inválido.' });
    // Callback só aceita JWT criado pela Upstash para o destino exato e corpo vazio.
    if (!assinaturaQStashValida(req.headers?.['upstash-signature'], destino(probe), '')) {
      return res.status(401).json({ error: 'Assinatura inválida.' });
    }
    const estado = await cmd(['GET', CHAVE(probe)]);
    if (estado !== 'pendente' && estado !== 'confirmado') return res.status(404).json({ error: 'Teste desconhecido.' });
    await cmd(['SET', CHAVE(probe), 'confirmado', 'EX', '900']);
    console.log('qstash: retorno assinado de homologação validado', { teste: probe });
    return res.status(200).json({ ok: true });
  }

  if (!autorizado(req)) return res.status(401).json({ error: 'Chave de teste inválida.' });
  try {
    const data = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    if (data.acao === 'iniciar') {
      const resultado = await publicar();
      return res.status(resultado.status).json(resultado.body);
    }
    if (data.acao === 'consultar' && ID_RE.test(String(data.id || ''))) {
      const estado = await cmd(['GET', CHAVE(data.id)]);
      return res.status(200).json({ ok: estado === 'confirmado', estado: estado || 'expirado' });
    }
    return res.status(400).json({ error: 'Ação inválida.' });
  } catch (e) {
    console.error('qstash: falha no teste protegido', { erro: e?.message });
    return res.status(503).json({ error: 'Falha temporária na verificação da fila.' });
  }
}
