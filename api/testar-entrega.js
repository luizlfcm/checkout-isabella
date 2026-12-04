// Ferramenta temporária de homologação: NÃO cria pedido, NÃO acessa o MP e
// NÃO envia Purchase ao Pixel/CAPI/dashboard. Desabilitada por padrão.
// Somente destinos de teste declarados no servidor podem receber mensagens.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { ARQUIVOS, arquivosDaCompra, assinarUrlR2, enviarWhatsAppReceitas } from './_lib/receitas.js';
import { enviarEntrega } from './_lib/email.js';
import { cmd } from './_lib/redis.js';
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
  if (!host.startsWith('https://') || !key || !inst) return false;
  try {
    const r = await fetch(`${host}/instance/connectionState/${encodeURIComponent(inst)}`, {
      headers: { apikey: key }, signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return false;
    const body = await r.json();
    return body?.instance?.state === 'open';
  } catch { return false; }
}

async function verificar() {
  const arquivos = await Promise.all(Object.keys(ARQUIVOS).map(checarArquivo));
  let redis = false;
  try { redis = (await cmd(['PING'])) === 'PONG'; } catch { /* sem log de tokens */ }
  const evolution = await checarEvolution();
  const emailConfigurado = !!String(process.env.RESEND_API_KEY || '').trim() &&
    !!String(process.env.EMAIL_FROM || '').trim();
  const downloadConfigurado = String(process.env.RECEITAS_DOWNLOAD_SECRET || '').length >= 32 &&
    String(process.env.CHECKOUT_URL || '').startsWith('https://');
  const destinos = !!destinatarios();
  return {
    ok: arquivos.every((x) => x.ok) && redis && evolution && emailConfigurado && downloadConfigurado && destinos,
    r2: { encontrados: arquivos.filter((a) => a.ok).length, total: arquivos.length,
      pendentes: arquivos.filter((a) => !a.ok).map((a) => ({ arquivo: a.slug, http: a.http })) },
    redis, evolution, emailConfigurado, downloadConfigurado, destinos,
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
  if (dados.acao === 'enviar-email') {
    if (process.env.VERCEL_ENV !== 'preview' || process.env.MP_MODO_TESTE !== '1') {
      return res.status(404).json({ error: 'E-mail isolado disponível somente no Preview sandbox.' });
    }
    if (dados.confirmacao !== 'AUTORIZO_EMAIL_TESTE') {
      return res.status(400).json({ error: 'Confirmação do envio isolado ausente.' });
    }
    const destino = destinatarios();
    if (!destino || !process.env.RESEND_API_KEY ||
        !String(process.env.R2_ACCOUNT_ID || '').trim() ||
        !String(process.env.R2_BUCKET || '').trim() ||
        !String(process.env.R2_ACCESS_KEY_ID || '').trim() ||
        !String(process.env.R2_SECRET_ACCESS_KEY || '').trim()) {
      return res.status(412).json({ error: 'Destinatário, R2 ou Resend incompleto no Preview.' });
    }
    const limite = 'chk_teste_entrega:email_somente:limite';
    if (await cmd(['SET', limite, '1', 'NX', 'EX', '3600']) !== 'OK') {
      return res.status(409).json({ error: 'O teste isolado de e-mail já foi iniciado recentemente.' });
    }
    const reg = {
      produto: selecao.produto, bumps: selecao.bumps, nome: 'Luiz',
      email: destino.email, whatsapp: destino.numero, testeEntrega: true,
    };
    try {
      const result = await enviarEntrega(reg, 'EMAILTESTE' + randomBytes(16).toString('hex'));
      if (!result.enviado) throw new Error('Resend não aceitou o e-mail de teste');
      return res.status(200).json({
        ok: true, email: 'Aceito pelo Resend', totalPdf: selecao.arquivos.length,
        aviso: 'Apenas e-mail. Nenhum WhatsApp ou pagamento gerado. Links diretos do R2 válidos por 24 horas.',
      });
    } catch (e) {
      await cmd(['DEL', limite]).catch(() => {});
      console.error('homologacao: e-mail de teste não enviado', { motivo: e?.message });
      return res.status(503).json({ error: 'Falha ao enviar e-mail isolado. Consulte o log do Preview.' });
    }
  }
  if (dados.acao === 'verificar') {
    const resultado = await verificar();
    return res.status(200).json({ ...resultado, previa: {
      produto: selecao.produto, bumps: selecao.bumps,
      totalPdf: selecao.arquivos.length, arquivos: selecao.arquivos.map((item) => item.nome),
    } });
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
      whatsapp: whatsappOk ? 'Link pessoal da biblioteca aceito pela Evolution (confirme abertura no aparelho)' : 'Não confirmado',
      plano: reg.produto, bumps: reg.bumps, totalPdf: slugs.length,
      aviso: 'Nenhum pagamento foi gerado. WhatsApp: link pessoal da biblioteca com todos os PDFs. E-mail: links diretos do R2 válidos por 24 horas.',
    });
  } catch {
    return res.status(503).json({ error: 'Falha ao preparar o teste. Não foi criada cobrança.' });
  }
}
