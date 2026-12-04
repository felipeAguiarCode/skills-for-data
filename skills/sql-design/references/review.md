# Auditor lexical offline

O comando `check` lê arquivos locais, gera um relatório JSON e termina. Não abre conexão, não executa SQL, não faz chamadas de rede e não consulta uma IA. Claude continua responsável por ler os SQLs originais, entender o pedido, produzir a query e revisar seu significado.

```bash
node "$SKILL_DIR/scripts/sql-design.mjs" check \
  --sql ./queries/cancelar-pedidos.sql \
  --dialect postgresql \
  --catalog ./schema-catalog.json \
  --parameters ./queries/cancelar-pedidos.parameters.json \
  --out ./queries/cancelar-pedidos.review.json
```

`SKILL_DIR` deve apontar para a pasta da skill instalada. O catálogo e o manifesto são opcionais. `--out` grava o relatório; destinos existentes exigem `--overwrite`. Para revisar uma escrita deliberadamente sem `WHERE`, acrescente `--allow-all-rows` depois de estabelecer esse requisito com o usuário. Essa opção só troca o erro específico de ausência de filtro por um aviso explícito. Não autoriza execução, não estima linhas e não elimina outros erros.

## Como interpretar o resultado

| Campo | Significado |
|---|---|
| `status: blocked` | Pelo menos um erro lexical ou de contrato impede a entrega sem correção/revisão específica. |
| `status: review_required` | Não foram encontrados erros nas regras implementadas; a revisão humana e semântica continua obrigatória. |
| `notExecuted: true` | Nenhum SQL foi executado pelo auditor. |
| `sqlSha256` | Na CLI, hash dos bytes originais do arquivo, incluindo BOM. Na API TypeScript, hash UTF-8 do texto recebido. |
| `statements` | Inventário lexical de comandos, linhas e possibilidade de efeitos reconhecidos. |
| `hasWhere` | Para UPDATE/DELETE reconhecidos, indica filtro no escopo da própria operação. Não mede seletividade. |
| `mutates` | Indica uma forma reconhecida com possíveis efeitos. `false` não prova leitura pura: funções, triggers e rotinas exigem revisão própria. |
| `parameters` | Placeholders encontrados e suas repetições textuais, sem valores de execução. |
| `limitations` | Limites que se aplicam inclusive quando `errors` é zero. |

O programa nunca retorna um estado denominado `safe` ou `valid`. O processo termina com código 2 quando o relatório tem erros; código 0 significa que o relatório foi produzido sem erros detectados, e não aprovação para executar a query.

## Regras de escrita

UPDATE e DELETE precisam de `WHERE` no nível de parênteses da operação. O filtro de uma subconsulta não conta como filtro externo. Uma CTE que apaga ou atualiza dados é revisada mesmo quando o comando principal é SELECT. `SELECT ... FOR UPDATE`, `FOR NO KEY UPDATE` e o UPDATE de um upsert reconhecido não são confundidos com instruções UPDATE independentes.

O auditor reconhece algumas tautologias: `TRUE`, `NOT FALSE`, literais idênticos comparados com `=`, combinações simples de AND/OR e, em MySQL/SQLite, número não zero usado como condição. Não resolve álgebra, funções, casts, valores reais, equivalências lógicas gerais, nulidade nem a seleção por tenant. `WHERE 1=1 AND id=$1` não é considerado tautologia por esse teste; a eficácia de `id=$1` ainda depende da query e do binding real.

UPDATE com JOIN/FROM e DELETE com alias/USING recebem aviso para revisão de alvo, cardinalidade e prévia por chave. MERGE e REPLACE recebem revisão específica, sem simular branches, conflitos ou efeitos de exclusão. Blocos e batches com escritas sem separação reconhecida são bloqueados como análise incompleta; prefira instruções isoladas e delimitadas.

## Contrato de parâmetros

O manifesto é JSON, versão 1, com `dialect`, `style` e `parameters`. Os atributos de cada parâmetro são `sqlType`, `required`, `nullable`, `description`, `name`/`position` e `example` opcional. Campos desconhecidos são rejeitados. `required` e `nullable` precisam ser booleanos; exemplos precisam ser literais simples e coerentes com `nullable`.

| Dialeto | Convenção reconhecida |
|---|---|
| PostgreSQL | `$1`, `$2` etc., sem lacunas desde 1. Repetições de `$1` referem-se ao mesmo contrato. Operadores JSON `?`, `?|` e `?&` não são bindings. |
| MySQL | `?`, por ordem de ocorrência. `@variavel` é tratada separadamente como variável de sessão. |
| SQLite | `:nome`, `@nome`, `$nome`, `?` e `?NNN`. O perfil exige um único estilo por arquivo. Usar o mesmo nome com prefixos diferentes é ambíguo para o manifesto e deve ser padronizado. |
| SQL Server | `@nome`. `@@` identifica variável de sistema. Variáveis reconhecidas em DECLARE são excluídas dos bindings externos, com aviso sobre limites de escopo. |

Em `style: positional`, `position` é inteiro positivo e obrigatório; `name` é um rótulo opcional, sem influência na ordem de binding. Em `style: named`, `name` é obrigatório, sem o prefixo `:`, `@` ou `$`, e `position` não deve existir. Uma lista vazia é aceita quando não há bindings.

Não confunda `required` com um parâmetro opcional na sintaxe SQL: todo placeholder presente precisa de entrada no contrato e de binding adequado no driver. `example` documenta um exemplo e nunca é usado para executar, interpolar ou testar dados reais. Tipos e valores de negócio não são validados contra o servidor. Um parâmetro de valor não pode substituir um nome de tabela/coluna; SQL Server possui variáveis de tabela que exigem análise separada.

Prefira uma query parametrizada por arquivo. Em múltiplas instruções, o inventário e o manifesto descrevem o arquivo inteiro; o driver pode exigir bindings e posições por chamada. DECLARE, batches, nomes sensíveis à collation e extensões particulares de drivers precisam de revisão manual.

## Cruzamento com o catálogo

O auditor procura referências plausíveis de tabela em FROM, JOIN, UPDATE e INTO de comandos reconhecidos. Considera CTEs, alguns aliases, nomes qualificados e identificadores delimitados. Uma referência não encontrada gera aviso, pois o índice pode ser parcial. Nomes sem schema que encontram vários candidatos também geram aviso.

Isso não é um resolvedor completo de SQL. Não comprova colunas, aliases em todos os escopos, campos de views, listas implícitas de tabelas, SQL dinâmico, search_path, synonyms, permissões, collation, objetos temporários ou relações resultantes de migrations. Nomes e atributos extraídos devem ser conferidos nas linhas dos arquivos SQL originais.

`CATALOG_SOURCE_UNVERIFIED` informa que o relatório usou o índice recebido. Execute `verify-sources --catalog ...` para conferir separadamente os hashes das fontes. Isso ainda não comprova que um banco em execução corresponde aos arquivos. Catálogos com erros ou dialeto incompatível impedem a revisão normal.

## Códigos principais

| Código | Ação esperada |
|---|---|
| `WRITE_WITHOUT_WHERE` | Inserir o filtro requerido ou registrar intenção explícita de todas as linhas. |
| `ALL_ROWS_EXPLICIT` | Revisar conjunto integral, prévia, quantidade esperada e efeitos indiretos. |
| `EMPTY_WHERE`, `TAUTOLOGICAL_WHERE` | Completar ou corrigir o predicado. |
| `UNSEGMENTED_SQL`, `UNRECOGNIZED_STATEMENT` | Separar instruções e revisar construções não reconhecidas. |
| `JOINED_WRITE_REVIEW`, `COMPLEX_WRITE_REVIEW` | Conferir alvo, multiplicidade, conflitos, branches e prévia equivalente. |
| `OPAQUE_SQL`, `OPAQUE_EXECUTION`, `ROUTINE_BODY_REVIEW` | Ler o SQL/rotina real; não inferir ausência de efeitos de um corpo opaco. |
| `DDL_OR_PRIVILEGE_REVIEW` | Revisar estrutura, privilégio, conjunto afetado e comportamento transacional. |
| `EXPLAIN_ANALYZE_EXECUTES` | Conferir a opção ANALYZE antes de usar EXPLAIN como prévia. |
| `SELECT_INTO_EFFECT`, `FILE_EXPORT_EFFECT`, `SESSION_OR_EXTERNAL_EFFECT` | Revisar destino, sessão, arquivos e efeitos do comando no dialeto. |
| `COMMIT_PRESENT`, `AUTOCOMMIT_REVIEW` | Conferir limites da transação e estado da conexão. |
| `FUNCTION_EFFECT_REVIEW` | Verificar a função e suas alterações de estado. |
| `WILDCARD_PROJECTION`, `UNORDERED_PAGINATION` | Revisar exposição de colunas e ordenação com desempate. |
| `PARAMETER_STYLE`, `PARAMETER_POSITION`, `PARAMETER_GAP` | Corrigir placeholders para o dialeto e contrato adotados. |
| `MIXED_PARAMETER_STYLES`, `AMBIGUOUS_PARAMETER_PREFIX` | Padronizar estilo/prefixos ou separar arquivos. |
| `PARAMETERS_INVALID`, `PARAMETERS_DIALECT`, `PARAMETERS_STYLE` | Corrigir a estrutura e o perfil do manifesto. |
| `MISSING_PARAMETER`, `DUPLICATE_PARAMETER`, `UNUSED_PARAMETER` | Alinhar o inventário de placeholders com o manifesto. |
| `PARAMETERS_UNDOCUMENTED`, `MULTI_STATEMENT_PARAMETERS` | Documentar o contrato e separar bindings por chamada. |
| `PARAMETER_AS_IDENTIFIER`, `TABLE_VARIABLE_REVIEW` | Separar identificadores de valores e conferir variáveis de tabela/TVPs. |
| `LOCAL_VARIABLES_REVIEW`, `MYSQL_SESSION_VARIABLE` | Conferir variáveis de sessão/local e limites de batch. |
| `CATALOG_INVALID`, `CATALOG_DIALECT`, `CATALOG_HAS_ERRORS` | Recriar/corrigir o catálogo antes de usá-lo. |
| `TABLE_NOT_INDEXED`, `AMBIGUOUS_TABLE`, `REFERENCE_UNRESOLVED` | Localizar e qualificar o objeto nas fontes originais. |
| `SCHEMA_STATE_REVIEW`, `TEMPORARY_OBJECT_REVIEW`, `TABLE_FUNCTION_REVIEW` | Confirmar estado, escopo e origem da referência. |

Problemas do lexer, como literal/comentário não fechado e parênteses desequilibrados, preservam seus códigos originais no relatório. Comentários executáveis MySQL/MariaDB e diretivas DELIMITER são tratados como SQL opaco. Aspas e comentários dependentes de modo/servidor conservam avisos explícitos. Nenhuma dessas verificações substitui um parser específico de versão ou testes semânticos em ambiente adequado.
