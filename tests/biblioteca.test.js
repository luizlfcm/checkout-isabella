import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import handler from '../api/baixar-receitas.js';
const consulta = (req, res) => handler({...req, query: {...req.query, acao: 'biblioteca'}}, res);
import { tokenArquivo, urlBiblioteca, arquivosDaCompra } from '../api/_lib/receitas.js';

const ID = 'ORDTESTEBIBLIOTECA123456789';
const redisUrl = 'https://redis-library.mock.invalid';
const envKeys=['RECEITAS_DOWNLOAD_SECRET','CHECKOUT_URL','KV_REST_API_URL','KV_REST_API_TOKEN',
  'VERCEL_ENV','MP_MODO_TESTE','RECEITAS_ATIVAS','R2_ACCOUNT_ID','R2_BUCKET',
  'R2_ACCESS_KEY_ID','R2_SECRET_ACCESS_KEY'];
const res=()=>({
  code:0,body:null,headers:{},
  setHeader(k,v){this.headers[k]=v;return this;},
  status(n){this.code=n;return this;},
  json(b){this.body=b;return this;}
});

test('biblioteca privada lista somente arquivos comprados, numera e revoga quando o Redis remove acesso', async()=>{
  const original=globalThis.fetch;
  const saved=Object.fromEntries(envKeys.map(k=>[k,process.env[k]]));
  const dados=new Map();
  try{
    Object.assign(process.env,{
      RECEITAS_DOWNLOAD_SECRET:'abc123'.repeat(12),
      CHECKOUT_URL:'https://pagamento.mock.invalid',
      KV_REST_API_URL:redisUrl,KV_REST_API_TOKEN:'redis-library-token',
      VERCEL_ENV:'production',MP_MODO_TESTE:'0',RECEITAS_ATIVAS:'0',
      R2_ACCOUNT_ID:'a'.repeat(32),R2_BUCKET:'materiais-privados',
      R2_ACCESS_KEY_ID:'mock-id',R2_SECRET_ACCESS_KEY:'mock-secret',
    });
    globalThis.fetch=async(url,opts)=>{
      assert.equal(url,redisUrl);
      const [cmd,k]=JSON.parse(opts.body);
      assert.equal(cmd,'GET');
      return {ok:true,json:async()=>({result:dados.get(k)??null})};
    };
    const token=tokenArquivo(ID,'receitas150');
    const url=new URL(urlBiblioteca(ID));
    assert.equal(url.pathname,'/materiais.html');
    assert.equal(url.searchParams.get('t'),token);

    const invalid=res();
    await consulta({method:'GET',query:{t:'falso'}},invalid);
    assert.equal(invalid.code,403);
    const another=res();
    await consulta({method:'GET',query:{t:tokenArquivo(ID,'lista')}},another);
    assert.equal(another.code,403,'token para um PDF diferente não libera a pasta');
    const missing=res();
    await consulta({method:'GET',query:{t:token}},missing);
    assert.equal(missing.code,403);
    assert.equal(missing.headers['Cache-Control'],'private, no-store, max-age=0');

    dados.set('chk_receitas_access:'+ID,JSON.stringify({ativo:true,slugs:[
      'receitas150','substituicoes','lista','airfryer60','slug-de-outro-produto'
    ]}));
    const ok=res();
    await consulta({method:'GET',query:{t:token}},ok);
    assert.equal(ok.code,200);
    assert.equal(ok.body.total,4);
    assert.deepEqual(ok.body.arquivos.map(x=>x.numero),['01','02','03','04']);
    assert.deepEqual(ok.body.arquivos.map(x=>x.nome),[
      '150 Almoços Fitness','Guia de Substituições','Lista de Compras','60 Receitas para Air Fryer'
    ]);
    assert.ok(ok.body.arquivos.every(x=>x.url.startsWith('https://pagamento.mock.invalid/api/baixar-receitas?t=')));
    assert.ok(ok.body.arquivos.every(x=>x.url.includes('t=')));
    assert.equal(JSON.stringify(ok.body).includes('@'),false,'nenhum dado pessoal aparece no catálogo');
    assert.equal(ok.headers['Referrer-Policy'],'no-referrer');
    assert.equal(ok.headers['X-Robots-Tag'],'noindex, nofollow');

    const premium=arquivosDaCompra('receitas_premium',['airfryer_60','sobremesas_60','fibermaxxing_30']).map(x=>x.slug);
    dados.set('chk_receitas_access:'+ID,JSON.stringify({ativo:true,slugs:premium}));
    const all=res();
    await consulta({method:'GET',query:{t:token}},all);
    assert.equal(all.code,200);
    assert.equal(all.body.total,12);
    assert.deepEqual(all.body.arquivos.map(x=>x.numero),Array.from({length:12},(_,i)=>String(i+1).padStart(2,'0')));
    assert.equal(all.body.arquivos.filter(x=>x.grupo==='Bônus e conteúdos adicionais').length,4);

    // A conta de teste pode abrir os PDFs sem passar pelo bloqueio do Preview.
    process.env.VERCEL_ENV='preview';
    process.env.MP_MODO_TESTE='1';
    const preview=res();
    await consulta({method:'GET',query:{t:token}},preview);
    assert.equal(preview.code,200);
    assert.ok(preview.body.arquivos.every(x=>x.url.includes('.r2.cloudflarestorage.com/')));
    assert.ok(preview.body.arquivos.every(x=>x.url.includes('X-Amz-Expires=600')));
    assert.equal(preview.body.testePreview,true);

    dados.delete('chk_receitas_access:'+ID);
    const revoked=res();
    await consulta({method:'GET',query:{t:token}},revoked);
    assert.equal(revoked.code,403);
    dados.set('chk_receitas_access:'+ID,JSON.stringify({ativo:false,slugs:premium}));
    const refunded=res();
    await consulta({method:'GET',query:{t:token}},refunded);
    assert.equal(refunded.code,403);
  }finally{
    globalThis.fetch=original;
    for(const [k,v]of Object.entries(saved)){if(v==null)delete process.env[k];else process.env[k]=v;}
  }
});

test('página mobile da biblioteca mantém nomes apenas vindos da API e não contém secrets',()=>{
  const page=readFileSync(new URL('../materiais.html',import.meta.url),'utf8');
  assert.match(page,/Minha biblioteca digital/);
  assert.match(page,/Abrir PDF/);
  assert.match(page,/\/api\/baixar-receitas\?acao=biblioteca&t=/);
  assert.match(page,/aria-live="polite"/);
  assert.match(page,/no-referrer/);
  assert.doesNotMatch(page,/R2_SECRET_ACCESS_KEY|VERCEL_AUTOMATION_BYPASS_SECRET|QSTASH_TOKEN/);
});
