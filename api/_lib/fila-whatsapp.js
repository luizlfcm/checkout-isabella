// Entrega assíncrona dos PDFs de pedidos aprovados. QStash guarda o trabalho e
// tenta de novo em falhas da Evolution/Vercel; cada PDF possui marcador idempotente no Redis.
// Sem dados pessoais na fila: o único parâmetro é o ID interno do pedido.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { cmd } from './redis.js';

const ID_RE = /^[A-Za-z0-9_-]{8,100}$/;
const CHAVE_FILA = (id) => 'chk_wa_fila:' + id;
const CHAVE_CONCLUIDO = (id) => 'chk_wa:' + id;
const PRAZO_FILA = String(60 * 60 * 2);

export function publicacaoQStash(destino) {
  const base = String(process.env.QSTASH_URL || 'https://qstash.upstash.io').trim().replace(/\/+$/, '');
  if (!/^https:\/\/qstash(?:-(?:us-east-1|eu-central-1))?\.upstash\.io$/.test(base)) {
    throw new Error('URL regional do QStash inválida');
  }
  return base + '/v2/publish/' + destino;
}

export function destinoWhatsApp(id) {
  const base = String(process.env.CHECKOUT_URL || '').replace(/\/$/, '');
  if (!base.startsWith('https://') || !ID_RE.test(String(id))) throw new Error('Destino da fila inválido');
  return base + '/api/processar-entrega/' + encodeURIComponent(id);
}

// O lembrete comercial usa a MESMA função Vercel, mas um destino assinado distinto.
export function destinoRecuperacaoWhatsApp(id) {
  return destinoWhatsApp(id) + '/recuperacao';
}

export function destinoConfirmacaoPix(id) {
  return destinoWhatsApp(id) + '/confirmacao';
}

export async function enfileirarAvisoReceitas(id, tipo, { atrasoSegundos = 1800 } = {}) {
  const recuperacao = tipo === 'recuperacao';
  const destino = recuperacao ? destinoRecuperacaoWhatsApp(id) : destinoConfirmacaoPix(id);
  const token = String(process.env.QSTASH_TOKEN || '').trim();
  if (!token) throw new Error('QStash ausente');
  const r = await fetch(publicacaoQStash(destino), {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'text/plain',
      'Upstash-Method': 'POST',
      ...(recuperacao ? { 'Upstash-Delay': `${Math.max(0, Math.ceil(atrasoSegundos))}s` } : {}),
      'Upstash-Retries': '4',
      'Upstash-Deduplication-Id': 'pulso-' + tipo + '-' + id,
    },
    body: '',
    signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) throw new Error('Agendamento QStash HTTP ' + r.status);
}

export async function enviarTextoWhatsApp(numero, texto) {
  const host = String(process.env.EVOLUTION_API_URL || '').replace(/\/$/, '');
  const instancia = String(process.env.EVOLUTION_INSTANCE || '');
  const chave = String(process.env.EVOLUTION_API_KEY || '');
  if (!host.startsWith('https://') || !instancia || !chave) throw new Error('Evolution indisponível');
  const r = await fetch(host + '/message/sendText/' + encodeURIComponent(instancia), {
    method: 'POST',
    headers: { apikey: chave, 'Content-Type': 'application/json' },
    body: JSON.stringify({ number: numero, text: texto }),
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error('Evolution HTTP ' + r.status);
}

// JWT HS256 da Upstash, com dupla chave para permitir rotação. Verifica corpo
// vazio exato (publicação sem PII) e URL original, sem confiar no Host recebido.
export function assinaturaQStashValida(token, destino, corpo = '') {
  if (typeof token !== 'string' || token.length > 4096 || !destino) return false;
  const partes = token.split('.');
  if (partes.length !== 3 || partes.some((p) => !p || p.length > 3000)) return false;
  try {
    const cabecalho = JSON.parse(Buffer.from(partes[0], 'base64url').toString('utf8'));
    const carga = JSON.parse(Buffer.from(partes[1], 'base64url').toString('utf8'));
    if (cabecalho.alg !== 'HS256' || cabecalho.typ !== 'JWT') return false;
    const assinatura = Buffer.from(partes[2], 'base64url');
    if (assinatura.length !== 32) return false;
    const base = partes[0] + '.' + partes[1];
    const chaves = [process.env.QSTASH_CURRENT_SIGNING_KEY, process.env.QSTASH_NEXT_SIGNING_KEY]
      .filter((k) => typeof k === 'string' && k.length > 0);
    if (!chaves.some((chave) =>
      timingSafeEqual(createHmac('sha256', chave).update(base).digest(), assinatura))) return false;
    const agora = Math.floor(Date.now() / 1000);
    if (carga.iss !== 'Upstash' || carga.sub !== destino ||
        !Number.isFinite(carga.exp) || !Number.isFinite(carga.nbf) ||
        agora >= carga.exp || agora < carga.nbf) return false;
    const hash = createHash('sha256').update(corpo).digest('base64url');
    return typeof carga.body === 'string' && carga.body.replace(/=+$/, '') === hash;
  } catch { return false; }
}

// Somente compras aprovadas chegam aqui via processarPedido. A reserva curta
// protege contra webhook/polling/cartão chamarem simultaneamente.
export async function enfileirarWhatsApp(id) {
  if (!ID_RE.test(String(id))) throw new Error('Pedido inválido para a fila');
  if (await cmd(['GET', CHAVE_CONCLUIDO(id)])) return { enfileirado: true, concluido: true };

  const token = String(process.env.QSTASH_TOKEN || '').trim();
  const destino = destinoWhatsApp(id);
  if (!token || !process.env.QSTASH_CURRENT_SIGNING_KEY || !process.env.QSTASH_NEXT_SIGNING_KEY) {
    throw new Error('QStash não configurado para entrega privada');
  }

  const reserva = await cmd(['SET', CHAVE_FILA(id), 'reservando', 'NX', 'EX', '60']);
  if (reserva !== 'OK') return { enfileirado: true, existente: true };

  try {
    const resposta = await fetch(publicacaoQStash(destino), {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'text/plain',
        'Upstash-Method': 'POST',
        'Upstash-Timeout': '295s',
        'Upstash-Delay': '3s',
        'Upstash-Retries': '8',
        'Upstash-Retry-Delay': 'min(900000,pow(2,retried)*30000)',
        'Upstash-Deduplication-Id': 'pdfs-' + id,
      },
      body: '',
      signal: AbortSignal.timeout(12000),
    });
    if (!resposta.ok) throw new Error('QStash recusou o agendamento (HTTP ' + resposta.status + ')');
    const dados = await resposta.json().catch(() => ({}));
    await cmd(['SET', CHAVE_FILA(id), String(dados.messageId || 'agendado'), 'EX', PRAZO_FILA]);
    return { enfileirado: true };
  } catch (e) {
    // Retorna a possibilidade de novo agendamento quando houver falha de rede.
    await cmd(['DEL', CHAVE_FILA(id)]).catch(() => {});
    throw e;
  }
}

// Tarefas de pedido independentes: identificador interno, sem dados do comprador.
// Uma reserva Redis protege publicações concorrentes; QStash também deduplica.
export function destinoTarefaPedido(id, tipo) {
  if (!['pendencia','email'].includes(tipo)) throw new Error('Tarefa inválida');
  return destinoWhatsApp(id) + '/' + tipo;
}
export async function enfileirarTarefaPedido(id, tipo) {
  const destino = destinoTarefaPedido(id, tipo);
  const token = String(process.env.QSTASH_TOKEN || '').trim();
  if (!token || !process.env.QSTASH_CURRENT_SIGNING_KEY || !process.env.QSTASH_NEXT_SIGNING_KEY) throw new Error('QStash indisponível');
  const chave = 'chk_tarefa_fila:' + tipo + ':' + id;
  if (await cmd(['SET', chave, 'reservando', 'NX', 'EX', '15']) !== 'OK') {
    const estado = await cmd(['GET', chave]);
    if (estado === 'agendado') return;
    throw new Error('Publicação da tarefa ainda não confirmada');
  }
  try {
    const r = await fetch(publicacaoQStash(destino), {
      method: 'POST', headers: {
        Authorization: 'Bearer ' + token, 'Content-Type': 'text/plain',
        'Upstash-Method': 'POST', 'Upstash-Retries': '5',
        'Upstash-Timeout': '120s', 'Upstash-Deduplication-Id': 'pulso-tarefa-' + tipo + '-' + id,
      }, body: '', signal: AbortSignal.timeout(3500),
    });
    if (!r.ok) throw new Error('QStash HTTP ' + r.status);
    await cmd(['SET', chave, 'agendado', 'EX', '7200']);
  } catch (e) { await cmd(['DEL', chave]).catch(() => {}); throw e; }
}
