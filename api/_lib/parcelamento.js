// Limites de parcelamento por catálogo, sem alterar as regras do Programa FIRME.
// O checkout mostra apenas os planos devolvidos pelo Mercado Pago para cartão/valor.
export function limiteParcelas(produto) {
  const receitas = produto === 'receitas_essencial' || produto === 'receitas_premium';
  const chave = receitas ? 'MAX_PARCELAS_RECEITAS' : 'MAX_PARCELAS';
  // Produtos de receitas: no máximo 3x, mesmo se alguém ajustar a variável na Vercel.
  const teto = receitas ? 3 : 12;
  const padrao = 3;
  const definido = Number.parseInt(String(process.env[chave] || ''), 10);
  return Number.isInteger(definido) && definido >= 1 ? Math.min(definido, teto) : padrao;
}
