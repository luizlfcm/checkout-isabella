import { createHash } from 'node:crypto';
import { cmd } from './redis.js';
import { enfileirarAvisoReceitas, publicacaoQStash } from './fila-whatsapp.js';
import { chaveRegistro, registrarStatus, statusDetalhado } from './pedido.js';
import { mpFetch } from './mp.js';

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

// Reagenda somente o pedido associado ao link autorizado, preservando o Pix e os e-mails.
export async function recuperarAvisosHomologacao() {
  const id = await cmd(['GET', CHAVE_PEDIDO]);
  if (!id) return { ok: false, motivo: 'pedido ainda não criado' };
  const raw = await cmd(['GET', chaveRegistro(id)]);
  const reg = raw ? JSON.parse(raw) : null;
  if (reg?.homologacaoReal !== true || reg?.metodo !== 'pix') return { ok: false, motivo: 'pedido fora da homologação' };

  const r = await mpFetch('/v1/orders/' + encodeURIComponent(id));
  if (!r.ok || statusDetalhado(r.data) !== 'pendente') return { ok: false, motivo: 'Pix não está pendente' };
  if (reg.pixPedido?.venceEm && reg.pixPedido.venceEm <= Date.now()) return { ok: false, motivo: 'Pix expirado' };

  const inicio = Date.parse(reg.criadoEm);
  const espera = Number.isFinite(inicio) ? Math.max(0, (inicio + 1800000 - Date.now()) / 1000) : 1800;
  const tarefas = [enfileirarAvisoReceitas(id, 'confirmacao')];
  if (reg.whatsappRecuperacaoAutorizado === true) {
    tarefas.push(enfileirarAvisoReceitas(id, 'recuperacao', { atrasoSegundos: espera }));
  }
  const [confirmacao, lembrete] = await Promise.all(tarefas.map(tarefa =>
    tarefa.then(() => ({ agendado: true })).catch(erro => ({ agendado: false, motivo: erro.message }))));
  const dashboard = await registrarStatus(id, reg, 'pendente');
  return { ok: confirmacao.agendado && (!lembrete || lembrete.agendado), id, confirmacao, lembrete, dashboard,
    qstash: new URL(publicacaoQStash('diagnostico')).hostname };
}
