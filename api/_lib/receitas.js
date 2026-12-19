// Entrega dos ebooks das 150 Receitas: PDFs privados no Cloudflare R2,
// links permanentes assinados por pedido e URLs temporárias para o arquivo.
// Nenhuma chave do R2/Evolution é enviada ao navegador.
import { createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { cmd } from './redis.js';

export const ARQUIVOS = Object.freeze({
  receitas150: { nome: '150 Almoços Fitness', env: 'R2_KEY_RECEITAS_150', key: '150-almocos-fitness.pdf' },
  substituicoes: { nome: 'Guia de Substituições', env: 'R2_KEY_SUBSTITUICOES', key: 'guia-de-substituicoes.pdf' },
  lista: { nome: 'Lista de Compras', env: 'R2_KEY_LISTA', key: 'lista-de-compras-inteligente.pdf' },
  planner: { nome: 'Planner Semanal', env: 'R2_KEY_PLANNER', key: 'planner-semanal.pdf' },
  marmitas: { nome: '30 Dias de Marmitas Práticas', env: 'R2_KEY_MARMITAS', key: '30-dias-marmitas-praticas.pdf' },
  plannerMarmitas: { nome: 'Planner das Marmitas', env: 'R2_KEY_PLANNER_MARMITAS', key: 'planner-marmitas.pdf' },
  listasMarmitas: { nome: 'Listas de Compras das Marmitas', env: 'R2_KEY_LISTAS_MARMITAS', key: 'listas-compras-marmitas.pdf' },
  lanches: { nome: '15 Lanches Saudáveis', env: 'R2_KEY_LANCHES', key: '15-lanches-saudaveis-e-economicos.pdf' },
  airfryer60: { nome: '60 Receitas para Air Fryer', env: 'R2_KEY_AIRFRYER_60', key: '60-receitas-air-fryer.pdf' },
  sobremesas60: { nome: '60 Sobremesas Fitness', env: 'R2_KEY_SOBREMESAS_60', key: '60-sobremesas-fitness.pdf' },
  fibermaxxing30: { nome: 'Fibermaxxing — Seu Plano de 30 Dias', env: 'R2_KEY_FIBERMAXXING_30', key: 'fibermaxxing-30-dias.pdf' },
  fibermaxxingChecklist: { nome: 'Fibermaxxing — Planner e Checklists', env: 'R2_KEY_FIBERMAXXING_CHECKLISTS', key: 'fibermaxxing-checklists.pdf' },
});

// Os nomes enviados pelo proprietário ao bucket privado são públicos no código;
// o acesso ao conteúdo continua exigindo pedido aprovado e URL assinada.
// Variáveis R2_KEY_* são opcionais para futuras trocas de nome ou prefixo.
export function chaveObjetoR2(slug) {
  const arquivo = ARQUIVOS[slug];
  return arquivo ? String(process.env[arquivo.env] || arquivo.key).trim() : '';
}

export function ehReceitas(produto) {
  return produto === 'receitas_essencial' || produto === 'receitas_premium';
}

// Pedidos existentes (anteriores ao opt-in combinado) já solicitavam a entrega
// por WhatsApp. Novos pedidos registram a escolha explícita, inclusive false.
export function entregaWhatsAppAutorizada(reg) {
  return ehReceitas(reg.produto) && reg.whatsappAutorizado !== false &&
    /^55\d{10,11}$/.test(String(reg.whatsapp || '').replace(/\D/g, ''));
}

export function arquivosDaCompra(produto, bumpIds = []) {
  if (!ehReceitas(produto)) return [];
  const slugs = ['receitas150', 'substituicoes', 'lista'];
  if (produto === 'receitas_premium') slugs.push('planner', 'marmitas', 'plannerMarmitas', 'listasMarmitas', 'lanches');
  if (bumpIds.includes('airfryer_60')) slugs.push('airfryer60');
  if (bumpIds.includes('sobremesas_60')) slugs.push('sobremesas60');
  if (bumpIds.includes('fibermaxxing_30')) slugs.push('fibermaxxing30', 'fibermaxxingChecklist');
  return [...new Set(slugs)].map((slug) => ({ slug, nome: ARQUIVOS[slug].nome }));
}

const CONFIG_ENV = [
  'MP_ACCESS_TOKEN', 'MP_PUBLIC_KEY', 'MP_WEBHOOK_SECRET',
  'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'RESEND_API_KEY',
  'R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY',
  'RECEITAS_DOWNLOAD_SECRET', 'CHECKOUT_URL',
  'EVOLUTION_API_URL', 'EVOLUTION_API_KEY', 'EVOLUTION_INSTANCE',
  'QSTASH_TOKEN', 'QSTASH_CURRENT_SIGNING_KEY', 'QSTASH_NEXT_SIGNING_KEY',
];

// Não cobrar enquanto não for possível enviar ambos os canais e cada PDF vendido.
export function entregaPronta(produto, bumps = []) {
  // Produção usa um interruptor independente, sem liberar o Preview automaticamente.
  const ativaEmProducao = process.env.VERCEL_ENV === 'production' &&
    process.env.RECEITAS_PRODUCAO_ATIVAS === '1';
  if (!ehReceitas(produto) || (process.env.RECEITAS_ATIVAS !== '1' && !ativaEmProducao)) return false;
  if (!CONFIG_ENV.every((k) => !!String(process.env[k] || '').trim())) return false;
  if (String(process.env.RECEITAS_DOWNLOAD_SECRET).length < 32) return false;
  // Impede cobrar quando um endpoint ou nome de bucket obviamente não pode funcionar.
  if (!String(process.env.CHECKOUT_URL).startsWith('https://')) return false;
  if (!String(process.env.EVOLUTION_API_URL).startsWith('https://')) return false;
  if (!/^\w{32}$/.test(String(process.env.R2_ACCOUNT_ID))) return false;
  if (!/^[a-zA-Z0-9-]+$/.test(String(process.env.R2_BUCKET))) return false;
  return arquivosDaCompra(produto, bumps).every((a) => chaveObjetoR2(a.slug).endsWith('.pdf'));
}

const chaveAcesso = (id) => `chk_receitas_access:${id}`;
export async function definirAcessoReceitas(id, reg, ativo) {
  if (!ativo) { await cmd(['DEL', chaveAcesso(id)]); return; }
  const slugs = arquivosDaCompra(reg.produto, reg.bumps).map((a) => a.slug);
  // Sem TTL: o acesso ao conteúdo é vitalício, inclusive para recompras após 90 dias.
  await cmd(['SET', chaveAcesso(id), JSON.stringify({ slugs, ativo: true })]);
}

export async function possuiArquivo(id, slug) {
  const raw = await cmd(['GET', chaveAcesso(id)]);
  if (!raw) return false;
  const data = JSON.parse(raw);
  return data.ativo === true && Array.isArray(data.slugs) && data.slugs.includes(slug);
}

function hmacHex(data) {
  return createHmac('sha256', process.env.RECEITAS_DOWNLOAD_SECRET).update(data).digest('hex');
}

export function tokenArquivo(id, slug) {
  if (!ARQUIVOS[slug] || !/^[A-Za-z0-9_-]{8,100}$/.test(String(id))) return '';
  const body = Buffer.from(JSON.stringify({ id, slug }), 'utf8').toString('base64url');
  return `${body}.${hmacHex(body)}`;
}

export function decodificarToken(token) {
  const [body, sig, ...rest] = String(token || '').split('.');
  if (rest.length || !body || !/^[a-f\d]{64}$/.test(sig || '') || body.length > 300) return null;
  const a = Buffer.from(hmacHex(body), 'hex');
  const b = Buffer.from(sig, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return ARQUIVOS[data.slug] && /^[A-Za-z0-9_-]{8,100}$/.test(data.id) ? data : null;
  } catch { return null; }
}

export function linkArquivo(id, slug) {
  const base = String(process.env.CHECKOUT_URL || '').replace(/\/$/, '');
  const tok = tokenArquivo(id, slug);
  return base && tok ? `${base}/api/baixar-receitas?t=${encodeURIComponent(tok)}` : '';
}

// A Evolution API identifica o MIME pela extensão da URL. O caminho termina em
// .pdf e o rewrite da Vercel o direciona ao mesmo download autenticado.
export function urlDocumentoWhatsApp(id, slug) {
  const obj = ARQUIVOS[slug];
  if (!obj) return '';
  const nomeArquivo = chaveObjetoR2(slug).split('/').pop();
  const base = String(process.env.CHECKOUT_URL || '').replace(/\/$/, '');
  const token = tokenArquivo(id, slug);
  if (!base.startsWith('https://') || !token || !/\.pdf$/i.test(nomeArquivo)) return '';
  return `${base}/arquivo/${encodeURIComponent(token)}/${encodeURIComponent(nomeArquivo)}`;
}

const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const hmac = (key, str) => createHmac('sha256', key).update(str).digest();

// AWS Signature V4, endpoint S3 compatível do R2. Uma URL só dura 10 minutos.
export function assinarUrlR2(slug, agora = new Date()) {
  const obj = ARQUIVOS[slug];
  if (!obj) throw new Error('Arquivo desconhecido');
  const key = chaveObjetoR2(slug);
  const account = String(process.env.R2_ACCOUNT_ID || '');
  const bucket = String(process.env.R2_BUCKET || '');
  const access = String(process.env.R2_ACCESS_KEY_ID || '');
  const secret = String(process.env.R2_SECRET_ACCESS_KEY || '');
  if (!key || !/^[a-zA-Z0-9-]+$/.test(bucket) || !/^[a-f0-9]{32}$/i.test(account) || !access || !secret) throw new Error('R2 incompleto');
  const host = `${account}.r2.cloudflarestorage.com`;
  const path = `/${enc(bucket)}/${String(key).split('/').map(enc).join('/')}`;
  const dataHora = agora.toISOString().replace(/[:-]|\.\d{3}/g, '').slice(0, 15) + 'Z';
  const dia = dataHora.slice(0, 8);
  const scope = `${dia}/auto/s3/aws4_request`;
  const params = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${access}/${scope}`,
    'X-Amz-Date': dataHora,
    'X-Amz-Expires': '600',
    'X-Amz-SignedHeaders': 'host',
  };
  const query = Object.keys(params).sort().map((k) => `${enc(k)}=${enc(params[k])}`).join('&');
  const canonical = `GET\n${path}\n${query}\nhost:${host}\n\nhost\nUNSIGNED-PAYLOAD`;
  const stringToSign = `AWS4-HMAC-SHA256\n${dataHora}\n${scope}\n${sha256(canonical)}`;
  const signature = hmac(hmac(hmac(hmac(`AWS4${secret}`, dia), 'auto'), 's3'), 'aws4_request');
  const signed = createHmac('sha256', signature).update(stringToSign).digest('hex');
  return `https://${host}${path}?${query}&X-Amz-Signature=${signed}`;
}

export function mensagemWhatsAppReceitas(reg, orderId) {
  if (!ehReceitas(reg.produto) || !orderId) return '';
  const quantidade = arquivosDaCompra(reg.produto, reg.bumps).length;
  const nome = String(reg.nome || '').trim().split(/\s+/)[0].replace(/[\r\n*~_`]/g, '').slice(0, 35) || 'tudo bem';
  const plano = reg.produto === 'receitas_premium' ? 'Premium' : 'Essencial';
  const teste = reg.testeEntrega === true;
  const abertura = teste
    ? '🧪 *TESTE DE ENTREGA*\nEsta é uma verificação técnica. *Nenhuma compra foi realizada e nenhum valor foi cobrado.*'
    : `✅ *Pagamento confirmado!*\nSeu *150 Almoços Fitness — ${plano}* está liberado. ✨`;
  return `💚 *PULSO | SAÚDE EM MOVIMENTO*\n\nOlá, ${nome}!\n\n${abertura}\n\n` +
    `📚 *Você receberá ${quantidade} ${quantidade === 1 ? 'arquivo PDF' : 'arquivos PDF'} aqui no WhatsApp*, como documentos separados. Eles serão enviados a seguir, um por um.\n\n` +
    `*📲 Como aproveitar seus materiais:*\n` +
    `1️⃣ Abra o primeiro PDF para começar pelas receitas.\n` +
    `2️⃣ Salve os documentos no celular para consultar sempre que quiser.\n` +
    `3️⃣ Confira o e-mail com seus links pessoais de download.\n\n` +
    (teste
      ? '📧 *E-mail de teste:* seus links privados são válidos por 48 horas.\n\n'
      : '📧 *No seu e-mail:* você também encontrará os links pessoais para baixar novamente os materiais. Guarde esse e-mail para acessar novamente!\n\n') +
    `💬 *Precisa de ajuda?*\nsuporte@isabellabianchi.com.br\n\n` +
    `*Pulso Saúde em Movimento*\n_Isabella Bianchi · Nutricionista_\n_Luiz Miranda · Treinador Esportivo_\n📲 @pulsosaudeemmovimento`;
}

const chaveWhatsApp = (id, parte) => `chk_wa_receitas:${id}:${parte}`;
const prazoRegistro = String(60 * 60 * 24 * 90);
// Evita disparar vários anexos consecutivos sem intervalo. Pausa limitada para
// não alongar demais a execução de pagamentos/webhooks na Vercel.
const intervaloEntrePdfsMs = 7000;
const aguardarEnvio = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function postarEvolution(host, instance, key, rota, corpo) {
  const r = await fetch(`${host}/message/${rota}/${encodeURIComponent(instance)}`, {
    method: 'POST',
    headers: { apikey: key, 'Content-Type': 'application/json' },
    body: JSON.stringify(corpo),
    // O ebook principal tem quase 40 MB: a Evolution precisa de tempo para
    // obter o PDF do R2 antes de responder à chamada de mídia.
    signal: AbortSignal.timeout(rota === 'sendMedia' ? 75000 : 20000),
  });
  return r.ok;
}

export async function enviarWhatsAppReceitas(reg, orderId, { aguardar = aguardarEnvio, acessoAtivo } = {}) {
  if (!entregaWhatsAppAutorizada(reg)) return { enviado: false, motivo: 'WhatsApp não autorizado' };
  const host = String(process.env.EVOLUTION_API_URL || '').replace(/\/$/, '');
  const instance = String(process.env.EVOLUTION_INSTANCE || '');
  const key = process.env.EVOLUTION_API_KEY;
  const num = String(reg.whatsapp || '').replace(/\D/g, '');
  if (!host.startsWith('https://') || !instance || !key || !/^55\d{10,11}$/.test(num)) return { enviado: false, motivo: 'Evolution ou número não configurado' };
  const texto = mensagemWhatsAppReceitas(reg, orderId);
  if (!texto) return { enviado: false, motivo: 'links de entrega incompletos' };

  const arquivos = arquivosDaCompra(reg.produto, reg.bumps);
  const documentos = arquivos.map((item, i) => ({
    ...item, ordem: i + 1,
    // Link privado permanente para contingência e controle de acesso por pedido.
    url: urlDocumentoWhatsApp(orderId, item.slug),
    nomeArquivo: chaveObjetoR2(item.slug).split('/').pop(),
  }));
  if (documentos.some((a) => !a.url)) return { enviado: false, motivo: 'documentos privados não configurados' };

  try {
    // Um marcador por etapa: se houver timeout/reprocessamento, não reenvia os PDFs aceitos.
    const introKey = chaveWhatsApp(orderId, 'intro');
    if (!(await cmd(['GET', introKey]))) {
      if (!(await postarEvolution(host, instance, key, 'sendText', { number: num, text: texto }))) {
        return { enviado: false, motivo: 'WhatsApp não aceitou mensagem inicial' };
      }
      await cmd(['SET', introKey, '1', 'EX', prazoRegistro]);
    }

    const falhas = [];
    let tentativasDeAnexo = 0;
    for (const doc of documentos) {
      const arquivoKey = chaveWhatsApp(orderId, doc.slug);
      if (await cmd(['GET', arquivoKey])) continue;
      try {
        // O direito pode ser revogado por reembolso enquanto a fila executa.
        if (acessoAtivo && !(await acessoAtivo(doc.slug))) {
          return { enviado: false, motivo: 'acesso revogado durante a entrega' };
        }
        // Só espera entre anexos efetivamente tentados nesta execução. Em um
        // reenvio, não atrasa por documentos já aceitos e não os duplica.
        if (tentativasDeAnexo > 0) await aguardar(intervaloEntrePdfsMs);
        tentativasDeAnexo++;
        const aceito = await postarEvolution(host, instance, key, 'sendMedia', {
          number: num,
          mediatype: 'document',
          mimetype: 'application/pdf',
          // Produção: cada anexo assinado na hora, direto do R2 (sem proxy Vercel).
          // Preview mantém a rota privada de homologação anterior.
          media: process.env.VERCEL_ENV === 'production' ? assinarUrlR2(doc.slug) : doc.url,
          fileName: doc.nomeArquivo,
          caption: `📘 ${String(doc.ordem).padStart(2, '0')}/${documentos.length} · ${doc.nome}`,
        });
        if (!aceito) throw new Error('API não aceitou o documento');
        await cmd(['SET', arquivoKey, '1', 'EX', prazoRegistro]);
      } catch (e) {
        console.error('Evolution: documento pendente', { orderId, arquivo: doc.slug, motivo: e?.message });
        falhas.push(doc);
      }
    }

    if (falhas.length) {
      // Se a mídia falhar, o cliente ainda consegue baixar os itens pelo link privado.
      const fallbackKey = chaveWhatsApp(orderId, 'fallback');
      if (!(await cmd(['GET', fallbackKey]))) {
        const links = falhas.map((a) => `• *${a.nome}*\n${linkArquivo(orderId, a.slug)}`);
        const aviso = `Alguns documentos não puderam ser anexados agora. Você pode baixar esses PDFs com segurança pelos links abaixo:\n\n${links.join('\n\n')}\n\nOs mesmos acessos estão no seu e-mail. Se precisar de ajuda, escreva para suporte@isabellabianchi.com.br.\n\n*Pulso Saúde em Movimento* · Isabella Bianchi e Luiz Miranda 💚`;
        if (await postarEvolution(host, instance, key, 'sendText', { number: num, text: aviso })) {
          await cmd(['SET', fallbackKey, '1', 'EX', prazoRegistro]);
        }
      }
      return { enviado: false, motivo: `${falhas.length} documento(s) aguardando reenvio` };
    }

    const finalKey = chaveWhatsApp(orderId, 'concluido');
    if (!(await cmd(['GET', finalKey]))) {
      const recado = reg.testeEntrega === true
        ? `✅ *Teste concluído!* A Evolution aceitou o envio dos ${documentos.length} PDFs. Confira se todos chegaram e abrem corretamente no celular. Nenhuma cobrança foi realizada.\n\n*Pulso Saúde em Movimento* · Isabella Bianchi e Luiz Miranda 💚`
        : `🎉 *Entrega concluída!*\n\nSeus ${documentos.length} PDFs foram enviados acima. Agora é só salvar os materiais e escolher por onde começar!\n\n📧 *Dica:* guarde o e-mail com seus links pessoais para baixar novamente quando precisar.\n\n*Pulso Saúde em Movimento*\n_Isabella Bianchi e Luiz Miranda_ 💚`;
      if (!(await postarEvolution(host, instance, key, 'sendText', { number: num, text: recado }))) {
        return { enviado: false, motivo: 'mensagem final pendente' };
      }
      await cmd(['SET', finalKey, '1', 'EX', prazoRegistro]);
    }
    return { enviado: true };
  } catch (e) {
    console.error('Evolution: entrega interrompida', { orderId, motivo: e?.message });
    return { enviado: false, motivo: 'falha temporária no envio' };
  }
}
