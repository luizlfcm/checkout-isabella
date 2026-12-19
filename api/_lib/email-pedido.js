import { cmd } from './redis.js';
import { enviarEntrega } from './email.js';
import { possuiArquivo, ehReceitas } from './receitas.js';

export async function entregarEmailPedido(id, reg) {
  const chave = 'chk_mail:' + id;
  if (await cmd(['GET', chave])) return { ok: true, motivo: 'entrega já concluída' };
  if (!ehReceitas(reg.produto) || reg.testeEntrega === true || !(await possuiArquivo(id, 'receitas150'))) {
    return { ok: true, motivo: 'fora da entrega ou acesso revogado' };
  }
  const lock = 'chk_mail_lock:' + id;
  if (await cmd(['SET', lock, '1', 'NX', 'EX', '60']) !== 'OK') return { ok: false, motivo: 'entrega em andamento' };
  try {
    if (await cmd(['GET', chave])) return { ok: true, motivo: 'entrega já concluída' };
    if (!(await possuiArquivo(id, 'receitas150'))) return { ok: true, motivo: 'acesso revogado' };
    const r = await enviarEntrega(reg, id);
    if (!r.enviado) return { ok: false, motivo: r.motivo || 'Resend não confirmou' };
    await cmd(['SET', chave, '1', 'EX', '7776000']);
    return { ok: true, motivo: 'Resend aceitou a entrega' };
  } catch (e) { return { ok: false, motivo: 'falha temporária de entrega' }; }
  finally { await cmd(['DEL', lock]).catch(() => {}); }
}
