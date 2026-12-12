import { createHash } from 'node:crypto';
import { cmd } from './redis.js';

export const PRECO_HOMOLOGACAO = 1;
const PRODUTO = 'receitas_essencial';
const HASH = 'ace3d92a8580d03e8ce0cd93f8febe6ade120ef7ffd8aca339c8dc70a95ec111';
const EXPIRA_EM = Date.parse('2026-12-12T02:52:58.663Z');
export const TENTATIVA_HOMOLOGACAO = 'a98a6827-9fae-4068-992d-d1de417dbe37';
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
  const [status, dashboard] = await Promise.all([
    cmd(['GET', 'chk_st:' + id]),
    cmd(['GET', 'chk_dash:' + id]),
  ]);
  return { criado: true, id, status, dashboard: dashboard === '1' };
}
