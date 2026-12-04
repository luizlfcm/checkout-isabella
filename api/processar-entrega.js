// Destino interno da fila QStash. Não é endpoint público de reenvio:
// cada chamada precisa do JWT HS256 assinado pela própria Upstash.
import { cmd } from './_lib/redis.js';
import { chaveRegistro } from './_lib/pedido.js';
import { ehReceitas, enviarWhatsAppReceitas, possuiArquivo } from './_lib/receitas.js';
import { assinaturaQStashValida, destinoWhatsApp } from './_lib/fila-whatsapp.js';

const PRAZO_CONCLUIDO = String(60 * 60 * 24 * 90);

export async function executarEntregaWhatsApp(id, { aguardar } = {}) {
  const raw = await cmd(['GET', chaveRegistro(id)]);
  if (!raw) return { ok: false, motivo: 'pedido não encontrado para reprocessamento' };
  const reg = JSON.parse(raw);
  if (!ehReceitas(reg.produto) || reg.testeEntrega === true) return { ok: true, motivo: 'fora da entrega de vendas' };

  // Nenhum acesso é liberado por esta função. Só envia depois da confirmação
  // gravada pelo processamento da compra e enquanto o direito estiver ativo.
  if (!(await cmd(['GET', 'chk_paid:' + id]))) return { ok: false, motivo: 'pagamento ainda não confirmado' };
  if (!(await possuiArquivo(id, 'receitas150'))) return { ok: true, motivo: 'acesso revogado ou inexistente' };
  if (await cmd(['GET', 'chk_wa:' + id])) return { ok: true, motivo: 'entrega já concluída' };

  const lockKey = 'chk_wa_lock:' + id;
  const lock = await cmd(['SET', lockKey, '1', 'NX', 'EX', '300']);
  if (lock !== 'OK') return { ok: false, motivo: 'entrega já em andamento' };

  try {
    // Reconfere o direito após adquirir a trava (o pedido pode ser reembolsado).
    if (!(await possuiArquivo(id, 'receitas150'))) return { ok: true, motivo: 'acesso revogado' };
    if (await cmd(['GET', 'chk_wa:' + id])) return { ok: true, motivo: 'entrega já concluída' };
    const opcoes = { acessoAtivo: (slug) => possuiArquivo(id, slug) };
    if (typeof aguardar === 'function') opcoes.aguardar = aguardar; // testes sem pausas reais
    const resultado = await enviarWhatsAppReceitas(reg, id, opcoes);
    if (!resultado.enviado) return { ok: false, motivo: resultado.motivo || 'biblioteca pendente' };
    await cmd(['SET', 'chk_wa:' + id, '1', 'EX', PRAZO_CONCLUIDO]);
    return { ok: true, motivo: 'link da biblioteca aceito pela Evolution' };
  } finally {
    await cmd(['DEL', lockKey]).catch(() => {});
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido' });

  const id = typeof req.query?.pedido === 'string' ? req.query.pedido : '';
  let destino;
  try { destino = destinoWhatsApp(id); }
  catch { return res.status(400).json({ error: 'Pedido inválido' }); }

  const assinatura = req.headers?.['upstash-signature'];
  // Publicamos corpo vazio de propósito. Isso permite verificar o hash exato
  // independentemente do parser JSON da Vercel e sem transportar dados pessoais.
  if (!assinaturaQStashValida(assinatura, destino, '')) {
    return res.status(401).json({ error: 'Assinatura da fila inválida' });
  }

  try {
    const result = await executarEntregaWhatsApp(id);
    console.log('fila: link da biblioteca', { pedido: id, ...result });
    // Não devolver 2xx em falhas: QStash mantém a tarefa e tenta novamente.
    return res.status(result.ok ? 200 : 503).json(result);
  } catch (e) {
    console.error('fila: erro de entrega', { pedido: id, erro: e?.message });
    return res.status(503).json({ ok: false, motivo: 'falha temporária de entrega' });
  }
}
