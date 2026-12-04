# Cancelamento de pedidos pendentes

**Alvo:** todos os pedidos do tenant, em `pending`, anteriores ao cutoff e sem
pagamento `captured`. Um pagamento failed/pending não impede cancelamento. Um
pagamento capturado com reembolso continua impedindo, conforme o pedido explícito.

`preview.sql` reproduz o predicado, mostra chaves e a contagem completa em uma janela.
O LIMIT 100 limita apenas a amostra. Se não houver candidatos, não há linha de
prévia e a contagem é zero. `verify.sql` conta candidatos restantes, esperados zero
no mesmo estado de dados; RETURNING fornece o conjunto efetivamente alterado.

Os dois parâmetros são comuns aos três arquivos. A consulta de prévia não congela
candidatos. Um pagamento pode ser capturado concorrentemente: a regra de negócio
exige coordenação com o fluxo de captura, por exemplo acordo de locks/isolamento
entre ambos. Essa coordenação não pode ser presumida pelo esquema. A query sozinha
não garante que outro fluxo respeite o cancelamento. RETURNING não prova commit.

**Verificação:** o relatório é lexical offline. Nenhum PostgreSQL foi executado.
A validação de resultado usa uma adaptação SQLite em memória, sem simular os
locks, triggers ou isolamento de um servidor PostgreSQL.
