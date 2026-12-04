// Oferta de recuperação das 150 Receitas: 15% somente no guia principal.
// O token liga a oferta a um e-mail e a um plano e expira 72h após sua geração,
// ou seja, 48h após o terceiro lembrete programado para 24h.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const PERCENTUAL_RECUPERACAO = 15;
const receitas = new Set(['receitas_essencial', 'receitas_premium']);
const normalizarEmail = (v) => String(v || '').trim().toLowerCase();
const chave = () => process.env.RECUPERACAO_DESCONTO_SECRET || process.env.MP_WEBHOOK_SECRET || '';

export const chaveCompradorReceitas = (produto, email) =>
  `chk_pago_receitas:${produto}:${normalizarEmail(email)}`;

function assinatura(payload, secret) {
  return createHmac('sha256', secret).update('pulso-recuperacao-v1|' + payload).digest('base64url');
}

export function gerarCupomReceitas(produto, email, agora = Date.now()) {
  const seg = chave(), e = normalizarEmail(email);
  if (!seg || !receitas.has(produto) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return '';
  const exp = Math.floor(agora / 1000) + 72 * 60 * 60;
  const payload = Buffer.from(JSON.stringify({ v: 1, p: produto, e, exp })).toString('base64url');
  return payload + '.' + assinatura(payload, seg);
}

export function validarCupomReceitas(token, produto, email, agora = Date.now()) {
  const seg = chave(), e = normalizarEmail(email);
  if (!seg || !receitas.has(produto) || typeof token !== 'string' || token.length > 700) return false;
  const partes = token.split('.');
  if (partes.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(partes[0]) || !/^[A-Za-z0-9_-]+$/.test(partes[1])) return false;
  try {
    const esperada = Buffer.from(assinatura(partes[0], seg));
    const recebida = Buffer.from(partes[1]);
    if (esperada.length !== recebida.length || !timingSafeEqual(esperada, recebida)) return false;
    const data = JSON.parse(Buffer.from(partes[0], 'base64url').toString('utf8'));
    const t = Math.floor(agora / 1000);
    return data.v === 1 && data.p === produto && data.e === e &&
      Number.isInteger(data.exp) && data.exp > t && data.exp <= t + 7 * 24 * 3600;
  } catch { return false; }
}

export function precoRecuperado(precoNormal) {
  const centavos = Math.round(Number(precoNormal) * 100);
  return Math.round(centavos * (100 - PERCENTUAL_RECUPERACAO) / 100) / 100;
}

export function aplicarCupomReceitas(calculo) {
  if (!calculo?.itens?.length || !receitas.has(calculo.produto?.flag)) return calculo;
  const normal = Math.round(calculo.itens[0].valor * 100);
  const novo = Math.round(normal * (100 - PERCENTUAL_RECUPERACAO) / 100);
  const centavos = calculo.centavos - (normal - novo);
  return {
    ...calculo, centavos, valor: (centavos / 100).toFixed(2),
    itens: [{ ...calculo.itens[0], valor: novo / 100 }, ...calculo.itens.slice(1)],
    descontoRecuperacao: normal - novo,
  };
}
