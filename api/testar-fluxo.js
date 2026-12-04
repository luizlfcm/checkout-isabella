// Homologação integrada de uma compra de TESTE no MP sandbox, SEM ativar /api/pagar.
// Protegido: Preview, credenciais de teste, senha de entrega, um teste por hora,
// destinatários fixos, sem Meta, dashboard ou recuperação.
import { randomInt, randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import { mpFetch } from './_lib/mp.js';
import { cmd } from './_lib/redis.js';
import { salvarRegistro, processarPedido } from './_lib/pedido.js';
import { calcular } from './_lib/produtos.js';

const ORDER_RE = /^[A-Za-z0-9_-]{8,100}$/;
const key = id => 'chk_homologacao_integrada:' + id;
const liberado = () =>
  process.env.VERCEL_ENV === 'preview' &&
  process.env.MP_MODO_TESTE === '1' &&
  process.env.RECEITAS_ATIVAS !== '1' &&
  process.env.TESTE_ENTREGA_ATIVO === '1';

function autorizado(req) {
  const chave = String(process.env.TESTE_ENTREGA_SECRET || '');
  const recebida = String(req.headers?.['x-test-secret'] || '');
  return chave.length >= 32 && chave.length <= 256 &&
    recebida.length === chave.length &&
    timingSafeEqual(Buffer.from(recebida), Buffer.from(chave));
}

function prova(id) {
  return createHmac('sha256', String(process.env.TESTE_ENTREGA_SECRET))
    .update('sandbox-isabella:' + id).digest('hex');
}

function destinatarios() {
  const email = String(process.env.TESTE_ENTREGA_EMAIL || '').trim().toLowerCase();
  let whatsapp = String(process.env.TESTE_ENTREGA_WHATSAPP || '').replace(/\D/g, '').replace(/^0+/, '');
  if (/^\d{10,11}$/.test(whatsapp)) whatsapp = '55' + whatsapp;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || !/^55\d{10,11}$/.test(whatsapp)) return null;
  return { email, whatsapp };
}

function configurado() {
  return destinatarios() &&
    ['MP_ACCESS_TOKEN','MP_PUBLIC_KEY','MP_WEBHOOK_SECRET','QSTASH_TOKEN',
      'QSTASH_CURRENT_SIGNING_KEY','QSTASH_NEXT_SIGNING_KEY',
      'RESEND_API_KEY','EVOLUTION_API_URL','EVOLUTION_API_KEY','EVOLUTION_INSTANCE',
      'KV_REST_API_URL','KV_REST_API_TOKEN','CHECKOUT_URL','RECEITAS_DOWNLOAD_SECRET',
      'VERCEL_AUTOMATION_BYPASS_SECRET'].every(k => !!String(process.env[k] || '').trim());
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  if (req.method !== 'POST') return res.status(405).json({ error:'Método não permitido.' });
  if (!liberado()) return res.status(404).json({ error:'Homologação integrada indisponível.' });
  if (!autorizado(req)) return res.status(401).json({ error:'Senha de homologação inválida.' });

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  if (body.acao === 'iniciar') {
    if (body.confirmacao !== 'AUTORIZO_SANDBOX_E_ENVIO_TESTE') {
      return res.status(400).json({ error:'Confirmação de homologação ausente.' });
    }
    if (!configurado()) return res.status(412).json({ error:'Configuração de testes incompleta no Preview.' });
    const trava = await cmd(['SET','chk_homologacao_integrada:limite','1','NX','EX','3600']);
    if (trava !== 'OK') return res.status(409).json({ error:'Um teste integrado já foi iniciado recentemente. Não repita a operação.' });

    try {
      const idem = randomUUID();
      const pedido = {
        type: 'online', processing_mode:'automatic', total_amount:'10.00',
        description: 'HOMOLOGACAO SANDBOX Pulso - sem venda real',
        external_reference: 'homologacao_integrada_pulso_' + idem,
        payer: {
          email: 'testuser' + randomInt(100000000, 999999999) + '@testuser.com',
          first_name: 'APRO',
        },
        transactions: { payments:[{
          amount:'10.00', payment_method:{ id:'pix', type:'bank_transfer' }, expiration_time:'PT2H',
        }] },
      };
      // ÚNICA chamada de criação: usa token TESTE do Preview, nunca /api/pagar.
      const mp = await mpFetch('/v1/orders',{ method:'POST',body:pedido,idem });
      const id = String(mp.data?.id || '');
      if (!mp.ok || !ORDER_RE.test(id)) {
        await cmd(['DEL','chk_homologacao_integrada:limite']).catch(() => {});
        return res.status(502).json({ error:'Mercado Pago não confirmou a criação do pedido sandbox (HTTP ' + mp.status + ').' });
      }
      const destino = destinatarios();
      const produto = 'receitas_premium';
      const bumps = ['airfryer_60','sobremesas_60','fibermaxxing_30'];
      const calc = calcular(produto,bumps);
      const reg = {
        produto, bumps, flags:calc.flags, itens:calc.itens,
        nome:'Luiz', email:destino.email, whatsapp:destino.whatsapp,
        valor:'10.00', metodo:'pix', parcelas:1, testeHomologacao:true,
        criadoEm:new Date().toISOString(), atrib:{},
      };
      await salvarRegistro(id,reg);
      await cmd(['SET',key(id),'1','EX','86400']);
      console.log('homologacao sandbox: pedido registrado', { id, status: String(mp.data?.status || 'desconhecido') });
      return res.status(200).json({
        ok:true, id, prova:prova(id), status:String(mp.data?.status || 'desconhecido'),
        pdfs:12, aviso:'Sandbox somente. Nenhuma cobrança real. Entregas apenas aos destinatários de teste.',
      });
    } catch (e) {
      console.error('homologacao sandbox: falha ao iniciar', { erro: String(e?.message || e).slice(0,120) });
      return res.status(503).json({ error:'Não foi possível iniciar a homologação. Consulte os logs antes de repetir.' });
    }
  }

  if (body.acao === 'consultar') {
    const id = String(body.id || '');
    const token = String(body.prova || '');
    if (!ORDER_RE.test(id) || !/^[0-9a-f]{64}$/.test(token) ||
      !timingSafeEqual(Buffer.from(token,'hex'),Buffer.from(prova(id),'hex'))) {
      return res.status(403).json({ error:'Consulta não autorizada.' });
    }
    if ((await cmd(['GET',key(id)])) !== '1') return res.status(404).json({ error:'Pedido fora da homologação.' });
    const raw = await cmd(['GET','chk_order:' + id]);
    if (!raw || JSON.parse(raw).testeHomologacao !== true) return res.status(403).json({ error:'Pedido não é de homologação.' });

    try {
      // Reconsulta a verdade no MP antes de liberar arquivos. Também permite
      // concluir se a notificação chegar antes da gravação do registro no Redis.
      const status = await processarPedido(id);
      const mail = !!(await cmd(['GET','chk_mail:' + id]));
      const fila = !!(await cmd(['GET','chk_wa_fila:' + id]));
      const whats = !!(await cmd(['GET','chk_wa:' + id]));
      return res.status(200).json({
        ok:true, id, pagamento:status.status,
        emailSolicitado:mail, filaQStash: fila, whatsappAceito:whats,
        pdfs:12, concluido:status.status === 'aprovado' && mail && whats,
      });
    } catch (e) {
      console.error('homologacao sandbox: falha na consulta', { id, erro:String(e?.message || e).slice(0,120) });
      return res.status(503).json({ error:'A verificação do pedido falhou. Não repita a criação; tente somente consultar.' });
    }
  }
  return res.status(400).json({ error:'Ação inválida.' });
}
