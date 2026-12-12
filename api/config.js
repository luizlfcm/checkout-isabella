// Dados públicos que o navegador precisa (Public Key NÃO é segredo).
import { PRODUTOS, precoItem, precoTeste, metaPixelId } from './_lib/produtos.js';
import { ehReceitas, entregaPronta } from './_lib/receitas.js';
import { limiteParcelas } from './_lib/parcelamento.js';
import { validarCupomReceitas, precoRecuperado } from './_lib/desconto-recuperacao.js';

import { acessoHomologacao, consultarHomologacao, recuperarAvisosHomologacao, homologacaoAtiva, PRECO_HOMOLOGACAO } from './_lib/homologacao-real.js';

export default async function handler(req, res) {
  const id = String(req.query.p || '');
  const p = PRODUTOS[id];
  if (!p) return res.status(404).json({ error: 'Produto não encontrado' });
  const cupomAtivo = process.env.RECUPERACAO_RECEITAS === '1' &&
    validarCupomReceitas(String(req.query.cupom || ''), id, String(req.query.email || ''));
  res.setHeader('Cache-Control', 'no-store');
  if (req.query.diagnostico === 'recuperar-avisos') {
    if (req.method !== 'POST') return res.status(405).json({ ok: false });
    if (!acessoHomologacao(req, id)) return res.status(401).json({ ok: false });
    const resultado = await recuperarAvisosHomologacao();
    return res.status(resultado.ok ? 200 : 503).json(resultado);
  }
  if (req.query.diagnostico === 'homologacao') {
    if (!acessoHomologacao(req, id)) return res.status(401).json({ ok: false });
    return res.status(200).json(await consultarHomologacao());
  }
  const homologacao = homologacaoAtiva(req, id);
  const comum = {
    ...(homologacao ? { homologacao: true } : {}),
    teste: !!precoTeste(),
    publicKey: process.env.MP_PUBLIC_KEY || '',
    whatsapp: String(process.env.WHATSAPP || process.env.NEXT_PUBLIC_WHATSAPP || '').replace(/\D/g, ''),
    contato: process.env.CONTATO_EMAIL || 'contato@isabellabianchi.com.br',
    garantiaDias: Math.max(7, parseInt(process.env.GARANTIA_DIAS || '7', 10) || 7),
    maxParcelas: limiteParcelas(id),
    cupomAtivo, descontoRecuperacao: cupomAtivo ? 15 : 0,
    checkoutAtivo: !ehReceitas(id) || entregaPronta(id, [], homologacao),
  };
  const iid = String(req.query.i || '');
  if (iid) {
    // Link avulso (/firme/<item>): só o item, sem bumps (a compra vem de dentro do app).
    const a = (p.avulsos || []).find((x) => x.id === iid);
    if (!a) return res.status(404).json({ error: 'Item não encontrado' });
    return res.status(200).json({
      ...comum, exclusivas: false, pixelId: '',
      produto: { id, nome: a.titulo || a.nome, preco: precoItem(a.preco), precoSaida: 0, imagemSaida: '', appUrl: p.appUrl, imagem: a.imagem || p.imagem || '', depoimentos: [], inclui: [], bumps: [], avulso: { id: a.id } },
    });
  }
  // Order bump 2 escolhido pelo quiz: ?b2=airfryer | cozinha (sem informação, aparece o Cozinha Multiplica)
  const b2 = String(req.query.b2 || '').toLowerCase() === 'airfryer' ? 'airfryer' : 'cozinha';
  const bumps = homologacao ? [] : p.bumps
    .filter((b) => b.grupo !== 'b2' || b.quando === b2)
    .filter((b) => !ehReceitas(id) || process.env.RECEITAS_ATIVAS !== '1' || entregaPronta(id, [b.id]))
    .map((b) => ({ id: b.id, nome: b.nome, preco: precoItem(b.preco), de: b.de || 0, imagem: b.imagem, desc: b.desc, cta: b.cta }));
  res.status(200).json({
    ...comum,
    exclusivas: process.env.CHECKOUT_EXCLUSIVAS === '1',
    pixelId: homologacao ? '' : metaPixelId(id),
    clarityId: homologacao ? '' : process.env[`CLARITY_ID_${id.toUpperCase()}`] || p.clarityId || '',
    produto: { id, nome: p.titulo || p.nome, preco: homologacao ? PRECO_HOMOLOGACAO : cupomAtivo ? precoRecuperado(precoItem(p.preco)) : precoItem(p.preco), precoSaida: 0, imagemSaida: '', appUrl: p.appUrl, imagem: p.imagem || '', inclui: p.inclui || [], depoimentos: [], bumps },
  });
}
