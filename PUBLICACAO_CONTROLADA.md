# Publicação controlada — padrão dos projetos Pulso

**Objetivo:** economizar deployments na Vercel (especialmente no plano Hobby) sem interromper o trabalho, os testes do GitHub ou o histórico de alterações.

## Configuração do `vercel.json`

```json
"git": {
  "deploymentEnabled": {
    "**": false,
    "main": true,
    "preview/**": true
  }
}
```

- **Branches de trabalho** (`feat/*`, `fix/*`, `audit/*`, `config/*`, etc.): mudanças e commits no GitHub **sem publicação automática na Vercel**.
- **`preview/*`**: exceção para realizar um único deploy de teste quando realmente necessário. **Nunca promover um Preview diretamente a Production** quando houver credenciais de teste ou outras variáveis distintas.
- **`main`**: recebe apenas pacotes fechados, revisados e com testes aprovados. O merge em `main` solicita **um deploy de produção**.
- **Documentação, copy, ajustes pequenos:** agrupar no pacote de trabalho; não abrir PR/merge isolado para cada detalhe.
- **Testes do GitHub:** rodar em PR sem consumir builds da Vercel.

## Procedimento de cada solicitação

1. Abrir uma branch de trabalho e aplicar **todas** as alterações relacionadas.
2. Verificar sintaxe, testes automatizados e revisar textos sem publicar.
3. Consolidar e validar um único Pull Request. Em mudanças sensíveis (checkout, Mercado Pago, PDFs, webhook, Meta CAPI, n8n), verificar que configurações de Preview não serão ativadas em Production.
4. Somente depois de aprovação do lote, fazer merge em `main`, acionando um deployment.
5. Verificar na Vercel estado `READY`, commit, domínio oficial, preço, configuração e jornada relevante.
6. Em urgência crítica, publicar hotfix pontual; caso contrário, aguardar o próximo lote.

**Limites:** o recurso controla deployments **automáticos do Git**. Não impede os deployments manuais feitos pelo dashboard, CLI ou API. Evitar usar Vercel para cada revisão intermediária. A plataforma pode recusar novos deployments enquanto uma cota já esgotada não for liberada.

**Nota de segurança:** o deploy da `main` deve utilizar variáveis de Production, nunca credenciais de testes de um Preview. Testes de checkout não substituem comprovação de pagamento real.
