# Dialetos, versões e parâmetros

## Escolha antes de gerar

Use `postgresql`, `mysql`, `sqlite` ou `sqlserver` conforme o esquema e o pedido. Registre versão quando disponível; documentação “current” não identifica a versão do projeto. Se uma funcionalidade depender de versão desconhecida, prefira um recurso compatível demonstrado ou peça a versão.

SQL semelhante não implica comportamento igual. Não misture `ILIKE`, `TOP`, `LIMIT`, `ON DUPLICATE KEY UPDATE`, `RETURNING` e funções de data entre dialetos.

## Contrato de parâmetros da skill

| Dialeto | Convenção adotada no arquivo SQL | Manifesto |
| --- | --- | --- |
| PostgreSQL | `$1`, `$2`, ... | `style: "positional"`; `position` começa em 1. |
| MySQL | `?` | `style: "positional"`; uma posição por ocorrência, na ordem textual. |
| SQLite | `:tenant_id`, `:start_at`, ... | `style: "named"`; nome sem o prefixo `:`. |
| SQL Server | `@tenant_id`, `@start_at`, ... | `style: "named"`; nome sem o prefixo `@`. |

As convenções acima são do pacote, não uma promessa de que qualquer driver aceita a mesma API. Registre driver somente quando conhecido. Alguns clientes fazem adaptação de placeholders; SQL bruto com placeholders não é automaticamente um script pronto para colar em qualquer console.

O `parameters.json` descreve entradas; não envia valores a um banco. Para cada parâmetro, forneça `sqlType`, `required`, `nullable`, descrição e exemplo fictício opcional. Use os campos previstos no contrato, sem inventar chaves para contornar validação.

Confirme precisão/escala de decimal, largura de inteiros, UUID, booleanos, binários e semântica de timestamps. Inteiros grandes e decimais podem precisar de representação textual ou tipo próprio do driver para evitar perda de precisão. Não assuma que JSON number ou Number de JavaScript conserva qualquer BIGINT.

Valores são ligados sem aspas em volta do marcador: `name = $1`, não `name = '$1'`. A aplicação deve usar binding real. Para listas, paginação e parâmetros repetidos, documente a convenção do driver e não interpolação textual.

## PostgreSQL

Identificadores delimitados usam aspas duplas. Preserve qualificação e caixa; confira `search_path`. Parâmetros de statements preparados usam posições `$1` etc.; tipos podem ser declarados ou inferidos do contexto. Um cast explícito pode resolver ambiguidade, desde que corresponda ao esquema. [PREPARE](https://www.postgresql.org/docs/current/sql-prepare.html).

`RETURNING` permite obter valores da escrita. `INSERT ... ON CONFLICT` exige que o conflito faça sentido para a unicidade real; confirme chave e ação desejada. Não escolha arbitrariamente uma coluna chamada `id` como identidade de negócio. [INSERT](https://www.postgresql.org/docs/current/sql-insert.html).

Arrays tipados podem permitir operadores como `= ANY(...)`, mas dependem do tipo e binding da aplicação. Uma lista vazia e NULL têm semânticas distintas; documente a política. Não produza SQL de escrita em CTE para uma tarefa solicitada como leitura.

## MySQL

Preserve a forma de identificador e configuração SQL conhecida; crases são o delimitador usual. Não presuma aspas duplas como identificadores sem confirmar o modo correspondente. A distinção de caixa de nomes pode depender da configuração e do ambiente. [Nomes de objetos](https://dev.mysql.com/doc/refman/8.4/en/identifiers.html).

Em statements preparados, `?` representa valores, não identificadores ou palavras-chave, e não deve ser colocado entre aspas. [PREPARE](https://dev.mysql.com/doc/refman/8.4/en/prepare.html).

`INSERT ... ON DUPLICATE KEY UPDATE` reage a conflitos de chave primária ou única; confira todas as constraints relevantes e a intenção da atualização. MySQL e MariaDB não devem ser tratados como o mesmo produto para inferir recursos ou versões. [INSERT com conflito](https://dev.mysql.com/doc/refman/8.4/en/insert-on-duplicate.html).

Não copie `RETURNING` do PostgreSQL para MySQL sem confirmar suporte ao statement e produto exatos. Muitas operações DDL têm commit implícito, inclusive operações de alteração de tabelas; não as coloque em uma demonstração genérica de rollback. [Commits implícitos](https://dev.mysql.com/doc/refman/8.4/en/implicit-commit.html).

## SQLite

O pacote usa `:name`. A API nativa também reconhece outras formas de placeholder; o cliente utilizado determina como os valores são enviados e tipados. [Binding de valores](https://www.sqlite.org/c3ref/bind_blob.html).

`RETURNING` está disponível desde 3.35.0. Confira limites próprios do SQLite: não trate sua saída como uma tabela de CTE no estilo PostgreSQL, nem como prova de commit ou de todos os efeitos de triggers. [RETURNING](https://www.sqlite.org/lang_returning.html).

`UPSERT` usa a sintaxe documentada para conflitos de unicidade; confirme versão e constraint. [UPSERT](https://www.sqlite.org/lang_upsert.html). Tipos declarados no DDL não dispensam análise de afinidade, uso de tabelas STRICT e formato real adotado para datas e valores; não suponha timezone ou armazenamento decimal exato pelo nome do tipo. [Tipos e afinidades](https://www.sqlite.org/datatype3.html).

## SQL Server

Preserve schema e identificadores; colchetes são uma forma de delimitação usual. `@name` representa um parâmetro T-SQL quando declarado e ligado pelo mecanismo correto. Para `sp_executesql`, a declaração de parâmetros inclui nome e tipo; os valores são enviados separadamente. [sp_executesql](https://learn.microsoft.com/en-us/sql/relational-databases/system-stored-procedures/sp-executesql-transact-sql?view=sql-server-ver17).

Não use `LIMIT`. Escolha a forma de paginação suportada pela versão e sempre defina ordem determinística. Não substitua automaticamente um UPSERT por MERGE: justifique a correspondência, unicidade e estratégia de concorrência da solução escolhida.

`OUTPUT` pode retornar valores de linhas afetadas, mas não prova que a transação foi confirmada. Trate erros e confira o estado final quando triggers puderem mudar valores. [OUTPUT](https://learn.microsoft.com/en-us/sql/t-sql/queries/output-clause-transact-sql?view=sql-server-ver17).

## Identificadores, listas e portabilidade

Nenhum padrão de binding desta skill autoriza receber SQL livre como tabela, coluna ou ordenação. Para partes estruturais dinâmicas, faça um mapeamento fechado a objetos existentes, aplique o delimitador correto e valide as opções antes de construir o texto.

Não envie `"1,2,3"` como um único parâmetro esperando que `IN` se expanda. Não crie `IN ()` para lista vazia. A escolha entre placeholders individuais, array, parâmetro tabular ou outra construção precisa ser compatível com o driver e a versão conhecidos.

Revise diferenças de concatenação, booleanos, comparação de texto, divisão numérica, datas, funções de janela, JSON, CTEs e comandos de atualização com join antes de portar uma query. Quando não há versão ou documentação suficiente, registre a dependência em vez de prometer SQL universal.

O catálogo e o auditor são offline e parciais; escolher um dialeto não instala um parser oficial, não confirma suporte da engine e não executa statements.
