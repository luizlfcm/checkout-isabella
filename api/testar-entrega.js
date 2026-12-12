// Ferramenta temporária de homologação: NÃO cria pedido, NÃO acessa o MP e
// NÃO envia Purchase ao Pixel/CAPI/dashboard. Desabilitada por padrão.
// Somente destinos de teste declarados no servidor podem receber mensagens.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { ARQUIVOS, arquivosDaCompra, assinarUrlR2, enviarWhatsAppReceitas } from './_lib/receitas.js';
import { enviarConfirmacaoPix, enviarEntrega, enviarRecuperacaoReceitas } from './_lib/email.js';
import { cmd } from './_lib/redis.js';
import { enviarTextoWhatsApp } from './_lib/fila-whatsapp.js';
import { mensagemPedidoPix } from './_lib/pedido-pix.js';
import { gerarCupomReceitas } from './_lib/desconto-recuperacao.js';
import { PRODUTOS } from './_lib/produtos.js';

const habilitado = () => process.env.TESTE_ENTREGA_ATIVO === '1' && process.env.RECEITAS_ATIVAS !== '1';

function autorizado(req) {
  const esperado = String(process.env.TESTE_ENTREGA_SECRET || '');
  const recebido = String(req.headers?.['x-test-secret'] || '');
  if (esperado.length < 32 || recebido.length !== esperado.length || recebido.length > 256) return false;
  return timingSafeEqual(Buffer.from(recebido), Buffer.from(esperado));
}

function destinatarios() {
  const email = String(process.env.TESTE_ENTREGA_EMAIL || '').trim().toLowerCase();
  let numero = String(process.env.TESTE_ENTREGA_WHATSAPP || '').replace(/\D/g, '');
  numero = numero.replace(/^0+/, '');
  if (/^\d{10,11}$/.test(numero)) numero = `55${numero}`;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || !/^55\d{10,11}$/.test(numero)) return null;
  return { email, numero };
}

// Usar somente planos e itens do catálogo real. Nunca aceitar preços, slugs
// de arquivos ou destinatários vindos do formulário de homologação.
function selecaoTeste(dados) {
  const produto = dados.produto === undefined ? 'receitas_essencial' : dados.produto;
  if (produto !== 'receitas_essencial' && produto !== 'receitas_premium') return null;
  const bumps = dados.bumps === undefined ? [] : dados.bumps;
  const permitidos = new Set(PRODUTOS[produto].bumps.map((item) => item.id));
  if (!Array.isArray(bumps) || bumps.length > permitidos.size ||
      new Set(bumps).size !== bumps.length || bumps.some((id) => typeof id !== 'string' || !permitidos.has(id))) return null;
  return { produto, bumps, arquivos: arquivosDaCompra(produto, bumps) };
}

async function checarArquivo(slug) {
  try {
    const resp = await fetch(assinarUrlR2(slug), {
      headers: { Range: 'bytes=0-0' },
      signal: AbortSignal.timeout(12000),
    });
    const existe = resp.status === 206 || resp.status === 200;
    await resp.body?.cancel().catch(() => {});
    return { slug, ok: existe, http: resp.status };
  } catch {
    return { slug, ok: false, http: 0 };
  }
}

async function checarEvolution() {
  const host = String(process.env.EVOLUTION_API_URL || '').replace(/\/$/, '');
  const key = String(process.env.EVOLUTION_API_KEY || '');
  const inst = String(process.env.EVOLUTION_INSTANCE || '');
  if (!host.startsWith('https://') || !key || !inst) {
    return { conectada: false, motivo: 'configuracao_incompleta' };
  }
  try {
    const r = await fetch(`${host}/instance/connectionState/${encodeURIComponent(inst)}`, {
      headers: { apikey: key }, signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return { conectada: false, motivo: `http_${r.status}` };
    const body = await r.json();
    const estado = body?.instance?.state;
    if (estado === 'open') return { conectada: true };
    const motivo = ['close', 'connecting'].includes(estado) ? estado : 'estado_desconhecido';
    return { conectada: false, motivo };
  } catch {
    return { conectada: false, motivo: 'sem_resposta_valida' };
  }
}

async function verificar() {
  const arquivos = await Promise.all(Object.keys(ARQUIVOS).map(checarArquivo));
  let redis = false;
  try { redis = (await cmd(['PING'])) === 'PONG'; } catch { /* sem log de tokens */ }
  const { conectada: evolution, motivo: evolutionMotivo } = await checarEvolution();
  const emailConfigurado = !!String(process.env.RESEND_API_KEY || '').trim() &&
    !!String(process.env.EMAIL_FROM || '').trim();
  const downloadConfigurado = String(process.env.RECEITAS_DOWNLOAD_SECRET || '').length >= 32 &&
    String(process.env.CHECKOUT_URL || '').startsWith('https://');
  const destinos = !!destinatarios();
  return {
    ok: arquivos.every((x) => x.ok) && redis && evolution && emailConfigurado && downloadConfigurado && destinos,
    r2: { encontrados: arquivos.filter((a) => a.ok).length, total: arquivos.length,
      pendentes: arquivos.filter((a) => !a.ok).map((a) => ({ arquivo: a.slug, http: a.http })) },
    redis, evolution, evolutionMotivo, emailConfigurado, downloadConfigurado, destinos,
  };
}

// Envia a sequência com os modelos reais, sem criar uma cobrança.
async function enviarMensagensDaHomologacao(selecao) {
  const destino = destinatarios();
  const agora = Date.now();
  const cupom = gerarCupomReceitas(selecao.produto, destino.email, agora);
  if (!cupom) return { error: 'Cupom da recuperação não configurado no Preview.' };
  const bloqueio = await cmd(['SET', 'chk_teste_mensagens:envio', '1', 'NX', 'EX', '3600']);
  if (bloqueio !== 'OK') return { conflito: true, error: 'Já houve um teste de mensagens na última hora.' };

  const id = 'TESTE' + randomBytes(12).toString('hex');
  const pedido = {
    produto: selecao.produto, bumps: selecao.bumps, nome: 'Luiz',
    email: destino.email, whatsapp: destino.numero, metodo: 'pix',
    valor: PRODUTOS[selecao.produto].preco,
    itens: [{ nome: '150 Receitas Fitness — homologação, sem cobrança' }],
    pixPedido: { venceEm: agora + 2 * 60 * 60 * 1000 },
  };
  const separar = async (tarefa) => {
    try { return await tarefa() !== false; }
    catch { return false; }
  };
  // Dois pedidos de teste permitem ver a recuperação e a entrega aprovada.
  // Produção cancela os lembretes quando o mesmo pedido é pago.
  const recebido = await Promise.all([
    separar(async () => (await enviarConfirmacaoPix(pedido, id)).enviado === true),
    separar(() => enviarTextoWhatsApp(destino.numero, '[TESTE PREVIEW — sem cobrança]\n\n' + mensagemPedidoPix(pedido, id))),
  ]);
  const lembrete = await separar(() => enviarTextoWhatsApp(destino.numero,
    '[TESTE PREVIEW — lembrete acelerado]\n\n' + mensagemPedidoPix(pedido, id, true)));
  const expiraEm = agora + 72 * 60 * 60 * 1000;
  const recuperacao = await Promise.all(['rec30', 'rec6h', 'rec24h'].map((tipo, ordem) =>
    separar(async () => (await enviarRecuperacaoReceitas(pedido, tipo, {
      cupom, expiraEm, agendarEm: new Date(Date.now() + (ordem + 1) * 60000).toISOString(),
    })).enviado === true)));
  const aprovadoId = 'TESTE' + randomBytes(12).toString('hex');
  const slugs = selecao.arquivos.map((a) => a.slug);
  await cmd(['SET', `chk_receitas_access:${aprovadoId}`, JSON.stringify({ slugs, ativo: true }), 'EX', '172800']);
  const aprovado = { ...pedido, testeEntrega: true };
  const entrega = await Promise.all([
    separar(async () => (await enviarEntrega(aprovado, aprovadoId)).enviado === true),
    separar(async () => (await enviarWhatsAppReceitas(aprovado, aprovadoId)).enviado === true),
  ]);
  return {
    ok: [...recebido, lembrete, ...recuperacao, ...entrega].every(Boolean),
    pedidoRecebido: { email: recebido[0], whatsapp: recebido[1] },
    recuperacao: { whatsapp: lembrete, emailsAgendados: recuperacao },
    pagamentoConfirmado: { email: entrega[0], whatsapp: entrega[1], pdfs: slugs.length },
    cobrança: false,
  };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });
  if (!habilitado()) return res.status(404).json({ error: 'Teste de entrega indisponível.' });
  if (!autorizado(req)) return res.status(401).json({ error: 'Chave de teste inválida.' });

  const dados = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const selecao = selecaoTeste(dados);
  if (!selecao) return res.status(400).json({ error: 'Plano ou order bumps de teste inválidos.' });
  if (dados.acao === 'verificar-pdfs') {
    if (process.env.VERCEL_ENV !== 'preview') return res.status(404).json({ error: 'Teste exclusivo do Preview.' });
    const arquivos = await Promise.all(Object.keys(ARQUIVOS).map(async (slug) => {
      try {
        const resp = await fetch(assinarUrlR2(slug, undefined, { download: true }), {
          headers: { Range: 'bytes=0-7' }, signal: AbortSignal.timeout(12000),
        });
        if (resp.status !== 206) {
          await resp.body?.cancel();
          return { slug, http: resp.status, pdf: false, download: false };
        }
        const inicio = Buffer.from(await resp.arrayBuffer()).toString('ascii');
        return { slug, http: resp.status, pdf: inicio.startsWith('%PDF-'),
          download: /^attachment;/.test(resp.headers.get('content-disposition') || '') };
      } catch { return { slug, http: 0, pdf: false, download: false }; }
    }));
    const ok = arquivos.every((arquivo) => arquivo.pdf && arquivo.download);
    return res.status(ok ? 200 : 207).json({ ok, arquivos });
  }
  if (dados.acao === 'verificar') {
    const resultado = await verificar();
    return res.status(200).json({ ...resultado, previa: {
      produto: selecao.produto, bumps: selecao.bumps,
      totalPdf: selecao.arquivos.length, arquivos: selecao.arquivos.map((item) => item.nome),
    } });
  }
  if (dados.acao === 'enviar-mensagens') {
    if (process.env.VERCEL_ENV !== 'preview') return res.status(404).json({ error: 'Teste exclusivo do Preview.' });
    if (dados.confirmacao !== 'AUTORIZO_O_ENVIO_DE_TESTE') return res.status(400).json({ error: 'Confirme o envio de teste.' });
    const checagem = await verificar();
    if (!checagem.ok) return res.status(412).json({ error: 'Há uma conexão ou arquivo pendente.', checagem });
    const resultado = await enviarMensagensDaHomologacao(selecao);
    return res.status(resultado.conflito ? 409 : resultado.error ? 412 : resultado.ok ? 200 : 207).json(resultado);
  }
  if (dados.acao !== 'enviar' || dados.confirmacao !== 'AUTORIZO_O_ENVIO_DE_TESTE') {
    return res.status(400).json({ error: 'Ação ou confirmação inválida.' });
  }

  const checagem = await verificar();
  if (!checagem.ok) return res.status(412).json({ error: 'Há uma conexão ou arquivo pendente.', checagem });

  // Uma execução por hora, mesmo com cliques repetidos ou solicitações concorrentes.
  const trava = await cmd(['SET', 'chk_teste_entrega:envio', '1', 'NX', 'EX', '3600']);
  if (trava !== 'OK') return res.status(409).json({ error: 'Já houve um teste recentemente. Aguarde uma hora.' });

  const destino = destinatarios();
  const orderId = `TESTE${randomBytes(16).toString('hex')}`;
  const reg = {
    produto: selecao.produto, bumps: selecao.bumps, nome: 'Luiz',
    email: destino.email, whatsapp: destino.numero, testeEntrega: true,
  };
  try {
    // Direito temporário isolado, expira automaticamente; sem registro de compra no MP.
    const slugs = selecao.arquivos.map((a) => a.slug);
    await cmd(['SET', `chk_receitas_access:${orderId}`,
      JSON.stringify({ slugs, ativo: true }), 'EX', '172800']);

    // Reutiliza exatamente a entrega real, com comunicação explícita de TESTE.
    const [email, whatsapp] = await Promise.allSettled([
      enviarEntrega(reg, orderId), enviarWhatsAppReceitas(reg, orderId),
    ]);
    const emailOk = email.status === 'fulfilled' && email.value?.enviado === true;
    const whatsappOk = whatsapp.status === 'fulfilled' && whatsapp.value?.enviado === true;
    return res.status(emailOk && whatsappOk ? 200 : 207).json({
      ok: emailOk && whatsappOk,
      email: emailOk ? 'Aceito pelo Resend' : 'Não confirmado',
      whatsapp: whatsappOk ? 'Aceito pela Evolution (confirme os anexos no aparelho)' : 'Não confirmado',
      plano: reg.produto, bumps: reg.bumps, totalPdf: slugs.length,
      aviso: 'Nenhum pagamento foi gerado. Links temporários deste teste expiram em 48 horas.',
    });
  } catch {
    return res.status(503).json({ error: 'Falha ao preparar o teste. Não foi criada cobrança.' });
  }
}
