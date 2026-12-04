# PULSO · 150 Almoços Fitness
## Auditoria de pré-lançamento — 04/12/2026

**Situação:** criativos podem ser preparados; **tráfego pago ainda não liberado** enquanto Production não receber a atualização e os testes pendentes não forem confirmados.

### Confirmado
- [x] Teste controlado de **Pix real**: comprador confirmou pagamento e recebimento dos PDFs corretos **por e-mail e WhatsApp**. **Não refazer desnecessariamente**.
- [x] Página de vendas publicada, Pixel ID 1013004001856245 no código, botões de Essencial e Premium apontam para as rotas oficiais.
- [x] Capas e assets das duas ofertas e três extras retornam HTTP 200 na Vercel.
- [x] Preços públicos corretos: Essencial R$19,99, Premium R$29,90; extras R$7,90, R$8,90 e R$14,90; no máximo 3x com total/juro consultado ao Mercado Pago.
- [x] Catálogo de entrega: Essencial 3 PDFs, Premium 8 PDFs, Premium + todos os extras 12 PDFs.
- [x] Mensagens de recuperação implementadas: Resend 30min (ajuda), 6h (benefícios), 24h (desconto pessoal 15%, prazo 48h).
- [x] Único WhatsApp de recuperação, com opt-in **desmarcado por padrão**, horário alterado para **60min**, limite um aviso por telefone em 30 dias, bloqueio para pagamento aprovado.
- [x] Texto aprovado: **“Autorizo a equipe Pulso a enviar um único lembrete pelo WhatsApp caso meu pagamento não seja concluído.”** Informação complementar: “Sem spam ou mensagens promocionais.”
- [x] Preço de desconto calculado no servidor sobre o guia principal, sem desconto nos extras; vínculo a e-mail/produto e prazo real.
- [x] Conteúdo de compra, garantia de 7 dias, suporte, formas de pagamento e instruções de entrega apresentados.
- [x] Testes automatizados de cupom, regras de compra, QStash, recuperação e segurança de links; testes de simulação Resend/QStash e consentimento acrescidos no PR de revisão.
- [x] Páginas informativas de privacidade e termos criadas em **código**, com links na PV e checkout.
- [x] Preferências de cookies publicitários (aceitar/rejeitar) adicionadas em **código**, sem bloqueio de pagamento. Meta Pixel/CAPI das receitas condicionados a essa escolha.
- [x] Auditoria da autorização registra texto e horário na compra para o único WhatsApp.

### Pendências reais — condições para liberar tráfego
- [ ] **Publicação Vercel Production:** a conta retornou **HTTP 402: limite diário de 100 deploys**. GitHub `main` está atualizado, porém domínios oficiais ainda servem versões anteriores. **Não promover Preview como Production** por risco de credenciais de teste.
- [ ] Publicar versão final do checkout e da página de vendas na Production; confirmar live HTML/JS, consentimento, prazo WhatsApp 60min, termos/privacidade, política de cookies, preços e links.
- [ ] Verificar no novo deploy de Production o efetivo valor `MP_MODO_TESTE=0` e `TESTE_ENTREGA_ATIVO=0`; as variáveis foram alteradas, mas precisam entrar na revisão publicada.
- [ ] **Resend real:** gerar um pedido Pix pendente **novo** e verificar agendamento e disparo real dos e-mails de 30min/6h/24h em caixa autorizada; verificar descadastro/cancelamento ao pagar. Sem compra ou dado de teste, não afirmar envio real.
- [ ] **WhatsApp real:** em número autorizado, testar único lembrete aos 60min tanto em Pix pendente quanto cartão recusado. Confirmar bloqueio para compra paga e revisar compatibilidade da Evolution API com política aplicável do WhatsApp.
- [ ] **Cupom real:** confirmar link pessoal e valor reduzido na tela e na cobrança Mercado Pago (Premium R$25,42 / Essencial R$16,99, sem extras), depois pagamento ou expiração.
- [ ] **Cartão real:** testar 1x e 3x (com juros reais cotados pelo Mercado Pago), autorização, webhook e entrega; **não efetuar cobrança sem comprador presente/autorização**.
- [ ] **Meta Events Manager:** verificar PageView, ViewContent, InitiateCheckout, AddPaymentInfo, Purchase, CAPI e deduplicação Browser/Server com `event_id`, sem simular venda real.
- [ ] **Mobile real:** inspeção visual em Android e iPhone (primeira dobra, seleção de extras, resumo, SDK do cartão, QR Pix, preços, banner de cookies e botões).
- [ ] **Reembolso:** teste controlado quando acordado, conferindo revogação e e-mail. Não iniciar reembolso não autorizado.

### Não alterar sem nova decisão
- Preços e order bumps, Pixel ID, rota checkout, entrega dos PDFs, automação do FIRME, garantia de sete dias, formatação aprovada, mensagem única opt-in.
- Não oferecer a promoção de 15% antes do terceiro e-mail.
- Não criar mais de uma caixinha obrigatória para o WhatsApp; a preferência de cookies não é condição para pagar.

### Regra de lançamento
**GO**: Production atualizado + recuperação comprovada em provedor real + compra de cartão validada + eventos Meta verificados + passagem mobile verificada. O Pix já foi comprovado em compra real.
**NO-GO**: limites da Vercel impedindo publicação, divergência de preço, entrega falha, duplicidade de avisos ou falha relevante de rastreamento.

Este checklist registra a execução disponível em 04/12/2026; estados em produção devem ser rechecados quando houver novo deploy.
