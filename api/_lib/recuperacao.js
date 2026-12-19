// Recuperação de vendas por e-mail (Resend): Pix gerado e não pago, e cartão recusado.
// LIGADA por padrão, para todos os produtos e também para os links avulsos (itens do app e upgrade).
// RECUPERACAO=0 desliga tudo; RECUPERACAO_DIA2=0 desliga só o lembrete do dia seguinte.
// Os e-mails são agendados no próprio Resend (scheduled_at) e cancelados quando o pagamento chega.
import { cmd } from './redis.js';
import { enviarRecuperacao, enviarRecuperacaoReceitas } from './email.js';
import { gerarCupomReceitas, chaveCompradorReceitas } from './desconto-recuperacao.js';
import { ehReceitas, entregaWhatsAppAutorizada } from './receitas.js';
import { destinoRecuperacaoWhatsApp } from './fila-whatsapp.js';

const MIN = 60 * 1000;
const ligada = () => process.env.RECUPERACAO !== '0';
// Uma sequência por e-mail + produto (+ item avulso, para o upgrade e os itens do app não se misturarem com a compra principal).
const chave = (produto, email, avulso = '') => `chk_rec:${produto}${avulso ? ':' + avulso : ''}:${String(email).toLowerCase()}`;
export const chaveParar = (email) => `chk_rec_parar:${String(email).toLowerCase()}`;
const TTL = String(60 * 60 * 24 * 4);

// situacao: 'pix' (com o código copia e cola) ou 'cartao' (recusado). Uma sequência por e-mail+produto.
export async function agendarRecuperacao(reg, situacao, pix = '', pedidoId = '') {
  if (ehReceitas(reg.produto)) return agendarRecuperacaoReceitas(reg, situacao, pedidoId);
  if (!ligada()) return;
  try {
    if (await cmd(['GET', chaveParar(reg.email)])) return;
    const trava = await cmd(['SET', chave(reg.produto, reg.email, reg.avulso), JSON.stringify({ itens: [] }), 'NX', 'EX', TTL]);
    if (!trava) return; // já existe uma sequência ativa para este e-mail e produto
    const plano = situacao === 'pix'
      ? [{ tipo: 'pix1', apos: 25 * MIN }, ...(process.env.RECUPERACAO_DIA2 !== '0' ? [{ tipo: 'pix2', apos: 24 * 60 * MIN }] : [])]
      : [{ tipo: 'cartao', apos: 15 * MIN }];
    const itens = [];
    for (const e of plano) {
      const quando = Date.now() + e.apos;
      const r = await enviarRecuperacao(reg, e.tipo, { pix, agendarEm: new Date(quando).toISOString() });
      if (r.enviado && r.id) itens.push({ id: r.id, quando, tipo: e.tipo });
    }
    await cmd(['SET', chave(reg.produto, reg.email, reg.avulso), JSON.stringify({ itens }), 'EX', TTL]);
    console.log('recuperação: agendada', { produto: reg.produto, situacao, emails: itens.map((i) => i.tipo) });
  } catch (e) { console.error('recuperação: falha ao agendar', e?.message); }
}

// Os três e-mails das 150 Receitas são isolados da recuperação do FIRME.
// Desativados por padrão; RECUPERACAO_RECEITAS=1 permite ativar após homologação.
// 30min: ajuda; 6h: benefício; 24h: cupom 15% no guia (válido por 48h).
// Sem falsas ofertas: o desconto real é calculado no backend pelo token assinado.
async function agendarRecuperacaoReceitas(reg, situacao, pedidoId = '') {
  if (process.env.RECUPERACAO_RECEITAS !== '1') return;
  if (!pedidoId || !['pix','cartao'].includes(situacao)) return;
  try {
    if (await cmd(['GET', chaveParar(reg.email)])) return;
    if (await cmd(['GET', chaveCompradorReceitas('receitas_essencial', reg.email)])) return;
    if (await cmd(['GET', chaveCompradorReceitas('receitas_premium', reg.email)])) return;
    const key = chave(reg.produto, reg.email, reg.avulso);
    const trava = await cmd(['SET', key, JSON.stringify({ itens: [], pedidoId }), 'NX', 'EX', TTL]);
    if (!trava) return;

    const agora = Date.now();
    const cupom = gerarCupomReceitas(reg.produto, reg.email, agora);
    const expiraEm = agora + 72 * 60 * MIN;
    const plano = [
      { tipo: 'rec30', apos: 30 * MIN },
      { tipo: 'rec6h', apos: 6 * 60 * MIN },
      ...(cupom ? [{ tipo: 'rec24h', apos: 24 * 60 * MIN }] : []),
    ];
    const itens = [];
    for (const e of plano) {
      const quando = agora + e.apos;
      try {
        const r = await enviarRecuperacaoReceitas({ ...reg, metodo: situacao === 'cartao' ? 'card' : 'pix' },
          e.tipo, { agendarEm: new Date(quando).toISOString(), cupom, expiraEm });
        if (r.enviado && r.id) itens.push({ id: r.id, quando, tipo: e.tipo });
      } catch (erro) {
        console.error('recuperação Pulso: falha ao agendar', { tipo: e.tipo, erro: erro?.message });
      }
    }
    // A recuperação pelo WhatsApp (opt-in) independe do sucesso do Resend.
    const whatsappOpcional = entregaWhatsAppAutorizada(reg) && reg.whatsappRecuperacaoAutorizado === true &&
      process.env.RECUPERACAO_WHATSAPP_RECEITAS === '1';
    if (!itens.length && !whatsappOpcional) {
      await cmd(['DEL', key]);
      return;
    }
    await cmd(['SET', key, JSON.stringify({ itens, pedidoId }), 'EX', TTL]);
    // Um pagamento ou descadastro pode acontecer ENQUANTO o Resend agenda os e-mails.
    // Reconfira após gravar os IDs para poder cancelá-los sem deixar mensagens órfãs.
    const concluiu = (await cmd(['GET', chaveCompradorReceitas('receitas_essencial', reg.email)])) ||
      (await cmd(['GET', chaveCompradorReceitas('receitas_premium', reg.email)]));
    if (concluiu || await cmd(['GET', chaveParar(reg.email)])) {
      await cancelarRecuperacao(reg.produto, reg.email, reg.avulso);
      return;
    }
    // Um WhatsApp por comprador, apenas com autorização opcional registrada no checkout.
    if (whatsappOpcional) {
      await agendarAvisoWhatsAppReceitas(pedidoId).catch((erro) =>
        console.error('recuperação Pulso: falha ao agendar WhatsApp', erro?.message));
    }
    console.log('recuperação Pulso: agendada', { produto: reg.produto, pedidoId, emails: itens.map((i) => i.tipo) });
  } catch (e) { console.error('recuperação Pulso: falha', e?.message); }
}

// Envia só o ID interno à QStash. A execução consulta pagamento e consentimento
// antes de contatar o cliente; 60 min após a tentativa de pagamento.
async function agendarAvisoWhatsAppReceitas(pedidoId) {
  const token = String(process.env.QSTASH_TOKEN || '').trim();
  if (!token) throw new Error('QStash ausente');
  const destino = destinoRecuperacaoWhatsApp(pedidoId);
  const r = await fetch('https://qstash.upstash.io/v2/publish/' + destino, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'text/plain',
      'Upstash-Method': 'POST',
      'Upstash-Delay': '3600s',
      'Upstash-Retries': '4',
      'Upstash-Deduplication-Id': 'pulso-rec-' + pedidoId,
    },
    body: '',
    signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) throw new Error('Agendamento QStash HTTP ' + r.status);
}

// Chamada na primeira confirmação de pagamento: cancela o que ainda não saiu e diz se a venda foi "recuperada"
// (algum lembrete já tinha sido enviado antes do pagamento).
export async function cancelarRecuperacao(produto, email, avulso = '') {
  try {
    const raw = await cmd(['GET', chave(produto, email, avulso)]);
    if (!raw) return { recuperada: false };
    const { itens = [] } = JSON.parse(raw);
    const key = process.env.RESEND_API_KEY;
    let recuperada = false;
    const pendentes = [];
    for (const it of itens) {
      if (it.quando <= Date.now()) { recuperada = true; continue; }
      if (!key) { pendentes.push(it); continue; }
      try {
        const r = await fetch(`https://api.resend.com/emails/${encodeURIComponent(it.id)}/cancel`, {
          method: 'POST', headers: { Authorization: `Bearer ${key}` },
        });
        if (!r.ok && r.status !== 404) {
          console.error('recuperação: cancelar falhou', r.status);
          pendentes.push(it);
        }
      } catch (e) {
        console.error('recuperação: cancelar erro', e?.message);
        pendentes.push(it);
      }
    }
    const k = chave(produto, email, avulso);
    if (pendentes.length) await cmd(['SET', k, JSON.stringify({ itens: pendentes }), 'EX', TTL]);
    else await cmd(['DEL', k]);
    return { recuperada, pendentes: pendentes.length };
  } catch (e) { console.error('recuperação: falha ao cancelar', e?.message); return { recuperada: false }; }
}
