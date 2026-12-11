import assert from 'node:assert/strict';
import test from 'node:test';
import { cmd } from '../api/_lib/redis.js';

test('a Pulso isola pedidos do checkout Luveris e do Preview no mesmo Redis', async (t) => {
  const fetchOriginal = globalThis.fetch;
  const ambienteOriginal = process.env.VERCEL_ENV;
  t.after(() => {
    globalThis.fetch = fetchOriginal;
    if (ambienteOriginal === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = ambienteOriginal;
  });

  const chave = 'chk_order:p1';
  const dados = new Map([[chave, 'luveris']]);
  globalThis.fetch = async (_url, { body }) => {
    const [operacao, chaveReal, valor] = JSON.parse(body);
    let result;
    if (operacao === 'SET') {
      dados.set(chaveReal, valor);
      result = 'OK';
    } else if (operacao === 'GET') {
      result = dados.get(chaveReal) ?? null;
    } else if (operacao === 'DEL') {
      result = Number(dados.delete(chaveReal));
    } else {
      assert.deepEqual(JSON.parse(body), ['PING']);
      result = 'PONG';
    }
    return { json: async () => ({ result }) };
  };

  process.env.VERCEL_ENV = 'production';
  assert.equal(await cmd(['GET', chave]), null);
  await cmd(['SET', chave, 'pulso']);
  process.env.VERCEL_ENV = 'preview';
  assert.equal(await cmd(['GET', chave]), null);
  await cmd(['SET', chave, 'preview']);
  assert.equal(await cmd(['PING']), 'PONG');
  await assert.rejects(cmd(['FLUSHDB']), /não suportado/);
  await cmd(['DEL', chave]);
  process.env.VERCEL_ENV = 'production';
  assert.equal(await cmd(['GET', chave]), 'pulso');
  assert.equal(dados.get(chave), 'luveris');
});
