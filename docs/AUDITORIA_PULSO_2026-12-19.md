# Auditoria Pulso — release controlada (19/12/2026)

## Escopo e configuração
- Preservar os dois planos 150 Receitas, valores e extras; as rotas FIRME não foram alteradas.
- Não alterar os IDs Meta, credenciais, preços, domínio, Redis de produção, nem o gateway.
- Checkout oficial: projeto Vercel do domínio pagamento.isabellabianchi.com.br (confirmar alias atual antes da publicação).
- A PV oficial é receitas.isabellabianchi.com.br; identificar pelo alias e não pelo nome do projeto.
- Os projetos de mesmo nome em outra conta não devem receber o domínio oficial. Existe uma entrada não verificada do domínio de pagamento no projeto antigo, sem efeito sobre o alias ativo. Não verificar, transferir, apagar ou desativar projetos/aliases em uso sem aprovação específica e inventário de dependências. A consolidação administrativa deve acontecer em janela controlada, depois de confirmar ambientes, domínios, credenciais e histórico.

## Mudanças propostas
- Pix pendente envia tarefa QStash autenticada para status/recuperação/confirmação e retorna o QR sem aguardar Resend; na falha de agendamento usa a rotina anterior.
- Falha do e-mail de entrega publica tarefa autenticada de reenvio. Worker verifica pagamento e acesso adquirido; chave de idempotência do Resend e trava Redis evitam duplicação.
- Guardar a origem de aquisição por 30 dias e usar a última origem conhecida em pedidos de recuperação. Guardar canal de recuperação separado em atribRecuperacao no payload do dashboard. Sem substituir o fbc da sessão atual.
- Carregar SDK Mercado Pago somente ao escolher cartão.
- PV: alinhar envio por e-mail e WhatsApp opcional, credenciais da autora, CTA e acesso rápido mobile.

## Aprovação e rollback
1. Verificar PR e resultado dos testes locais/CI; não publicar branches de auditoria como produção.
2. Validar checkout no preview com pagamentos desativados, inclusive Pix/card, opt-in, extras, links e dimensões móveis.
3. Para teste financeiro real, usar ambiente homologado e autorização do responsável; confirmar recebimento, webhook, entrega, QStash e Meta Events Manager; não enviar Purchase fictício.
4. Antes de publicar, verificar alias, estado READY e flags exclusivas do ambiente de produção: RECEITAS_PRODUCAO_ATIVAS=1, RECUPERACAO_RECEITAS=1, RECUPERACAO_WHATSAPP_RECEITAS=1, MP_MODO_TESTE ausente/0; não ativar homologação.
5. Publicar primeiro o checkout, verificar config dos dois planos e a ausência de erros; depois PV. Validar o caminho desde a PV e manter deploy anterior disponível para rollback.
6. Em caso de regressão, reverter a versão por deployment/commit no projeto oficial; verificar as duas APIs de config e os domínios antes de retomar tráfego. QStash pode ter tarefas novas pendentes; se for necessário voltar a uma versão sem as novas rotas, registrar tarefas antes de reverter e reprocessar pelo canal anterior após autorização.
