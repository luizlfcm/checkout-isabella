import { createHmac } from 'node:crypto';
import { cmd } from './redis.js';

const DUAS_HORAS = 2 * 60 * 60 * 1000;
const BRASILIA = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short',
});

export const AUTORIZACAO_WHATSAPP_PEDIDO = 'Autorizo a equipe Pulso a enviar a confirmação do meu pedido e, se o pagamento não for concluído, um único lembrete pelo WhatsApp.';
export const RECEBEDOR_PULSO = '53.168.292 LUIZ FELIPE CORREA MIRANDA · CNPJ 53.168.292/0001-32';

export function dadosPixPedido(order) {
  const pagamento = order.transactions?.payments?.[0];
  let link = '';
  try {
    const url = new URL(pagamento?.payment_method?.ticket_url);
    if (url.protocol === 'https:' && /^(?:www\.)?mercadopago\.com\.br$/.test(url.hostname)) link = url.href;
  } catch { /* O comprador pode gerar outro Pix pelo checkout. */ }
  const doMercadoPago = Date.parse(pagamento?.date_of_expiration);
  const criadoEm = Date.parse(order.created_date);
  const vencimento = Number.isFinite(doMercadoPago) ? doMercadoPago : criadoEm + DUAS_HORAS;
  return { link, venceEm: Number.isFinite(vencimento) ? vencimento : 0 };
}

export const chaveRetomadaPix = (token) => 'chk_pix_retomar:' + token;
export const TOKEN_RETOMADA_PIX = /^[A-Za-z0-9_-]{24}$/;

async function guardarRetomadaPix(id, venceEm) {
  const segredo = process.env.RECEITAS_DOWNLOAD_SECRET;
  if (!segredo || !id || venceEm <= Date.now()) return '';
  const token = createHmac('sha256', segredo).update('retomada-pix:' + id).digest('base64url').slice(0, 24);
  const ttl = Math.max(1, Math.ceil((venceEm - Date.now()) / 1000)) + 86400;
  await cmd(['SET', chaveRetomadaPix(token), id, 'EX', String(ttl)]);
  return token;
}

export async function registrarDadosPixPedido(order, chavePedido) {
  const dados = dadosPixPedido(order);
  dados.retomada = await guardarRetomadaPix(order.id, dados.venceEm).catch(() => {
    console.warn('Pix: link de retomada indisponível');
    return '';
  });
  const anterior = await cmd(['GET', chavePedido]);
  if (anterior) {
    return { ...dados, referencia: JSON.parse(anterior).pixPedido?.referencia };
  }

  // O mesmo Pix conserva a referência se a requisição for repetida.
  const chave = 'chk_pix_referencia:' + order.id;
  const existente = await cmd(['GET', chave]);
  if (existente) return { ...dados, referencia: existente };
  const numero = await cmd(['INCR', 'chk_pix_sequencia']);
  const referencia = 'PULSO-' + String(numero).padStart(6, '0');
  const reservado = await cmd(['SET', chave, referencia, 'NX', 'EX', '2592000']);
  return { ...dados, referencia: reservado ? referencia : await cmd(['GET', chave]) };
}

export function resumoPedidoPix(reg, id) {
  const plano = reg.produto === 'receitas_premium' ? 'premium' : 'essencial';
  const base = String(process.env.CHECKOUT_URL || 'https://pagamento.isabellabianchi.com.br').replace(/\/$/, '');
  const itens = (reg.itens || []).map(item => item.nome).filter(Boolean);
  const pix = reg.pixPedido || {};
  return {
    referencia: pix.referencia || 'PULSO-' + String(id).slice(-10).toUpperCase(),
    nome: String(reg.nome || '').trim().split(/\s+/)[0],
    itens: itens.length ? itens : ['150 Almoços Fitness — ' + (plano === 'premium' ? 'Premium' : 'Essencial')],
    total: Number(reg.valor || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }),
    link: pix.retomada ? `${base}/receitas/${plano}#pedido=${pix.retomada}` : pix.link || base + '/receitas/' + plano,
    acao: pix.retomada || pix.link ? 'Ver Pix e concluir pagamento' : 'Voltar ao checkout',
    prazo: pix.venceEm ? 'Pix válido até ' + BRASILIA.format(pix.venceEm) + ' (horário de Brasília).' : 'O Pix é válido por 2 horas após a emissão.',
  };
}

export function mensagemPedidoPix(reg, id, lembrete = false) {
  const pedido = resumoPedidoPix(reg, id);
  return [
    '[Mensagem automática]',
    lembrete ? '🟡 *Seu Pix está aguardando pagamento*' : '✅ *Pedido recebido!*',
    'Olá' + (pedido.nome ? ', ' + pedido.nome : '') + '! ' + (lembrete
      ? 'Seu Pix ainda está em aberto e tem prazo para expirar.'
      : 'Recebemos seu pedido. Falta só confirmar o pagamento para liberar seus materiais.'),
    '────────────',
    '*Pedido:* ' + pedido.referencia + '\n' + pedido.itens.map(item => '✓ ' + item).join('\n') + '\n*Total:* ' + pedido.total,
    '*💳 ' + pedido.acao + '*\n' + pedido.link,
    '⏳ ' + pedido.prazo,
    '🔒 *Recebedor do Pix:* ' + RECEBEDOR_PULSO + '. Pagamento processado pelo Mercado Pago.',
    lembrete
      ? 'Se você já pagou, desconsidere. Este é o único lembrete pelo WhatsApp.'
      : 'Após a confirmação, você recebe os PDFs por e-mail e WhatsApp.',
    '*Equipe Pulso Saúde em Movimento*',
  ].join('\n\n');
}
