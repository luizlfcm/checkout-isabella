// Biblioteca privada dos materiais comprados; token assinado + acesso no Redis.
// Nenhum arquivo é público e a lista acompanha reembolsos / revogação de acesso.
import { ARQUIVOS, assinarUrlR2, decodificarToken, linkArquivo } from './_lib/receitas.js';
import { cmd } from './_lib/redis.js';

const ESSENCIAIS = new Set(['receitas150', 'substituicoes', 'lista', 'planner']);
const ORGANIZACAO = new Set(['marmitas', 'plannerMarmitas', 'listasMarmitas', 'lanches']);
function categoria(slug) {
  if (ESSENCIAIS.has(slug)) return 'Guias e materiais essenciais';
  if (ORGANIZACAO.has(slug)) return 'Planejamento e refeições práticas';
  return 'Bônus e conteúdos adicionais';
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Método não permitido.' });

  const token = typeof req.query?.t === 'string' ? req.query.t : '';
  const dados = decodificarToken(token);
  // Só o token especial para o guia principal dá acesso à biblioteca inteira.
  if (!dados || dados.slug !== 'receitas150') {
    return res.status(403).json({ error: 'Link pessoal inválido ou incompleto.' });
  }

  try {
    const raw = await cmd(['GET', 'chk_receitas_access:' + dados.id]);
    if (!raw) return res.status(403).json({ error: 'Biblioteca indisponível. Procure o suporte da Pulso.' });
    const acesso = JSON.parse(raw);
    if (acesso.ativo !== true || !Array.isArray(acesso.slugs) || !acesso.slugs.includes('receitas150')) {
      return res.status(403).json({ error: 'Biblioteca indisponível. Procure o suporte da Pulso.' });
    }

    const podeVer = new Set(acesso.slugs.filter(slug => Object.hasOwn(ARQUIVOS, slug)));
    // Preview protegido: links de PDFs apontam diretamente ao R2 por 10 minutos
    // para que o dono consiga testar os arquivos sem remover Vercel Authentication.
    // Production mantém os links de longa duração com checagem no Redis a cada download.
    const testePreview = process.env.VERCEL_ENV === 'preview' &&
      process.env.MP_MODO_TESTE === '1' && process.env.RECEITAS_ATIVAS !== '1';
    const arquivos = Object.entries(ARQUIVOS)
      .filter(([slug]) => podeVer.has(slug))
      .map(([slug, dadosArquivo], i) => ({
        numero: String(i + 1).padStart(2, '0'),
        nome: dadosArquivo.nome,
        grupo: categoria(slug),
        url: testePreview
          ? assinarUrlR2(slug)
          : linkArquivo(dados.id, slug),
      }));

    return res.status(200).json({
      ok: true,
      total: arquivos.length,
      arquivos,
      testePreview,
      aviso: testePreview
        ? 'Prévia protegida da Vercel. Os downloads temporários desta página duram 10 minutos; atualize para renovar.'
        : 'Seu link pessoal permanece válido enquanto o acesso à compra estiver ativo.',
    });
  } catch (e) {
    console.error('Biblioteca: indisponível', { motivo: e?.message });
    return res.status(503).json({ error: 'Não foi possível carregar sua biblioteca. Tente novamente.' });
  }
}
