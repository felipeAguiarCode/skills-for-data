# Remoção de clientes sem pedidos

**Alvo:** exclusão física de clientes de um tenant com exclusão lógica anterior
ao cutoff e nenhum pedido de qualquer status. `deleted_at IS NULL` não passa pela
comparação e clientes ativos permanecem. NOT EXISTS evita a semântica problemática
de NOT IN quando a subconsulta pode produzir NULL.

A prévia usa o mesmo predicado e mostra até 100 candidatos, com a contagem completa
na coluna de janela. Não é um limite de exclusão. Se vazia, são zero candidatos.
A conferência espera zero candidatos restantes naquele snapshot; conferir também
as chaves de RETURNING. Os dois parâmetros são compartilhados pelos três SQLs.

A FK composta de pedidos impede remover um cliente com pedido ainda dependente.
Concorrência pode mudar o conjunto entre prévia e escrita e pode gerar conflito;
triggers ou FKs em um esquema real alteram efeitos. Não há promessa de reversão
após commit. Este exemplo não cria transação nem conecta a banco.

**Verificação:** revisão lexical offline e adaptação SQLite em memória. Nenhuma
execução em PostgreSQL; RETURNING não é evidência de commit.
