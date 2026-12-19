// E-mails via Resend: entrega, reembolso e recuperação de vendas.
// Só envia se RESEND_API_KEY estiver configurada. Falhas nunca derrubam a liberação.
import { createHash } from 'crypto';
import { LOGO_PULSO_BASE64 } from './pulso-logo.js';
import { PRODUTOS } from './produtos.js';
import { tokenDownload, PDFS_POR_ACESSO } from './entrega.js';
import { ehReceitas, arquivosDaCompra, linkArquivo, entregaWhatsAppAutorizada } from './receitas.js';
import { gerarCupomReceitas, precoRecuperado } from './desconto-recuperacao.js';
import { RECEBEDOR_PULSO, resumoPedidoPix } from './pedido-pix.js';

const BASE = (process.env.CHECKOUT_URL || 'https://pagamento.isabellabianchi.com.br').replace(/\/$/, '');
const APP = () => (process.env.APP_URL || 'https://programafirme.isabellabianchi.com.br').replace(/\/$/, '');
const CONTATO = () => process.env.CONTATO_EMAIL || 'contato@isabellabianchi.com.br';
const GARANTIA = () => Math.max(7, parseInt(process.env.GARANTIA_DIAS || '7', 10) || 7);
const LOGO = `${BASE}/img/firme-compacto.png`;
const COR = '#0E8F6A';
const primeiroNome = (n) => { const w = String(n || '').trim().split(/\s+/)[0] || ''; return w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : ''; };
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const brl = (v) => Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

function moldura(titulo, miolo) {
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#F1F7F4;font-family:Arial,Helvetica,sans-serif;color:#0F2A24">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:20px 12px">
<table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%">
<tr><td style="background:#fff;padding:20px 24px 16px;border-radius:18px 18px 0 0;border-top:6px solid ${COR};border-bottom:1px solid #D5E8E0"><img src="${LOGO}" height="40" alt="Programa FIRME" style="height:40px;width:auto;display:block;border:0"></td></tr>
<tr><td style="background:#fff;padding:26px 24px;border-radius:0 0 18px 18px">
<h1 style="margin:0 0 14px;font-size:22px;line-height:1.25;color:#0F2A24">${esc(titulo)}</h1>
<div style="font-size:16px;line-height:1.6">${miolo}</div></td></tr>
<tr><td style="padding:16px 8px;text-align:center;font-size:12px;line-height:1.6;color:#4F6B62">
Programa FIRME · Isabella Bianchi · Nutricionista · CRN 7104141<br>
Pagamento processado por 53.168.292 LUIZ FELIPE CORREA MIRANDA · CNPJ 53.168.292/0001-32<br>
Reembolso em até ${GARANTIA()} dias · Pagamento e demais assuntos: <a href="mailto:${CONTATO()}" style="color:#4F6B62">${CONTATO()}</a></td></tr>
</table></td></tr></table></body></html>`;
}

const botao = (href, rotulo) => `<p style="margin:24px 0 4px;text-align:center"><a href="${esc(href)}" style="display:inline-block;background:${COR};color:#fff;text-decoration:none;font-weight:700;padding:14px 26px;border-radius:14px;font-size:16px">${esc(rotulo)}</a></p>`;

async function resend(to, subject, html, text, agendarEm = '', replyTo = CONTATO(), attachments = [], idempotencia = '') {
  const key = process.env.RESEND_API_KEY;
  if (!key) return { enviado: false, motivo: 'resend não configurado' };
  const de = process.env.EMAIL_FROM || process.env.EMAIL_REMETENTE || 'Isabella Bianchi <noreply@send.isabellabianchi.com.br>';
  const body = { from: de, to: [to], subject, html, text, reply_to: replyTo };
  if (attachments.length) body.attachments = attachments;
  if (agendarEm) body.scheduled_at = agendarEm; // ISO 8601; o Resend aceita até 30 dias à frente
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...(idempotencia ? { 'Idempotency-Key': idempotencia } : {}) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) { console.error('resend falhou', r.status, await r.text().catch(() => '')); return { enviado: false, motivo: `HTTP ${r.status}` }; }
  const j = await r.json().catch(() => ({}));
  return { enviado: true, id: j.id || '' };
}

function nomesComprados(reg) {
  const p = PRODUTOS[reg.produto];
  if (reg.avulso) return [(p.avulsos || []).find((a) => a.id === reg.avulso)?.nome || reg.avulso];
  return [p.nome, ...p.bumps.filter((b) => (reg.bumps || []).includes(b.id)).map((b) => b.nome)];
}

const anexosMarcaPulso = () => [{ filename: 'pulso-logo.png', content: LOGO_PULSO_BASE64, content_id: 'pulso-logo' }];

function molduraReceitas(titulo,miolo,{teste=false,reembolso=false,recuperacao=false,confirmacao=false}={}) {
  const info = confirmacao ? 'Recebemos seu pedido. Confira os dados e o prazo do Pix.' :
    recuperacao ? 'Seu pedido ainda pode ser concluído. Confira as condições e o link do checkout.' :
    teste ? 'TESTE DE ENTREGA · Nenhuma compra ou cobrança realizada.' : 'Seu acesso aos materiais Pulso está disponível. Confira os PDFs do seu pedido.';
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<title>${esc(titulo)} | Pulso Saúde em Movimento</title>
<style>
@media only screen and (max-width:620px) {
  .mobile-pad { padding-left:20px!important;padding-right:20px!important; }
  .hero-title { font-size:29px!important;line-height:1.16!important; }
  .small-mobile { font-size:13px!important; }
}
</style>
</head>
<body style="margin:0;padding:0;background-color:#F4F1E9;color:#071C36;font-family:Arial,Helvetica,sans-serif;-webkit-text-size-adjust:100%;">
<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all">${info}</div>
<table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color:#F4F1E9">
<tr><td align="center" style="padding:28px 12px 32px">
<table role="presentation" border="0" cellpadding="0" cellspacing="0" width="600" style="max-width:600px;width:100%;border-collapse:separate">
<tr><td style="background-color:#071C36;border-radius:20px 20px 0 0;padding:24px 32px 19px" class="mobile-pad">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td align="left" valign="middle"><img src="cid:pulso-logo" width="147" height="55" alt="Pulso Saúde em Movimento" style="display:block;width:147px;height:auto;max-width:100%;border:0;color:#FFF8EC;font-size:18px;font-weight:bold"></td>
<td align="right" valign="middle" style="font-size:10px;letter-spacing:1.5px;font-weight:bold;line-height:1.7;color:#E4C77F;text-transform:uppercase">${confirmacao||recuperacao?'SEU PEDIDO<br>PULSO':reembolso?'INFORMAÇÕES DO<br>SEU PEDIDO':'SEUS MATERIAIS<br>ESTÃO AQUI'}</td>
</tr></table></td></tr>
<tr><td style="background-color:#D6A542;height:4px;font-size:1px;line-height:4px">&nbsp;</td></tr>
<tr><td class="mobile-pad" style="background-color:#071C36;padding:34px 36px 36px">
<table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="font-size:11px;line-height:1.4;color:#F0D28A;font-weight:bold;letter-spacing:2px">${confirmacao?'PULSO · AGUARDANDO PAGAMENTO':recuperacao?'PULSO · ACOMPANHAMENTO':reembolso?'PULSO · ATENDIMENTO':teste?'HOMOLOGAÇÃO · SEM COBRANÇA':'PULSO · ENTREGA DIGITAL'}</td></tr></table>
<h1 class="hero-title" style="font-family:Georgia,'Times New Roman',serif;font-size:36px;line-height:1.14;color:#FFF8EC;margin:16px 0 15px;letter-spacing:-0.5px">${esc(titulo)}</h1>
<p style="font-size:15px;line-height:1.75;color:#E8E8E2;margin:0">${confirmacao?'Falta confirmar o pagamento para liberar seus materiais.':recuperacao?'Praticidade para sua rotina: você pode concluir sua compra quando quiser.':reembolso?'Informações importantes sobre seu pedido e seus acessos digitais.':'Mais praticidade para o seu dia a dia. Seus guias, receitas e materiais de apoio organizados em um só lugar.'}</p>
</td></tr>
<tr><td class="mobile-pad" style="background-color:#FFFFFF;padding:30px 36px 32px">
${miolo}
</td></tr>
<tr><td class="mobile-pad" style="background-color:#FFF8EC;padding:23px 36px;border-top:1px solid #ECE2D3">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
<tr><td style="font-size:13px;line-height:1.8;color:#475569"><strong style="color:#071C36">Precisa de ajuda?</strong><br>Fale com nossa equipe: <a href="mailto:suporte@isabellabianchi.com.br" style="color:#168B52;font-weight:bold;text-decoration:underline">suporte@isabellabianchi.com.br</a></td></tr>
<tr><td style="padding-top:14px;font-size:12px;line-height:1.65;color:#64748B">Garantia de 7 dias para compras elegíveis. Pagamento processado pelo Mercado Pago em nome do responsável financeiro pela Pulso Saúde em Movimento.</td></tr>
</table></td></tr>
<tr><td style="background-color:#071C36;border-radius:0 0 20px 20px;padding:23px 28px;text-align:center">
<p style="margin:0;color:#FFF8EC;font-size:13px;font-weight:bold;letter-spacing:0.5px">PULSO <span style="color:#D6A542">·</span> SAÚDE EM MOVIMENTO</p>
<p style="margin:7px 0 0;color:#C9D2DF;font-size:12px;line-height:1.6">Isabella Bianchi · Nutricionista<br>Luiz Miranda · Treinador Esportivo<br>@pulsosaudeemmovimento</p>
</td></tr>
<tr><td style="padding:20px 14px 0;text-align:center;color:#64748B;font-size:11px;line-height:1.65">${confirmacao||recuperacao?'Mensagem de acompanhamento de pedido iniciado no checkout Pulso.':'Mensagem de entrega digital referente ao e-mail informado no checkout.'}<br>${confirmacao?'Os materiais chegam após a confirmação do pagamento.':recuperacao?'Você pode interromper os lembretes pelo link incluído nesta mensagem.':reembolso?'Caso precise de mais informações, entre em contato com nossa equipe.':'Guarde este e-mail para encontrar seus materiais sempre que precisar.'}</td></tr>
</table>
</td></tr></table>
</body></html>`;
}

export async function enviarConfirmacaoPix(reg, id) {
  const pedido = resumoPedidoPix(reg, id);
  const saudacao = 'Olá' + (pedido.nome ? ', ' + pedido.nome : '') + '!';
  const status = 'Aguardando pagamento';
  const entrega = 'Após a confirmação, seus PDFs serão enviados por e-mail e WhatsApp.';
  const miolo = `<p>${esc(saudacao)} Recebemos seu pedido. Falta só confirmar o pagamento para liberar seus materiais.</p>
<p><strong>Pedido ${esc(pedido.referencia)}</strong><br>${esc(status)}</p>
<ul>${pedido.itens.map(item => '<li>' + esc(item) + '</li>').join('')}</ul>
<p><strong>Total: ${esc(pedido.total)}</strong></p>
${botao(pedido.link, pedido.acao)}
<p>${esc(pedido.prazo)}</p>
<p><strong>Recebedor do Pix:</strong> ${esc(RECEBEDOR_PULSO)}. Processado pelo Mercado Pago.</p>
<p>${esc(entrega)}</p>`;
  const texto = [saudacao, 'Recebemos seu pedido. Falta só confirmar o pagamento para liberar seus materiais.', 'Pedido ' + pedido.referencia + ' · ' + status, ...pedido.itens,
    'Total: ' + pedido.total, pedido.acao + ': ' + pedido.link, pedido.prazo, 'Recebedor: ' + RECEBEDOR_PULSO, entrega].join('\n');
  return resend(reg.email, 'Pedido recebido · ' + pedido.referencia, molduraReceitas('Pedido recebido!', miolo, { confirmacao: true }),
    texto, '', 'suporte@isabellabianchi.com.br', anexosMarcaPulso(), 'pulso-confirmacao-pix-' + id);
}

async function enviarEntregaReceitas(reg,orderId) {
  const arquivos=arquivosDaCompra(reg.produto,reg.bumps);
  const links=arquivos.map(a=>({...a,url:linkArquivo(orderId,a.slug)}));
  if(!orderId||links.some(a=>!a.url))return {enviado:false,motivo:'links de entrega incompletos'};
  const teste=reg.testeEntrega===true;
  const primeiro=primeiroNome(reg.nome);
  const titulo=reg.produto==='receitas_premium'?'150 Almoços Fitness Premium':'150 Almoços Fitness Essencial';
  const grupos=[
    {titulo:'01 · Seu guia e materiais essenciais', slugs:['receitas150','substituicoes','lista','planner']},
    {titulo:'02 · Organização e receitas práticas', slugs:['marmitas','plannerMarmitas','listasMarmitas','lanches']},
    {titulo:'03 · Conteúdos adicionais', slugs:['airfryer60','sobremesas60','fibermaxxing30','fibermaxxingChecklist']},
  ];
  let n=0;
  const secoes=grupos.map(grupo=>{
    const itens=links.filter(a=>grupo.slugs.includes(a.slug));
    if(!itens.length)return '';
    const linhas=itens.map(item=>{
      const numero=String(++n).padStart(2,'0');
      return `<tr><td style="padding:13px 15px;border-bottom:1px solid #EAEFF1">
      <table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr>
      <td width="40" valign="top" style="width:40px;padding-top:1px;font-size:12px;font-weight:bold;color:#B08940">${numero}</td>
      <td valign="top" style="font-size:15px;line-height:1.45;color:#071C36;font-weight:bold">${esc(item.nome)}<br><span style="font-size:12px;line-height:1.6;font-weight:normal;color:#64748B">Documento PDF · acesso pessoal</span></td>
      </tr></table>
      <table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:10px"><tr><td bgcolor="#168B52" style="background-color:#168B52;border-radius:8px">
      <a href="${esc(item.url)}" style="display:inline-block;border-radius:8px;padding:10px 16px;color:#FFFFFF;font-size:13px;line-height:1.3;font-weight:bold;text-decoration:none">BAIXAR PDF</a>
      </td></tr></table>
      </td></tr>`;
    }).join('');
    return `<h2 style="font-size:13px;line-height:1.5;letter-spacing:0.3px;color:#071C36;margin:28px 0 11px">${esc(grupo.titulo)}</h2>
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border:1px solid #EAEFF1;border-radius:12px;border-collapse:separate;background-color:#FCFDFD">${linhas}</table>`;
  }).join('');
  const avisoTeste=teste?`<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 24px;background-color:#FFF4D9;border:1px solid #E5C778;border-radius:10px"><tr><td style="padding:15px 16px;font-size:13px;line-height:1.7;color:#6B4A12"><strong>TESTE TÉCNICO DE ENTREGA</strong><br>Nenhuma compra foi realizada e nenhum valor foi cobrado. Os links deste teste expiram em 48 horas.</td></tr></table>`:'';
  const miolo=`${avisoTeste}
  <p style="font-size:17px;line-height:1.5;margin:0 0 12px;color:#071C36"><strong>Olá${primeiro?', '+esc(primeiro):''}! 💚</strong></p>
  <p style="font-size:15px;line-height:1.75;margin:0 0 20px;color:#425466">${teste?'Preparamos esta entrega para validar seus materiais.':'Seu pagamento foi confirmado e seus materiais estão liberados. Obrigada por confiar na Pulso!'} Você pode acessar cada PDF pelos botões abaixo.</p>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#F1F5F7;border:1px solid #E0E8ED;border-radius:12px"><tr>
  <td style="padding:18px 20px">
    <span style="font-size:29px;line-height:1;color:#071C36;font-weight:bold">${links.length}</span>
    <span style="font-size:12px;line-height:1.6;color:#425466;font-weight:bold;letter-spacing:0.4px"> ${links.length===1?'MATERIAL DIGITAL':'MATERIAIS DIGITAIS'} DISPONÍVEIS</span><br>
    <span style="font-size:12px;color:#64748B;line-height:1.8">Baixe no celular ou computador.</span>
  </td></tr></table>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:22px"><tr><td align="center" bgcolor="#168B52" style="background-color:#168B52;border-radius:10px">
    <a href="${esc(links[0].url)}" style="display:block;padding:17px 20px;color:#FFFFFF;text-decoration:none;font-size:16px;line-height:1.4;font-weight:bold">BAIXAR MEU GUIA PRINCIPAL</a>
  </td></tr></table>
  <p style="margin:11px 0 0;color:#64748B;font-size:12px;line-height:1.65;text-align:center">Ou escolha cada conteúdo separadamente na lista abaixo.</p>
  ${secoes}
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:27px;background-color:#FFF8EC;border-left:4px solid #D6A542"><tr><td style="padding:17px 19px">
  <strong style="font-size:14px;color:#071C36">Como aproveitar seus materiais</strong>
  <p style="font-size:13px;line-height:1.75;color:#475569;margin:9px 0 0">1. Clique em <strong>Baixar PDF</strong> no conteúdo desejado.<br>2. Encontre o arquivo na pasta de downloads do seu aparelho.<br>3. Consulte suas receitas e planejamentos quando precisar.</p>
  </td></tr></table>
  <p style="margin:20px 0 0;color:#475569;font-size:13px;line-height:1.75">${teste?'Confira se todos os PDFs abrem corretamente nos seus dispositivos.':'Este e-mail foi enviado para o endereço informado na compra. Guarde-o: os links são pessoais e dão acesso aos seus materiais digitais.'}</p>
  <p style="margin:13px 0 0;color:#64748B;font-size:12px;line-height:1.7">${entregaWhatsAppAutorizada(reg) ? 'Os PDFs também são enviados como documentos pelo WhatsApp. ' : ''}O produto é digital; não inclui refeições prontas.</p>
  <p style="margin:22px 0 0;font-size:14px;color:#071C36"><strong>Com carinho,</strong><br>Equipe Pulso · Isabella Bianchi e Luiz Miranda</p>`;
  const texto=`Olá${primeiro?', '+primeiro:''}!\n${teste?'TESTE TÉCNICO. Nenhuma compra ou cobrança foi realizada.':'Seu pagamento foi confirmado.'}\n${titulo} — ${links.length} PDFs disponíveis.\n\n${links.map(a=>`${a.nome}\n${a.url}`).join('\n\n')}\n\n${teste?'Links de teste expiram em 48 horas.':'Guarde este e-mail para acessar seus materiais.'}\nSuporte: suporte@isabellabianchi.com.br`;
  return resend(reg.email,`${teste?'[TESTE] ':''}${titulo} — seus materiais estão liberados`,
    molduraReceitas(teste?'Entrega de teste: materiais disponíveis':'Seus materiais estão liberados!',miolo,{teste}),
    texto,'','suporte@isabellabianchi.com.br',anexosMarcaPulso(), 'pulso-entrega-' + orderId);
}

export async function enviarEntrega(reg, orderId = '') {
  if (ehReceitas(reg.produto)) return enviarEntregaReceitas(reg, orderId);
  const p = PRODUTOS[reg.produto];
  if (!p) return { enviado: false, motivo: 'produto desconhecido' };
  const comprados = nomesComprados(reg);
  const nome = primeiroNome(reg.nome);
  const flags = reg.flags || [];
  const temFirme = flags.includes('firme');
  const temTreino = flags.includes('treino');
  const temRenovacao = flags.includes('renovacao');

  // Links de download direto dos PDFs comprados (sem login)
  const links = [];
  for (const f of flags) for (const [slug, rotulo] of PDFS_POR_ACESSO[f] || []) {
    const t = tokenDownload(reg.email, slug);
    if (t) links.push([rotulo, `${APP()}/baixar/${t}`]);
  }
  const listaPdf = links.length
    ? `<p style="margin:20px 0 6px"><b>Seus PDFs para baixar agora:</b></p><ul style="margin:0;padding-left:20px">${links.map(([r, h]) => `<li style="margin:4px 0"><a href="${esc(h)}" style="color:${COR}">${esc(r)}</a></li>`).join('')}</ul><p style="margin:6px 0 0;font-size:13px;color:#4F6B62">Eles também ficam na aba Produtos do aplicativo.</p>`
    : '';
  const proximo = temFirme || temTreino
    ? `<p style="margin:14px 0 0">Depois de entrar, responda à avaliação${temFirme && temTreino ? ' de nutrição e a de treino' : temTreino ? ' de treino' : ''}. É a partir dela que ${temFirme && temTreino ? 'a Isabella e o Luiz montam' : temTreino ? 'o educador físico monta' : 'a nutricionista monta'} o seu plano, e você será avisada(o) por e-mail quando ele for liberado.</p>`
    : '';
  // Ciclo de 45 dias: só é apresentado depois do pagamento (nunca na PV, no quiz ou no checkout).
  const ciclo = temFirme
    ? `<p style="margin:14px 0 0">Um aviso para você já ir sabendo: o seu plano alimentar é pensado para cerca de <b>45 dias</b>. Nesse tempo a rotina, o apetite e o peso mudam, e o cardápio precisa acompanhar para continuar encaixando no seu dia a dia. Perto do dia 45 a gente te avisa por e-mail, e você poderá atualizar o plano com os seus dados novos, se quiser. Por enquanto, é só começar.</p>`
    : '';

  if (temRenovacao) {
    const m = `<p style="margin:0 0 10px">Olá${nome ? ', ' + esc(nome) : ''}! Seu pagamento da atualização do plano foi confirmado.</p>
<p style="margin:0 0 6px"><b>Próximo passo:</b> abra o aplicativo e responda as perguntas rápidas. Com elas, a nutricionista atualiza o seu plano em até 3 dias, e você recebe um e-mail quando estiver pronto.</p>
${botao(`${APP()}/app/atualizar`, 'Responder as perguntas')}
<p style="margin:20px 0 0;font-size:13px;color:#4F6B62">Reembolso em até ${GARANTIA()} dias, se mudar de ideia: basta responder este e-mail.</p>`;
    return resend(reg.email, 'Atualização do plano — pagamento confirmado', moldura('Atualização confirmada', m),
      `Olá${nome ? ', ' + nome : ''}! Pagamento da atualização confirmado. Responda as perguntas rápidas em ${APP()}/app/atualizar e a nutricionista atualiza o seu plano em até 3 dias. Reembolso em até ${GARANTIA()} dias: responda este e-mail (${CONTATO()}).`);
  }

  const miolo = `<p style="margin:0 0 10px">Olá${nome ? ', ' + esc(nome) : ''}! Seu pagamento foi confirmado. Você comprou:</p>
<ul style="margin:0 0 14px;padding-left:20px">${comprados.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>
<p style="margin:0 0 6px"><b>Como entrar no aplicativo:</b></p>
<ol style="margin:0;padding-left:20px"><li>Abra o link abaixo.</li><li>Digite este e-mail: <b>${esc(reg.email)}</b></li><li>Digite o código de 6 dígitos que enviaremos para você. Não precisa de senha.</li></ol>
${botao(`${APP()}/login`, 'Entrar no aplicativo')}${proximo}${ciclo}${listaPdf}
<p style="margin:20px 0 0;font-size:13px;color:#4F6B62">Reembolso em até ${GARANTIA()} dias, se mudar de ideia: basta responder este e-mail.</p>`;

  const text = `Olá${nome ? ', ' + nome : ''}! Seu pagamento foi confirmado (${comprados.join(', ')}).\nEntre em ${APP()}/login com o e-mail ${reg.email} e use o código de 6 dígitos enviado por e-mail (sem senha).\n` +
    (temFirme ? `Seu plano alimentar é pensado para cerca de 45 dias; perto do dia 45 avisamos por e-mail para você atualizá-lo, se quiser.\n` : '') +
    links.map(([r, h]) => `${r}: ${h}`).join('\n') + `\nReembolso em até ${GARANTIA()} dias: responda este e-mail (${CONTATO()}).`;
  return resend(reg.email, `${comprados[0]} — acesso liberado`, moldura('Seu acesso está liberado', miolo), text);
}

export async function enviarReembolso(reg) {
  if (ehReceitas(reg.produto)) {
    const titulo = reg.produto === 'receitas_premium' ? '150 Almoços Fitness Premium' : '150 Almoços Fitness Essencial';
    const miolo = `<p>O reembolso do seu pedido de <b>${esc(titulo)}</b> foi registrado. Os links de acesso deste pedido foram desativados.</p><p>Se precisar de ajuda, escreva para <a href="mailto:suporte@isabellabianchi.com.br">suporte@isabellabianchi.com.br</a>.</p>`;
    return resend(reg.email, `Reembolso registrado — ${titulo}`, molduraReceitas('Reembolso registrado', miolo, {reembolso:true}), `O reembolso do seu pedido de ${titulo} foi registrado. Suporte: suporte@isabellabianchi.com.br`, '', 'suporte@isabellabianchi.com.br', anexosMarcaPulso());
  }
  const p = PRODUTOS[reg.produto];
  if (!p) return { enviado: false, motivo: 'produto desconhecido' };
  const nome = primeiroNome(reg.nome);
  const nomeCompra = nomesComprados(reg).join(' + ');
  const miolo = `<p style="margin:0 0 10px">Olá${nome ? ', ' + esc(nome) : ''}!</p><p style="margin:0">Seu reembolso de <b>${esc(nomeCompra)}</b> foi processado e o acesso foi encerrado. Se tiver qualquer dúvida, responda este e-mail ou escreva para <a href="mailto:${CONTATO()}" style="color:${COR}">${CONTATO()}</a>.</p>`;
  return resend(reg.email, `Reembolso confirmado — ${nomeCompra}`, moldura('Reembolso confirmado', miolo), `Olá! Seu reembolso de ${nomeCompra} foi processado. Dúvidas: ${CONTATO()}.`);
}

// ---------- Recuperação de vendas (Pix pendente / cartão recusado) ----------
// Token do link "não quero mais lembretes" (impede que terceiros bloqueiem e-mails alheios).
export function tokenParar(email) {
  const seg = process.env.RECUPERACAO_SEGREDO || process.env.MP_WEBHOOK_SECRET || process.env.RESEND_API_KEY || '';
  return createHash('sha256').update(`${seg}|${String(email).toLowerCase()}`).digest('hex').slice(0, 24);
}
const urlParar = (email) => `${BASE}/api/parar?e=${encodeURIComponent(email)}&t=${tokenParar(email)}`;

// Recuperação própria da Pulso. O prazo de 48h no terceiro e-mail é real:
// o token expira 72h após o início do fluxo (24h de espera + 48h de oferta).
// O lembrete não promete desconto se não houver segredo configurado no servidor.
export function prepararRecuperacaoReceitas(reg, tipo, { cupom = '', expiraEm = 0 } = {}) {
  if (!ehReceitas(reg.produto) || !['rec30','rec6h','rec24h'].includes(tipo)) return null;
  const p = PRODUTOS[reg.produto];
  const nome = primeiroNome(reg.nome);
  const plano = reg.produto === 'receitas_premium' ? 'Premium' : 'Essencial';
  const titulo = '150 Almoços Fitness — ' + plano;
  const busca = new URLSearchParams({
    email: reg.email,
    utm_source: 'recuperacao',
    utm_medium: 'email',
    utm_campaign: tipo,
  });
  if (tipo === 'rec24h' && cupom) busca.set('cupom', cupom);
  const temPix = reg.metodo === 'pix' && (reg.pixPedido?.retomada || reg.pixPedido?.link);
  const link = tipo === 'rec30' && temPix
    ? resumoPedidoPix(reg, '').link
    : BASE + '/receitas/' + (plano === 'Premium' ? 'premium' : 'essencial') + '?' + busca.toString();
  const saudacao = 'Olá' + (nome ? ', ' + nome : '') + '!';
  const aviso = 'Se você já pagou, desconsidere esta mensagem.';
  const parar = urlParar(reg.email);
  let assunto, cabecalho, corpo, curto, acao;
  if (tipo === 'rec30') {
    assunto = reg.metodo === 'card' ? 'Podemos ajudar com seu pagamento? · Pulso' : 'Seu pedido ainda pode ser concluído · Pulso';
    cabecalho = 'Podemos ajudar?';
    corpo = reg.metodo === 'card'
      ? 'Parece que o pagamento pelo cartão não foi aprovado. Você pode voltar ao checkout, tentar novamente ou escolher Pix.'
      : 'Você gerou o Pix, mas o pagamento ainda não foi confirmado. Se teve algum imprevisto, pode voltar ao checkout para concluir seu pedido.';
    curto = 'Seu pedido ainda está pendente. Se quiser concluir, acesse o link.';
    acao = 'RETOMAR MEU PEDIDO';
    if (temPix) {
      const prazo = resumoPedidoPix(reg, '').prazo;
      corpo = 'Seu Pix ainda está em aberto. Use o botão para consultar o código do seu pedido. ' + prazo;
      curto = corpo;
      acao = 'VER PIX E CONCLUIR PAGAMENTO';
    }
  } else if (tipo === 'rec6h') {
    assunto = 'Cansou de repetir o almoço e a janta? · Pulso';
    cabecalho = 'Mais variedade, menos indecisão';
    corpo = 'Não sabe o que preparar ou acaba repetindo as mesmas refeições? O ' + titulo +
      ' reúne receitas para almoço e jantar e materiais de apoio para facilitar suas escolhas. ' +
      (reg.metodo === 'card' ? 'Se o cartão não funcionar, você também pode pagar por Pix.' :
        'Se o Pix anterior expirou, você pode gerar outro pelo botão.');
    curto = 'Mais ideias para almoço e jantar, com materiais de apoio e receitas para variar a rotina.';
    acao = 'VER OS MATERIAIS';
  } else {
    if (!cupom || !Number.isFinite(expiraEm) || expiraEm <= Date.now()) return null;
    const validoAte = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(expiraEm));
    const preco = brl(precoRecuperado(p.preco));
    assunto = '15% de desconto para concluir seu guia · Pulso';
    cabecalho = 'Uma condição especial para você';
    corpo = 'Se o preço ficou para depois, reservamos 15% de desconto no guia ' + titulo +
      '. Seu novo valor é ' + preco + ' (extras opcionais mantêm os preços normais). ' +
      'A oferta é pessoal e pode ser utilizada até ' + validoAte + ' (horário de Brasília).';
    curto = '15% no guia principal: ' + preco + '. Oferta pessoal válida até ' + validoAte + ' (Brasília). Extras não inclusos no desconto.';
    acao = 'APROVEITAR MEUS 15%';
  }
  const rodape = '<p style="font-size:12px;line-height:1.65;color:#64748B;margin:22px 0 0">' +
    esc(aviso) + ' <a href="' + esc(parar) + '" style="color:#168B52;text-decoration:underline">Não receber mais lembretes</a>.</p>';
  const miolo = '<p style="font-size:15px;color:#071C36;line-height:1.7;margin:0 0 16px">' + esc(saudacao) + '</p>' +
    '<p style="font-size:15px;line-height:1.75;color:#475569">' + esc(corpo) + '</p>' +
    '<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:25px 0"><tr><td align="center" bgcolor="#168B52" style="border-radius:10px;background:#168B52">' +
    '<a href="' + esc(link) + '" style="display:block;padding:16px 20px;color:#FFFFFF;text-decoration:none;font-weight:bold;font-size:15px">' + esc(acao) + '</a>' +
    '</td></tr></table>' + rodape;
  return {
    assunto, titulo: cabecalho, miolo, link,
    texto: saudacao + '\n\n' + curto + '\n' + link + '\n\n' + aviso + '\nParar lembretes: ' + parar,
  };
}

export async function enviarRecuperacaoReceitas(reg, tipo, { agendarEm = '', cupom = '', expiraEm = 0 } = {}) {
  const msg = prepararRecuperacaoReceitas(reg, tipo, { cupom, expiraEm });
  if (!msg) return { enviado: false, motivo: 'mensagem ou cupom indisponível' };
  return resend(reg.email, msg.assunto,
    molduraReceitas(msg.titulo, msg.miolo, { recuperacao: true }), msg.text,
    agendarEm, 'suporte@isabellabianchi.com.br', anexosMarcaPulso());
}

// tipo: 'pix1' (Pix gerado e não pago), 'pix2' (dia seguinte), 'cartao' (pagamento recusado)
export async function enviarRecuperacao(reg, tipo, { pix = '', agendarEm = '' } = {}) {
  const p = PRODUTOS[reg.produto];
  if (!p) return { enviado: false, motivo: 'produto desconhecido' };
  const nome = primeiroNome(reg.nome);
  const av = reg.avulso ? (p.avulsos || []).find((a) => a.id === reg.avulso) : null;
  if (reg.avulso && !av) return { enviado: false, motivo: 'item desconhecido' };
  const nomeItem = av ? av.nome : p.nome;
  const link = `${BASE}/${reg.produto}${av ? '/' + av.id : ''}?email=${encodeURIComponent(reg.email)}&utm_source=recuperacao&utm_medium=email&utm_campaign=${tipo}`;
  const ola = `<p style="margin:0 0 10px">Olá${nome ? ', ' + esc(nome) : ''}!</p>`;
  const rodape = `<p style="margin:22px 0 0;font-size:12px;color:#4F6B62">Se você já pagou, é só desconsiderar este e-mail. Não quer mais receber lembretes? <a href="${esc(urlParar(reg.email))}" style="color:#4F6B62">Toque aqui para parar</a>.</p>`;
  let assunto, titulo, miolo, texto;
  if (tipo === 'pix1' && pix) {
    assunto = `Seu Pix está esperando — ${nomeItem}`; titulo = 'Seu Pix está esperando';
    miolo = `${ola}<p style="margin:0 0 10px">Você gerou o Pix de <b>${brl(reg.valor)}</b> para <b>${esc(nomeItem)}</b>, mas ainda não vimos o pagamento. Copie o código abaixo e cole no app do seu banco (Pix Copia e Cola):</p>
<div style="background:#F1F7F4;border-radius:10px;padding:14px;margin:12px 0;word-break:break-all;font-size:13px;line-height:1.5;font-family:monospace">${esc(pix)}</div>
<p style="margin:0">Se o código expirou, é só gerar outro:</p>${botao(link, 'Abrir o pagamento')}${rodape}`;
    texto = `Olá${nome ? ', ' + nome : ''}! Seu Pix de ${brl(reg.valor)} para ${nomeItem} ainda não foi pago. Pix Copia e Cola:\n${pix}\nSe expirou, gere outro: ${link}\nSe já pagou, desconsidere. Para parar: ${urlParar(reg.email)}`;
  } else if (tipo === 'pix2' || tipo === 'pix1') {
    assunto = `Ainda dá tempo — ${nomeItem}`; titulo = 'Ainda dá tempo';
    miolo = `${ola}<p style="margin:0">Você começou a comprar <b>${esc(nomeItem)}</b>, mas o Pix não foi concluído e já expirou. Dá para gerar um novo em segundos, e o acesso é liberado na hora.</p>${botao(link, 'Gerar um novo Pix')}${rodape}`;
    texto = `Olá${nome ? ', ' + nome : ''}! O Pix de ${nomeItem} expirou, mas você pode gerar outro: ${link}\nSe já pagou, desconsidere. Para parar: ${urlParar(reg.email)}`;
  } else {
    assunto = `Seu pagamento não foi aprovado — ${nomeItem}`; titulo = 'Seu pagamento não foi aprovado';
    miolo = `${ola}<p style="margin:0">Não conseguimos aprovar o pagamento de <b>${esc(nomeItem)}</b> no cartão. Isso pode acontecer por limite, por algum dado digitado errado ou por uma trava do banco. Você pode tentar de novo ou pagar por <b>Pix</b>, que é aprovado na hora.</p>${botao(link, 'Tentar novamente')}${rodape}`;
    texto = `Olá${nome ? ', ' + nome : ''}! Não conseguimos aprovar o pagamento de ${nomeItem} no cartão. Tente de novo ou pague por Pix: ${link}\nSe já pagou, desconsidere. Para parar: ${urlParar(reg.email)}`;
  }
  return resend(reg.email, assunto, moldura(titulo, miolo), texto, agendarEm);
}
