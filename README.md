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

### Entrega protegida (R2 + Resend + Evolution API)

Após a confirmação do Mercado Pago, o backend registra os guias comprados,
envia **links pessoais de acesso vitalício por e-mail** (Resend) e envia os **PDFs
como documentos no WhatsApp** (Evolution API, um por vez, com nome e ordem).
Cada documento vem do bucket **privado** no R2, por um link de download autenticado
que emite URL S3 temporária de 10 minutos. Se a Evolution recusar um anexo, o
comprador recebe um link de contingência no WhatsApp e a próxima verificação do
pedido tenta apenas os anexos pendentes, preservando os já aceitos.
Em caso de reembolso, o acesso é revogado. Acesso não depende do app FIRME.

Configure as credenciais indicadas em `.env.example` nas configurações do Vercel.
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
