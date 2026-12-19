// Cria o pedido no Mercado Pago (Pix ou cartão) e registra o que foi comprado.
import { randomUUID } from 'crypto';
import { calcular } from './_lib/produtos.js';
import { mpFetch, cpfValido, mensagemRecusa } from './_lib/mp.js';
import { chaveRegistro, salvarRegistro, processarPedido, statusSimples, statusDetalhado, registrarStatus } from './_lib/pedido.js';
import { agendarRecuperacao } from './_lib/recuperacao.js';
import { ehReceitas, entregaPronta } from './_lib/receitas.js';
import { limiteParcelas } from './_lib/parcelamento.js';
import { validarCupomReceitas, aplicarCupomReceitas, chaveCompradorReceitas } from './_lib/desconto-recuperacao.js';
import { cmd } from './_lib/redis.js';
import { enfileirarAvisoReceitas } from './_lib/fila-whatsapp.js';
import { AUTORIZACAO_WHATSAPP_PEDIDO, registrarDadosPixPedido } from './_lib/pedido-pix.js';
import { atribuirPedidoReceitas } from './_lib/atribuicao.js';
import { enfileirarTarefaPedido } from './_lib/fila-whatsapp.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido' });
  if (!process.env.MP_ACCESS_TOKEN || !process.env.KV_REST_API_URL) {
    return res.status(500).json({ error: 'Checkout não configurado.' });
  }
  const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});

  let calc = calcular(String(b.produto || ''), Array.isArray(b.bumps) ? b.bumps : [], b.saida === true, String(b.avulso || ''));
  if (!calc) return res.status(400).json({ error: 'Produto inválido.' });
  if (ehReceitas(b.produto) && !entregaPronta(b.produto, calc.bumps)) {
    return res.status(503).json({ error: 'Checkout em configuração. Por favor, tente novamente mais tarde.' });
  }

  const email = String(b.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 120) return res.status(400).json({ error: 'Confira o e-mail digitado.' });
  if (b.cupom) {
    const valido = process.env.RECUPERACAO_RECEITAS === '1' &&
      validarCupomReceitas(String(b.cupom), String(b.produto || ''), email);
    if (!valido) return res.status(400).json({ error: 'O desconto expirou ou pertence a outro e-mail. Abra o checkout sem o cupom.' });
    if (await cmd(['GET', chaveCompradorReceitas(String(b.produto), email)])) {
      return res.status(400).json({ error: 'Este benefício já foi usado por este comprador.' });
    }
    calc = aplicarCupomReceitas(calc);
  }
  // Nome: o digitado no passo 1; se vazio, o do cartão. Limpo e com iniciais maiúsculas.
  const nomeBruto = String(b.nome || (b.card && b.card.nome) || '').replace(/[^\p{L}\s'.-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  const nome = nomeBruto.toLowerCase().replace(/(^|\s)(\p{L})/gu, (m, a, c) => a + c.toUpperCase());
  // Somente a opção expressa permite registrar o número e disparar mensagens.
  const whatsappAutorizado = ehReceitas(b.produto) && b.whatsappAutorizado === true;
  let whatsapp = '';
  if (whatsappAutorizado) {
    const n = String(b.whatsapp || '').replace(/\D/g, '');
    if (!/^\d{10,11}$/.test(n)) return res.status(400).json({ error: 'Confira o WhatsApp com DDD.' });
    whatsapp = `55${n}`;
  }

  // Mesma chave em retries de rede da mesma tentativa, evitando duplicar pedidos.
  // A validação mantém o checkout FIRME compatível com os clientes antigos.
  const tentativa = /^[a-f\d-]{36}$/i.test(String(b.tentativa || '')) ? String(b.tentativa) : randomUUID();

  const metodo = b.metodo === 'card' ? 'card' : 'pix';
  let parcelas = 1;
  const orderBody = {
    type: 'online',
    processing_mode: 'automatic',
    total_amount: calc.valor,
    external_reference: `${b.produto}_${tentativa}`,
    description: calc.itens.map((i) => i.nome).join(' + ').slice(0, 140),
    payer: { email, ...(nome ? { first_name: nome.split(' ')[0], ...(nome.includes(' ') ? { last_name: nome.split(' ').slice(1).join(' ') } : {}) } : {}) },
    transactions: { payments: [] },
  };

  if (metodo === 'pix') {
    // Só para testes: com MP_MODO_TESTE=1 o Mercado Pago aprova o Pix sozinho (first_name APRO).
    if (process.env.MP_MODO_TESTE === '1') orderBody.payer.first_name = 'APRO';
    orderBody.transactions.payments.push({
      amount: calc.valor,
      payment_method: { id: 'pix', type: 'bank_transfer' },
      expiration_time: 'PT2H',
    });
  } else {
    const c = b.card || {};
    if (!c.token || !c.payment_method_id) return res.status(400).json({ error: 'Dados do cartão incompletos.' });
    const MAXP = limiteParcelas(String(b.produto || ''));
    const solicitadas = Number(c.installments);
    // Não cobrar quantidade diferente da que o comprador escolheu na interface.
    if (!Number.isInteger(solicitadas) || solicitadas < 1 || solicitadas > MAXP) {
      return res.status(400).json({ error: 'Parcelamento inválido. Consulte novamente as parcelas disponíveis para seu cartão.' });
    }
    parcelas = solicitadas;
    const cpf = String(c.cpf || '').replace(/\D/g, '');
    if (!cpfValido(cpf)) return res.status(400).json({ error: 'CPF inválido. Confira os números.' });
    orderBody.payer.identification = { type: 'CPF', number: cpf };
    orderBody.transactions.payments.push({
      amount: calc.valor,
      payment_method: { id: String(c.payment_method_id), type: 'credit_card', token: String(c.token), installments: parcelas },
    });
  }

  const { ok, status: http, data } = await mpFetch('/v1/orders', { method: 'POST', body: orderBody, idem: tentativa });
  if (!data?.id) {
    console.error('MP create order falhou', http, JSON.stringify(data));
    const detalhe = JSON.stringify(data?.errors || data?.message || '');
    return res.status(400).json({ error: metodo === 'card' ? mensagemRecusa(detalhe) : 'Não foi possível gerar o Pix. Tente novamente.' });
  }

  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  // UTMs operacionais continuam disponíveis; identificadores de anúncios
  // só são armazenados com autorização explícita nos checkouts Pulso.
  const adsAllowed = !ehReceitas(b.produto) || (b.metaAdsAllowed??b.metaConsentimento) === true;
  const atrib = {};
  for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'utm_id', 'src', 'sck', 'fbclid', 'ref', 'qsid', 'origem']) {
    if (k === 'fbclid' && !adsAllowed) continue;
    const v = String(b.atrib?.[k] ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 200);
    if (v) atrib[k] = v;
  }
  // iOS / navegador do Instagram nem sempre grava o cookie _fbc: reconstrói a partir do fbclid.
  const fbcFinal = adsAllowed ? (b.fbc || (atrib.fbclid ? `fb.1.${Date.now()}.${atrib.fbclid}` : '')) : '';
  const atribuicao = ehReceitas(b.produto) ? await atribuirPedidoReceitas(email, atrib, adsAllowed) : { atrib };
  const recWhatsAutorizado = whatsappAutorizado && b.whatsappRecuperacaoAutorizado === true;
  const reg = {
    ...atribuicao, whatsapp, whatsappAutorizado, whatsappRecuperacaoAutorizado: recWhatsAutorizado,
    whatsappPedidoAutorizado: whatsappAutorizado,
    // Auditoria: texto exato e momento da escolha.
    whatsappAutorizacaoTexto: whatsappAutorizado ? AUTORIZACAO_WHATSAPP_PEDIDO : '',
    whatsappAutorizacaoEm: whatsappAutorizado ? new Date().toISOString() : '',
    whatsappRecuperacaoTexto: recWhatsAutorizado
      ? AUTORIZACAO_WHATSAPP_PEDIDO : '',
    whatsappRecuperacaoEm: recWhatsAutorizado ? new Date().toISOString() : '',
    metaAdsAllowed: ehReceitas(b.produto) && adsAllowed, metaConsentimento: ehReceitas(b.produto) && b.metaConsentimento === true && adsAllowed,
    produto: String(b.produto), avulso: calc.avulso ? calc.avulso.id : '', email, nome, flags: calc.flags, bumps: calc.bumps, itens: calc.itens, valor: calc.valor, metodo, parcelas, desconto: calc.descontoRecuperacao ? 'recuperacao15' : calc.saida ? 'saida10' : '',
    ...(ehReceitas(b.produto) && metodo === 'pix' ? { pixPedido: await registrarDadosPixPedido(data, chaveRegistro(data.id)) } : {}),
    fbp: adsAllowed ? (b.fbp || '') : '', fbc: fbcFinal, ip: fwd, ua: String(req.headers['user-agent'] || '').slice(0, 250),
    // Nunca encaminhar ao Pixel/CAPI o cupom assinado ou o e-mail incluído no link de recuperação.
    url: (() => {
      const origem = String(req.headers.referer || '').slice(0, 800);
      if (!ehReceitas(b.produto)) return origem.slice(0, 250);
      try {
        const u = new URL(origem);
        return u.protocol === 'https:' ? (u.origin + u.pathname).slice(0, 250) : '';
      } catch { return ''; }
    })(),
    criadoEm: new Date().toISOString(),
  };
  await salvarRegistro(data.id, reg);

  const pay = data.transactions?.payments?.[0] || {};
  const st = statusSimples(data);
  // A fila durável cuida do dashboard, confirmação e recuperação do Pix.
  // Só cai no caminho legado se a publicação falhar (não perder o pedido).
  let pendenciaAgendada = false;
  if (ehReceitas(reg.produto) && metodo === 'pix' && st === 'pendente' && process.env.VERCEL_ENV === 'production') {
    try { await enfileirarTarefaPedido(data.id, 'pendencia'); pendenciaAgendada = true; }
    catch (e) { console.error('pedido Pulso: fila de pendência indisponível; usando contingência', e?.message); }
  }
  if (!pendenciaAgendada) await registrarStatus(data.id, reg, statusDetalhado(data), pay.status_detail);

  if (metodo === 'card') {
    if (st === 'aprovado') {
      try { await processarPedido(data.id); } catch (e) { console.error('liberar cartão', e); }
      return res.status(200).json({ ok: true, id: data.id, status: 'aprovado', valor: Number(reg.valor), metaAdsAllowed:(reg.metaAdsAllowed??reg.metaConsentimento)===true, metaConsentimento: reg.metaConsentimento===true });
    }
    if (st === 'falhou' || ['rejected', 'failed'].includes(String(pay.status).toLowerCase())) {
      await agendarRecuperacao(reg, 'cartao', '', data.id); // vale para todos os produtos e links avulsos (RECUPERACAO=0 desliga)
      return res.status(402).json({ error: mensagemRecusa(pay.status_detail) });
    }
    return res.status(200).json({ ok: true, id: data.id, status: 'pendente' }); // em análise: o polling acompanha
  }

  const pm = pay.payment_method || {};
  const tarefas = !pendenciaAgendada && (!ehReceitas(reg.produto) || st === 'pendente')
    ? [agendarRecuperacao(reg, 'pix', pm.qr_code || '', data.id)] : [];
  if (!pendenciaAgendada && ehReceitas(reg.produto) && st === 'pendente' && (pm.qr_code || reg.pixPedido.link)) {
    tarefas.push(enfileirarAvisoReceitas(data.id, 'confirmacao').catch(erro =>
      console.error('pedido Pulso: falha ao agendar confirmação', erro?.message)));
  }
  await Promise.all(tarefas);
  return res.status(200).json({
    ok: true, id: data.id, status: 'pendente', valor: calc.valor,
    pix: { copiaECola: pm.qr_code || '', qrBase64: pm.qr_code_base64 || '', link: pm.ticket_url || '' },
  });
}
