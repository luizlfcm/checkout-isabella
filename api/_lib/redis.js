// A Pulso usa chaves próprias no Redis compartilhado com os outros checkouts.
const URL_ = () => process.env.KV_REST_API_URL;
const TOKEN = () => process.env.KV_REST_API_TOKEN;

function comandoPulso([operacao, chave, ...opcoes]) {
  if (operacao === 'PING') return ['PING'];
  if (!['GET', 'SET', 'DEL', 'INCR'].includes(operacao) || typeof chave !== 'string' || !chave) {
    throw new Error('Comando Redis não suportado pela Pulso');
  }

  const ambiente = process.env.VERCEL_ENV;
  const prefixo = ambiente === 'production' ? 'pulso:' : `pulso:${ambiente === 'preview' ? 'preview' : 'dev'}:`;
  if (operacao === 'DEL') {
    return ['DEL', ...[chave, ...opcoes].map(item => prefixo + item)];
  }
  return [operacao, prefixo + chave, ...opcoes];
}

export async function cmd(args) {
  const r = await fetch(URL_(), {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(comandoPulso(args)),
  });
  const d = await r.json();
  if (d.error) throw new Error(d.error);
  return d.result;
}
