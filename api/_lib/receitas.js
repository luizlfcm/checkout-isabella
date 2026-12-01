// Entrega dos ebooks das 150 Receitas: PDFs privados no Cloudflare R2,
// links permanentes assinados por pedido e URLs temporárias para o arquivo.
// Nenhuma chave do R2/Evolution é enviada ao navegador.
import { createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { cmd } from './redis.js';

export const ARQUIVOS = Object.freeze({
  receitas150: { nome: '150 Almoços Fitness', env: 'R2_KEY_RECEITAS_150' },
  substituicoes: { nome: 'Guia de Substituições', env: 'R2_KEY_SUBSTITUICOES' },
  lista: { nome: 'Lista de Compras', env: 'R2_KEY_LISTA' },
  planner: { nome: 'Planner Semanal', env: 'R2_KEY_PLANNER' },
  marmitas: { nome: '30 Dias de Marmitas Práticas', env: 'R2_KEY_MARMITAS' },
  plannerMarmitas: { nome: 'Planner das Marmitas', env: 'R2_KEY_PLANNER_MARMITAS' },
  listasMarmitas: { nome: 'Listas de Compras das Marmitas', env: 'R2_KEY_LISTAS_MARMITAS' },
  lanches: { nome: '15 Lanches Saudáveis', env: 'R2_KEY_LANCHES' },
  airfryer60: { nome: '60 Receitas para Air Fryer', env: 'R2_KEY_AIRFRYER_60' },
  sobremesas60: { nome: '60 Sobremesas Fitness', env: 'R2_KEY_SOBREMESAS_60' },
  fibermaxxing30: { nome: 'Fibermaxxing — Seu Plano de 30 Dias', env: 'R2_KEY_FIBERMAXXING_30' },
  fibermaxxingChecklist: { nome: 'Fibermaxxing — Planner e Checklists', env: 'R2_KEY_FIBERMAXXING_CHECKLISTS' },
});

export function ehReceitas(produto) {
  return produto === 'receitas_essencial' || produto === 'receitas_premium';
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
];

// Não cobrar enquanto não for possível enviar ambos os canais e cada PDF vendido.
export function entregaPronta(produto, bumps = []) {
  if (process.env.RECEITAS_ATIVAS !== '1' || !ehReceitas(produto)) return false;
  if (!CONFIG_ENV.every((k) => !!String(process.env[k] || '').trim())) return false;
  if (String(process.env.RECEITAS_DOWNLOAD_SECRET).length < 32) return false;
  // Impede cobrar quando um endpoint ou nome de bucket obviamente não pode funcionar.
  if (!String(process.env.CHECKOUT_URL).startsWith('https://')) return false;
  if (!String(process.env.EVOLUTION_API_URL).startsWith('https://')) return false;
  if (!/^\w{32}$/.test(String(process.env.R2_ACCOUNT_ID))) return false;
  if (!/^[a-zA-Z0-9-]+$/.test(String(process.env.R2_BUCKET))) return false;
  return arquivosDaCompra(produto, bumps).every((a) => !!String(process.env[ARQUIVOS[a.slug].env] || '').trim());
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

const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const hmac = (key, str) => createHmac('sha256', key).update(str).digest();

// AWS Signature V4, endpoint S3 compatível do R2. Uma URL só dura 10 minutos.
export function assinarUrlR2(slug, agora = new Date()) {
  const obj = ARQUIVOS[slug];
  if (!obj) throw new Error('Arquivo desconhecido');
  const key = process.env[obj.env];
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
  const arquivos = arquivosDaCompra(reg.produto, reg.bumps);
  const listar = (itens) => itens.map((item) => {
    const link = linkArquivo(orderId, item.slug);
    return link ? `• *${item.nome}*\n${link}` : '';
  });
  const principal = listar(arquivos.filter((a) => ['receitas150', 'substituicoes', 'lista'].includes(a.slug)));
  const premium = listar(arquivos.filter((a) => ['planner', 'marmitas', 'plannerMarmitas', 'listasMarmitas', 'lanches'].includes(a.slug)));
  const extras = listar(arquivos.filter((a) => ['airfryer60', 'sobremesas60', 'fibermaxxing30', 'fibermaxxingChecklist'].includes(a.slug)));
  if ([...principal, ...premium, ...extras].some((linha) => !linha)) return '';

  const nome = String(reg.nome || '').trim().split(/\s+/)[0].replace(/[\r\n*~_`]/g, '').slice(0, 35) || 'tudo bem';
  const plano = reg.produto === 'receitas_premium' ? 'Premium' : 'Essencial';
  const secoes = [
    `📗 *MATERIAIS PRINCIPAIS*\n${principal.join('\n\n')}`,
    ...(premium.length ? [`🎁 *BÔNUS DO PREMIUM*\n${premium.join('\n\n')}`] : []),
    ...(extras.length ? [`✨ *EXTRAS QUE VOCÊ ADICIONOU*\n${extras.join('\n\n')}`] : []),
  ];

  return `Olá, ${nome}! 💚\n\n*Pagamento confirmado!* Seu *150 Almoços Fitness — ${plano}* já está liberado.\n\n` +
    `📲 *Como receber seus PDFs:* toque no link abaixo de cada título para abrir e salvar o arquivo no celular.\n\n` +
    secoes.join('\n\n') +
    `\n\n✅ *Guarde esta mensagem:* os links pessoais continuam disponíveis para você baixar novamente quando precisar.\n` +
    `📧 Também enviamos os acessos para o e-mail informado na compra.\n` +
    `❓ Dúvidas? suporte@isabellabianchi.com.br\n\n` +
    `*Equipe Pulso* · Isabella Bianchi`;
}

export async function enviarWhatsAppReceitas(reg, orderId) {
  const host = String(process.env.EVOLUTION_API_URL || '').replace(/\/$/, '');
  const instance = String(process.env.EVOLUTION_INSTANCE || '');
  const key = process.env.EVOLUTION_API_KEY;
  const num = String(reg.whatsapp || '').replace(/\D/g, '');
  if (!host.startsWith('https://') || !instance || !key || !/^55\d{10,11}$/.test(num)) return { enviado: false, motivo: 'Evolution ou número não configurado' };
  const texto = mensagemWhatsAppReceitas(reg, orderId);
  if (!texto) return { enviado: false, motivo: 'links de entrega incompletos' };
  try {
    const r = await fetch(`${host}/message/sendText/${encodeURIComponent(instance)}`, {
      method: 'POST', headers: { apikey: key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ number: num, text: texto }),
    });
    if (!r.ok) { console.error('Evolution: envio de links falhou', r.status); return { enviado: false, motivo: `HTTP ${r.status}` }; }
    return { enviado: true };
  } catch (e) { console.error('Evolution: sem conexão', e?.message); return { enviado: false, motivo: 'sem conexão' }; }
}
