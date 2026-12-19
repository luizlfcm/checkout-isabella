/* Pulso: mensuração publicitária por padrão; escolha de recusa preservada nos subdomínios oficiais. */
(()=>{'use strict';
const key='pulso_ads',domain=location.hostname.endsWith('.isabellabianchi.com.br')?'; Domain=.isabellabianchi.com.br':'';
let choice=(document.cookie.match(/(?:^|;\s*)pulso_ads=(sim|nao)(?:;|$)/)||[])[1]||null;
if(!choice)try{const v=localStorage.getItem(key);if(v==='sim'||v==='nao')choice=v}catch{}
const allowed=()=>choice!=='nao';
function refresh(){const button=document.getElementById('pulso-privacy-toggle');if(button){button.textContent=allowed()?'Desativar cookies de publicidade':'Ativar cookies de publicidade';button.setAttribute('aria-pressed',String(!allowed()));}}
function set(v){const before=choice;choice=v;document.cookie=key+'='+v+'; Max-Age=15552000; Path=/; SameSite=Lax; Secure'+domain;try{localStorage.setItem(key,v)}catch{}
if(v==='nao'){try{window.fbq?.('consent','revoke');for(const k of ['_fbp','_fbc']){document.cookie=k+'=; Max-Age=0; Path=/'+domain;document.cookie=k+'=; Max-Age=0; Path=/';}}catch{}}
else if(before==='nao'){try{window.fbq?.('consent','grant')}catch{}}
refresh();window.dispatchEvent(new CustomEvent('pulso:consent',{detail:{allowed:allowed()}}));}
function init(){if(document.getElementById('pulso-privacy-footer'))return;const root=document.createElement('div');root.id='pulso-privacy-footer';root.style.cssText='text-align:center;padding:10px 16px;margin:0 auto;max-width:720px;font:12px/1.5 system-ui;color:inherit;';root.append(document.createTextNode('Usamos cookies necessários e tecnologias de publicidade (Meta Pixel e API de Conversões) para medir anúncios. '));const button=document.createElement('button');button.id='pulso-privacy-toggle';button.type='button';button.style.cssText='background:transparent;border:0;padding:4px;color:inherit;font:inherit;text-decoration:underline;cursor:pointer';button.addEventListener('click',()=>set(allowed()?'nao':'sim'));root.append(button);const link=document.createElement('a');link.href='https://receitas.isabellabianchi.com.br/privacidade.html';link.textContent='Política de privacidade';link.style.cssText='margin-left:8px;color:inherit;text-decoration:underline';root.append(link);(document.querySelector('footer')||document.body).append(root);refresh();}
window.PulsoConsent={allowed,pixelAllowed:allowed,status:()=>choice,open:()=>{init();document.getElementById('pulso-privacy-toggle')?.focus()}};
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init,{once:true});else init();
})();