import { createHash } from 'node:crypto';
import { cmd } from './redis.js';

export const PRECO_HOMOLOGACAO = 1;
const PRODUTO = 'receitas_essencial';
const HASH = 'be72c7a20b8b8b3152abdedc9e951c1f90b44ccdedbc452048ae92dcbc437e83';
const EXPIRA_EM = Date.parse('2026-12-12T04:04:04.152Z');
export const TENTATIVA_HOMOLOGACAO = '4ebaefcc-4c0f-41e3-bcac-6d2c47dbffce';
const CHAVE_TENTATIVA = 'homologacao-real:' + TENTATIVA_HOMOLOGACAO;
const CHAVE_PEDIDO = CHAVE_TENTATIVA + ':pedido';

export function acessoHomologacao(req, produto) {
  const token = req.headers?.['x-pulso-homologacao'];
  return process.env.VERCEL_ENV === 'production' && process.env.MP_MODO_TESTE !== '1'
    && produto === PRODUTO && typeof token === 'string' && /^[a-f0-9]{48}$/.test(token)
    && createHash('sha256').update(token).digest('hex') === HASH;
}

export function homologacaoAtiva(req, produto) {
  return Date.now() < EXPIRA_EM && acessoHomologacao(req, produto);
}

export async function reservarHomologacao(pedido, whatsapp) {
  const hash = createHash('sha256').update(JSON.stringify({ pedido, whatsapp })).digest('hex');
  const reservado = await cmd(['SET', CHAVE_TENTATIVA, hash, 'NX', 'EX', '86400']);
  return Boolean(reservado) || await cmd(['GET', CHAVE_TENTATIVA]) === hash;
}

export function salvarPedidoHomologacao(id) {
  return cmd(['SET', CHAVE_PEDIDO, String(id), 'EX', '86400']);
}

export async function consultarHomologacao() {
  const id = await cmd(['GET', CHAVE_PEDIDO]);
  if (!id) return { criado: false };
  const chaves = ['chk_st:', 'chk_dash:', 'chk_hom_recebido_email:', 'chk_hom_recebido_wa:',
    'chk_hom_emails:', 'chk_hom_lembrete_wa:', 'chk_mail:', 'chk_wa:'];
  const [status, dashboard, recebidoEmail, recebidoWhatsapp, emailsRecuperacao, lembreteWhatsapp,
    aprovadoEmail, aprovadoWhatsapp] = await Promise.all(chaves.map(chave => cmd(['GET', chave + id])));
  return { criado: true, id, status, dashboard: dashboard === '1',
    pedidoRecebido: { email: recebidoEmail === '1', whatsapp: recebidoWhatsapp === '1' },
    emailsRecuperacao: JSON.parse(emailsRecuperacao || '[]'),
    lembreteWhatsapp: lembreteWhatsapp === '1',
    entrega: { email: aprovadoEmail === '1', whatsapp: aprovadoWhatsapp === '1' } };
}
