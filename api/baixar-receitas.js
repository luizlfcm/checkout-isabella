// Link pessoal e duradouro → verifica acesso pago e emite download temporário R2.
import { decodificarToken, possuiArquivo, assinarUrlR2 } from './_lib/receitas.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).end();
  res.setHeader('Cache-Control', 'no-store');
  const dados = decodificarToken(req.query?.t);
  if (!dados) return res.status(403).json({ error: 'Link inválido.' });
  try {
    if (!(await possuiArquivo(dados.id, dados.slug))) return res.status(403).json({ error: 'Acesso não disponível.' });
    return res.redirect(302, assinarUrlR2(dados.slug, undefined, { download: true }));
  } catch (e) {
    console.error('Baixar receitas', e?.message);
    return res.status(503).json({ error: 'Arquivo temporariamente indisponível. Tente novamente.' });
  }
}
