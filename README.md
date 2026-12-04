# checkout-isabella

## Novo checkout das 150 Receitas Fitness — proposta em revisão

O programa FIRME permanece disponível nas rotas anteriores. A nova oferta tem dois
checkouts independentes no mesmo projeto Vercel:

- `/receitas/essencial` — **R$ 19,99**: 150 receitas, substituições e lista de compras.
- `/receitas/premium` — **R$ 29,90**: tudo do Essencial + planner semanal,
  30 Dias de Marmitas Práticas, planner e listas de compras das marmitas,
  e 15 Lanches Saudáveis.

Ambos têm pagamento único e garantia de 7 dias. Layout: `receitas.html`,
`receitas.css`, `receitas.js` e `img/receitas/`. Semelhante à PV, com imagem
gastronômica própria no topo e o nome correto do recebedor do Pix destacado.

### Order bumps

O catálogo (em `api/_lib/produtos.js`) contempla:

1. **60 Receitas para Air Fryer**, R$ 7,90.
2. **60 Sobremesas Fitness**, R$ 8,90.
3. **Fibermaxxing — Seu Plano de 30 Dias**, R$ 14,90, com ebook e planner/checklists separados.

Primeira rodada: **somente itens individuais**, com suas capas reais. Não há
combo, desconto automático, nem vínculo entre as três seleções. O comprador
pode levar 1, 2 ou 3 extras; o servidor cobra a soma exata. Nenhum bump vem
marcado. IDs antigos do combo são ignorados na cobrança.

### Entrega protegida (R2 + Resend + Evolution API + QStash)

Após a confirmação do Mercado Pago, o backend registra os guias comprados,
envia **links pessoais de acesso vitalício por e-mail** (Resend) e **agenda a
entrega dos PDFs no WhatsApp numa fila durável QStash**. A confirmação do Mercado
Pago não aguarda a Evolution transmitir até 12 PDFs. O worker autenticado
`/api/processar-entrega` envia os documentos separadamente, com nome e ordem,
e retorna falha para que o QStash tente novamente sem repetir anexos já aceitos.
Entre documentos consecutivos há uma pausa fixa de 7 segundos para reduzir
rajadas de anexos. Não há simulação de atividade humana nem garantia contra
bloqueios; a entrega permanece transacional e depende do consentimento do cliente.
Cada documento é enviado pela Evolution diretamente do bucket **privado** R2,
mediante URL S3 assinada com duração de 10 minutos, gerada e verificada no
instante de cada anexo (sem passar pela proteção da Vercel). Se a Evolution recusar um anexo, o
comprador recebe um link de contingência no WhatsApp e a próxima verificação do
pedido tenta apenas os anexos pendentes, preservando os já aceitos.
Em caso de reembolso, o acesso é revogado. Acesso não depende do app FIRME.

Configure as credenciais indicadas em `.env.example` nas configurações do Vercel.
**Novidade obrigatória para novas vendas:** crie uma fila QStash na conta Upstash e
cadastre `QSTASH_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY` e
`QSTASH_NEXT_SIGNING_KEY` em **Production**. Elas são **diferentes**
dos tokens Redis já instalados. Após salvar, faça um **redeploy**.
A fila é usada **somente para 150 Almoços Fitness**; o FIRME, a recuperação,
o fluxo do Mercado Pago, os preços e os order bumps não mudaram. Caso uma
chamada da Evolution falhe, o QStash tenta novamente; a confirmação do
pagamento permanece registrada e o e-mail já oferece os links pessoais.
Confira entregas pendentes/falhas no painel QStash e nos logs da Vercel.
Não ativar o checkout de receitas enquanto faltar essa configuração.
Os **12 nomes exatos dos PDFs já enviados** ao bucket `materiais-isabella-privado`
estão no catálogo `api/_lib/receitas.js` e **não exigem cadastrar 12 variáveis**.
As variáveis opcionais `R2_KEY_*` substituem o nome de cada arquivo se ele mudar.
O Fibermaxxing sempre entrega ambos os PDFs; o Premium inclui o planner e as
listas das marmitas. Antes de ativar, testar se **todos** os objetos existem e
podem ser entregues, pois a verificação de configuração não consulta o bucket.
O botão de pagamento **fica desabilitado** e `/api/pagar` devolve `503` enquanto
`RECEITAS_ATIVAS=1` e as credenciais/objetos obrigatórios do plano não estiverem
configurados. **Não ativar sem transações de teste e recebimento real dos PDFs**.

Endpoints adicionais:

- `/api/baixar-receitas?t=...` verifica o direito de acesso e redireciona para URL R2 temporária;
- `/api/config?p=receitas_essencial|receitas_premium` fornece apenas dados públicos;
- `/api/pagar`, `/api/status` e `/api/mp-webhook` reutilizam o gateway existente.

O frontend não recebe Access Token, chave Evolution, credenciais R2 nem segredos
do webhook. O CPF só é solicitado para pagamento com cartão. O número de
WhatsApp é usado na entrega dos materiais e precisa de teste com a instância
real (a Evolution API pode operar tanto com conexão WhatsApp Web quanto com
Cloud API, conforme a instalação existente).

Verificações locais: `npm test` e `npm run check` (sem chamar Mercado Pago real).

### Testar entrega sem cobrar

Para validar as integrações reais antes de abrir a oferta, há uma página administrativa
em `/testar-entrega.html`, protegida por chave e **desabilitada por padrão**.
Configure **somente no Preview de homologação** as variáveis abaixo no Vercel:

- `TESTE_ENTREGA_ATIVO=1` (temporariamente; vendas continuam com `RECEITAS_ATIVAS=0`);
- `TESTE_ENTREGA_SECRET`: segredo aleatório forte de pelo menos 32 caracteres, **diferente** de todas as demais chaves;
- `TESTE_ENTREGA_EMAIL`: e-mail pessoal autorizado a receber o teste;
- `TESTE_ENTREGA_WHATSAPP`: telefone com DDD, preferencialmente em formato `55DDDNÚMERO`.

Depois do redeploy, abra a página e clique primeiro em **Verificar conexões**.
A verificação lê somente um byte de cada um dos 12 PDFs no R2, confere Redis
e a instância conectada na Evolution e valida a existência da configuração Resend.
**Não envia nenhuma mensagem** e não chama o Mercado Pago. Se tudo estiver verde,
o formulário permite escolher **Essencial (3 PDFs)** ou **Premium (8 PDFs)**
e marcar, separadamente, os extras **Air Fryer (+1)**, **Sobremesas (+1)** e
**Fibermaxxing (+2)**. A seleção é validada novamente no servidor contra o
catálogo oficial: o teste de **Premium com todos os extras envia 12 PDFs**,
enquanto o Essencial sem extras continua enviando 3. O botão seguinte exige
confirmação explícita antes do envio para os dois destinatários do Vercel.
O formulário não envia preços, não permite destinatários arbitrários e não
interage com o Mercado Pago.
Ambos contêm a indicação explícita *TESTE — sem compra/cobrança*. Um direito de
acesso de teste expira em 48 horas. A trava de um envio por hora foi removida
apenas do Preview para permitir retestes após correções; a senha, os destinos
privados e a confirmação antes do envio continuam obrigatórios. Alterar o plano
ou extras exige nova verificação.

A API confirmar aceitação não garante que o WhatsApp entregou ou que o e-mail
caiu na caixa principal: **abra todos os PDFs enviados no aparelho** e os links individuais do e-mail.
Depois do teste, defina `TESTE_ENTREGA_ATIVO=0` e faça novo deploy.
**A página de teste ainda envia diretamente pela Evolution** para comprovar
os anexos, sem simular uma compra. O próximo passo é validar a **fila QStash
em uma transação real autorizada de Pix e cartão**: conferir que o webhook
responde rapidamente, o e-mail chega e o worker entrega a seleção exata,
incluindo 12 PDFs no Premium com os três extras. **Não habilitar**
`RECEITAS_ATIVAS=1` antes dessa homologação real.

---

Checkout próprio do Programa FIRME (Pix e cartão, Mercado Pago Orders), derivado do checkout-luveris.
HTML estático + funções da Vercel em `api/` (sem dependências). O acesso é liberado gravando em `public.acessos` do Supabase do app.

Rotas: `/firme` (produto + bumps; `?b2=airfryer|cozinha` escolhe o bump 2 do quiz) e `/firme/<item>` (compra avulsa de dentro do app: treino, airfryer_express, cozinha_multiplica, cardapios, dose_doce).

Fluxo: `/api/pagar` cria o pedido no MP e guarda o registro no Redis → webhook/polling chamam `processarPedido` (idempotente) → `definirAcessos` (Supabase) → e-mail de entrega (Resend, com login por código e links /baixar dos PDFs) → CAPI Purchase.
Reembolso: remove o acesso (`ativo=false`) e envia e-mail.

Itens sem preço (Treino e Cardápios) ficam ocultos até definir `PRECO_TREINO` / `PRECO_CARDAPIOS`. Variáveis: ver `.env.example`.

Pendente: `/api/lead` + `qsid` (quiz), upsell pós-compra (Cardápios), capa do Treino, pixel/CAPI e Clarity do FIRME.

## Dashboard
O checkout avisa o dashboard (`/api/webhooks/checkout`) de cada pedido (`ORDER_STATUS`), venda (`PURCHASE_APPROVED`) e reembolso (`PURCHASE_REFUNDED`), com UTM/fbclid em `atrib`. É o mesmo formato dos outros produtos. Cadastre o funil e as ofertas com `docs/dashboard-firme.sql` e configure `DASHBOARD_URL` e `DASHBOARD_WEBHOOK_SECRET`. Em modo de teste (preço de teste ou Pix de teste) nada é enviado.
