// Limites de parcelamento por catálogo, sem alterar as regras do Programa FIRME.
// O checkout mostra apenas os planos devolvidos pelo Mercado Pago para cartão/valor.
export function limiteParcelas(produto) {
  const receitas = produto === 'receitas_essencial' || produto === 'receitas_premium';
  const chave = receitas ? 'MAX_PARCELAS_RECEITAS' : 'MAX_PARCELAS';
  const padrao = receitas ? 12 : 3;
  const definido = Number.parseInt(String(process.env[chave] || ''), 10);
  return Number.isInteger(definido) && definido >= 1 ? Math.min(definido, 12) : padrao;
}
