// Destino interno da fila QStash. Não é endpoint público de reenvio:
// cada chamada precisa do JWT HS256 assinado pela própria Upstash.
import { cmd } from './_lib/redis.js';
import { chaveRegistro, statusSimples, statusDetalhado, registrarStatus, processarPedido } from './_lib/pedido.js';
import { entregarEmailPedido } from './_lib/email-pedido.js';
import { agendarRecuperacao } from './_lib/recuperacao.js';
import { mpFetch } from './_lib/mp.js';
import { chaveParar } from './_lib/recuperacao.js';
import { chaveCompradorReceitas } from './_lib/desconto-recuperacao.js';
import { ehReceitas, enviarWhatsAppReceitas, possuiArquivo, entregaWhatsAppAutorizada } from './_lib/receitas.js';
import { assinaturaQStashValida, destinoWhatsApp, destinoRecuperacaoWhatsApp, destinoConfirmacaoPix, enviarTextoWhatsApp, destinoTarefaPedido, enfileirarAvisoReceitas } from './_lib/fila-whatsapp.js';
import { enviarConfirmacaoPix } from './_lib/email.js';
import { mensagemPedidoPix } from './_lib/pedido-pix.js';

const PRAZO_CONCLUIDO = String(60 * 60 * 24 * 90);

export async function executarEntregaWhatsApp(id, { aguardar } = {}) {
  const raw = await cmd(['GET', chaveRegistro(id)]);
  if (!raw) return { ok: false, motivo: 'pedido não encontrado para reprocessamento' };
  const reg = JSON.parse(raw);
  if (!ehReceitas(reg.produto) || reg.testeEntrega === true) return { ok: true, motivo: 'fora da entrega de vendas' };

  if (!entregaWhatsAppAutorizada(reg)) return { ok: true, motivo: 'WhatsApp não autorizado' };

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
    if (!resultado.enviado) return { ok: false, motivo: resultado.motivo || 'documento pendente' };
    await cmd(['SET', 'chk_wa:' + id, '1', 'EX', PRAZO_CONCLUIDO]);
    return { ok: true, motivo: 'documentos aceitos pela Evolution' };
  } finally {
    await cmd(['DEL', lockKey]).catch(() => {});
  }
}

export async function executarConfirmacaoPix(id) {
  const raw = await cmd(['GET', chaveRegistro(id)]);
  if (!raw) return { ok: true, motivo: 'pedido inexistente' };
  const reg = JSON.parse(raw);
  if (!ehReceitas(reg.produto) || reg.metodo !== 'pix' || !reg.pixPedido || reg.testeEntrega === true) {
    return { ok: true, motivo: 'fora da confirmação de Pix' };
  }
  if ((reg.pixPedido.venceEm && reg.pixPedido.venceEm <= Date.now()) || await cmd(['GET', 'chk_paid:' + id])) {
    return { ok: true, motivo: 'Pix pago ou expirado' };
  }
  const pagamento = await mpFetch('/v1/orders/' + encodeURIComponent(id));
  if (!pagamento.ok) return { ok: false, motivo: 'não foi possível verificar o pagamento' };
  if (statusSimples(pagamento.data) !== 'pendente') return { ok: true, motivo: 'Pix não está pendente' };

  const numero = String(reg.whatsapp || '').replace(/\D/g, '');
  const enviarWhatsApp = async () => {
    if (!entregaWhatsAppAutorizada(reg) || reg.whatsappPedidoAutorizado !== true || !/^55\d{10,11}$/.test(numero)) return;
    const trava = await cmd(['SET', 'chk_pix_confirma_wa:' + id, '1', 'NX', 'EX', PRAZO_CONCLUIDO]);
    if (!trava) return;
    // Uma resposta ambígua do provedor pode significar que a mensagem já saiu.
    await enviarTextoWhatsApp(numero, mensagemPedidoPix(reg, id)).catch(erro =>
      console.error('pedido Pulso: confirmação WhatsApp não confirmada', erro?.message));
  };
  const [email, whatsapp] = await Promise.allSettled([enviarConfirmacaoPix(reg, id), enviarWhatsApp()]);
  const ok = email.status === 'fulfilled' && email.value.enviado && whatsapp.status === 'fulfilled';
  return { ok, motivo: ok ? 'confirmação Pix processada' : 'falha temporária na confirmação Pix' };
}

// Um único lembrete por comprador em 30 dias. Sem liberação de PDFs ou alteração no pedido.
export async function executarLembreteWhatsAppReceitas(id) {
  if (process.env.RECUPERACAO_WHATSAPP_RECEITAS !== '1' ||
      process.env.RECUPERACAO_RECEITAS !== '1') {
    return { ok: true, motivo: 'lembrete desligado' };
  }
  const raw = await cmd(['GET', chaveRegistro(id)]);
  if (!raw) return { ok: true, motivo: 'pedido inexistente' };
  const reg = JSON.parse(raw);
  if (!entregaWhatsAppAutorizada(reg) || reg.whatsappRecuperacaoAutorizado !== true) return { ok: true, motivo: 'sem autorização' };
  if (await cmd(['GET', 'chk_paid:' + id])) return { ok: true, motivo: 'já pago' };
  if (await cmd(['GET', chaveCompradorReceitas('receitas_essencial', reg.email)])) return { ok: true, motivo: 'cliente já comprou' };
  if (await cmd(['GET', chaveCompradorReceitas('receitas_premium', reg.email)])) return { ok: true, motivo: 'cliente já comprou' };
  if (await cmd(['GET', chaveParar(reg.email)])) return { ok: true, motivo: 'lembretes cancelados' };
  const pagamento = await mpFetch('/v1/orders/' + encodeURIComponent(id));
  if (!pagamento.ok) return { ok: false, motivo: 'não foi possível verificar o pagamento' };
  const situacao = statusSimples(pagamento.data);
  if (!['pendente', 'falhou'].includes(situacao)) return { ok: true, motivo: 'pedido não recuperável' };
  if (reg.pixPedido && (situacao !== 'pendente' || (reg.pixPedido.venceEm && reg.pixPedido.venceEm <= Date.now()))) {
    return { ok: true, motivo: 'Pix não está mais disponível' };
  }
  const num = String(reg.whatsapp || '').replace(/\D/g, '');
  if (!/^55\d{10,11}$/.test(num)) return { ok: true, motivo: 'número inválido' };
  // Mesmo telefone não recebe um segundo lembrete mesmo com e-mails/planos distintos.
  const chaveEnvio = 'chk_rec_wa_unico:' + num;
  const lock = await cmd(['SET', chaveEnvio, '1', 'NX', 'EX', String(60 * 60 * 24 * 30)]);
  if (lock !== 'OK') return { ok: true, motivo: 'já foi enviado outro lembrete' };
  try {
    if (reg.pixPedido) {
      await enviarTextoWhatsApp(num, mensagemPedidoPix(reg, id, true));
      return { ok: true, motivo: 'lembrete único aceito pela Evolution' };
    }
    const primeiro = String(reg.nome || '').trim().split(/\s+/)[0] || '';
    const plano = reg.produto === 'receitas_premium' ? 'premium' : 'essencial';
    const params = new URLSearchParams({ email: reg.email, utm_source: 'recuperacao', utm_medium: 'whatsapp', utm_campaign: 'aviso_unico' });
    const base = String(process.env.CHECKOUT_URL || 'https://pagamento.isabellabianchi.com.br').replace(/\/$/, '');
    const link = base + '/receitas/' + plano + '?' + params.toString();
    const mensagem = 'Olá' + (primeiro ? ', ' + primeiro : '') +
      '! Aqui é da Pulso Saúde em Movimento. Seu pedido do 150 Almoços Fitness ainda está pendente.' +
      '\n\nSe precisar retomar o pagamento, este é o seu link: ' + link +
      '\n\nEste é nosso único lembrete pelo WhatsApp. Se já pagou, desconsidere.';
    await enviarTextoWhatsApp(num, mensagem);
    return { ok: true, motivo: 'lembrete único aceito pela Evolution' };
  } catch (e) {
    // Não liberar a trava após uma tentativa: uma falha de rede pode ocorrer
    // DEPOIS da Evolution ter enviado. Preferimos perder o aviso a duplicá-lo.
    console.error('recuperação Pulso: WhatsApp não confirmado', e?.message);
    return { ok: true, motivo: 'tentativa única encerrada sem reenvio' };
  }
}

export async function executarPendenciaPix(id) {
  const raw = await cmd(['GET', chaveRegistro(id)]);
  if (!raw) return { ok:false, motivo:'pedido não encontrado' };
  const reg = JSON.parse(raw);
  if (!ehReceitas(reg.produto) || reg.metodo !== 'pix' || reg.testeEntrega === true) return { ok:true };
  const pagamento = await mpFetch('/v1/orders/' + encodeURIComponent(id));
  if (!pagamento.ok) return { ok:false, motivo:'Mercado Pago indisponível' };
  const order = pagamento.data;
  if (statusSimples(order) !== 'pendente') {
    await processarPedido(id, { repetirDashboard:true });
    return { ok:true };
  }
  const registrado = await registrarStatus(id, reg, statusDetalhado(order), order.transactions?.payments?.[0]?.status_detail);
  const pm = order.transactions?.payments?.[0]?.payment_method || {};
  await agendarRecuperacao(reg, 'pix', pm.qr_code || '', id);
  if (pm.qr_code || reg.pixPedido?.link) await enfileirarAvisoReceitas(id, 'confirmacao');
  return { ok:registrado, motivo: registrado ? 'pendência processada' : 'dashboard pendente' };
}

export async function executarReenvioEmail(id) {
  const raw = await cmd(['GET', chaveRegistro(id)]);
  if (!raw) return { ok:false, motivo:'pedido não encontrado' };
  const reg = JSON.parse(raw);
  if (!ehReceitas(reg.produto) || reg.testeEntrega === true) return { ok:true };
  const pagamento = await mpFetch('/v1/orders/' + encodeURIComponent(id));
  if (!pagamento.ok) return { ok:false, motivo:'Mercado Pago indisponível' };
  if (statusSimples(pagamento.data) !== 'aprovado') return { ok:true, motivo:'pagamento não aprovado' };
  return entregarEmailPedido(id, reg);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido' });

  const id = typeof req.query?.pedido === 'string' ? req.query.pedido : '';
  const lembrete = req.query?.recuperacao === '1';
  const confirmacao = req.query?.confirmacao === '1';
  const extra = req.query?.tarefa;
  const tarefa = extra === 'pendencia' || extra === 'email'
    ? { gerarDestino: id => destinoTarefaPedido(id, extra), executar: extra === 'pendencia' ? executarPendenciaPix : executarReenvioEmail, log: extra }
    : confirmacao
    ? { gerarDestino: destinoConfirmacaoPix, executar: executarConfirmacaoPix, log: 'confirmação Pix' }
    : lembrete
      ? { gerarDestino: destinoRecuperacaoWhatsApp, executar: executarLembreteWhatsAppReceitas, log: 'lembrete único de recuperação' }
      : { gerarDestino: destinoWhatsApp, executar: executarEntregaWhatsApp, log: 'processamento de PDFs' };
  let destino;
  try { destino = tarefa.gerarDestino(id); }
  catch { return res.status(400).json({ error: 'Pedido inválido' }); }

  const assinatura = req.headers?.['upstash-signature'];
  // Publicamos corpo vazio de propósito. Isso permite verificar o hash exato
  // independentemente do parser JSON da Vercel e sem transportar dados pessoais.
  if (!assinaturaQStashValida(assinatura, destino, '')) {
    return res.status(401).json({ error: 'Assinatura da fila inválida' });
  }

  try {
    const result = await tarefa.executar(id);
    console.log('fila: ' + tarefa.log, { pedido: id, ...result });
    // Não devolver 2xx em falhas: QStash mantém a tarefa e tenta novamente.
    return res.status(result.ok ? 200 : 503).json(result);
  } catch (e) {
    console.error('fila: erro de entrega', { pedido: id, erro: e?.message });
    return res.status(503).json({ ok: false, motivo: 'falha temporária de entrega' });
  }
}
