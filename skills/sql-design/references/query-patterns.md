# Transformar linguagem natural em consultas corretas

## Definir o resultado antes de escrever SQL

Reformule o pedido em uma frase: uma linha por qual entidade, em qual escopo, no período de qual evento e com quais métricas? “Receita por cliente” pode significar itens vendidos, pagamentos capturados ou caixa líquido de estornos; o DDL não decide essa regra.

Registre entradas, saída, granularidade, critérios de inclusão e ordenação. Use somente objetos confirmados em [Leitura do esquema](schema-reading.md). Preserve a intenção em linguagem natural em `explanation.md`.

| Decisão | Pergunta que a consulta precisa resolver |
| --- | --- |
| Tenant | Quais tabelas usam chaves compostas ou IDs que se repetem entre tenants? O join preserva esse isolamento? |
| Exclusão lógica | Qual campo e qual valor representam registro excluído? A regra se aplica a cada entidade envolvida? |
| Estados | Quais estados são elegíveis? Tentativa de pagamento, captura e liquidação têm significados distintos? |
| Dinheiro | O valor está em centavos inteiros ou DECIMAL/NUMERIC? Há várias moedas? Quando arredondar? |
| Tempo | Qual timestamp representa o evento? Qual timezone define o dia de negócio? |
| Ausência | Ausência de linha, NULL e zero têm o mesmo significado neste pedido? |
| Duplicação | Qual chave identifica uma unidade de resultado, e onde uma relação pode multiplicá-la? |

Não aplique filtros de tenant ou exclusão lógica em colunas inexistentes. Também não omita regras explicitamente fornecidas só porque não aparecem como constraint.

## Joins, agregação e contagens

Uma junção entre pedidos, itens e pagamentos pode multiplicar cada item por cada pagamento. Primeiro determine a granularidade de cada origem; agregue cada relação de muitos para uma linha por chave do resultado e só então una os agregados.

Para caixa líquido, por exemplo, agregue capturas elegíveis por pedido e moeda; agregue estornos elegíveis no mesmo nível; combine os totais. Inclua itens somente se forem necessários para o pedido. A data da captura e a data do estorno podem pertencer a períodos diferentes: siga a regra declarada, sem escolher silenciosamente uma delas.

- Use `EXISTS` quando a outra tabela servir apenas para testar existência.
- Use `COUNT(*)` para contar linhas da relação correta e `COUNT(coluna)` quando a intenção for contar valores não NULL.
- Se precisar contar entidades após um join, explicite a chave; uma chave composta exige preservar todas as suas partes.
- `SUM(DISTINCT amount)` não corrige fanout: valores iguais de entidades diferentes também seriam eliminados.
- `DISTINCT` não deve esconder um join sem predicado ou uma relação interpretada incorretamente.
- Em `LEFT JOIN`, um filtro no `WHERE` sobre a tabela opcional pode eliminar as linhas sem correspondência. Coloque-o em `ON` quando essa for a semântica desejada.

Para “sem correspondência”, prefira `NOT EXISTS` correlacionado com as chaves corretas. `NOT IN` pode produzir resultado desconhecido quando a subconsulta contém NULL; isso afeta o conjunto selecionado. [Semântica oficial de subconsultas e NULL](https://www.postgresql.org/docs/current/functions-subquery.html).

## Tempo, precisão e NULL

Para períodos, prefira limites parametrizados no formato `event_at >= início AND event_at < fim`. Esse intervalo semiaberto evita sobreposição entre períodos adjacentes e a suposição de que o último instante é `23:59:59`.

Documente tipo de cada limite, timezone e significado do fim exclusivo. Se o campo representa UTC e o usuário pede dias locais, converta os limites corretamente antes de comparar; um dia civil pode ter duração diferente de 24 horas. Não some um número fixo de horas sem resolver essa regra.

Quando houver várias moedas, agrupe por moeda ou use uma conversão explicitamente fornecida. Não crie cotação. Preserve inteiros de centavos ou tipos decimais; documente escala e arredondamento e evite introduzir ponto flutuante em dinheiro.

Use `IS NULL` ou `IS NOT NULL` para testar ausência. Use `COALESCE` somente quando a regra permitir substituir ausência por um valor. Um valor desconhecido não vira zero por conveniência.

## Ordenação, paginação e janelas

Toda paginação deve ter uma ordenação determinística, incluindo um desempate único. `LIMIT` sem ordem suficiente pode selecionar subconjuntos diferentes. [LIMIT e OFFSET](https://www.postgresql.org/docs/current/queries-limit.html).

Em páginas sequenciais grandes, considere keyset: compare a chave de ordenação e a chave única com o último cursor. Para ordem crescente, o padrão conceitual é `sort_key > cursor_key OR (sort_key = cursor_key AND id > cursor_id)`. Adapte sentido, chave composta, collation e política de NULL; não aplique o exemplo a colunas que não existem. Mudanças concorrentes podem alterar páginas: não prometa um snapshot estável sem um mecanismo que o sustente.

Para “último por cliente”, documente empate e use `ROW_NUMBER()` com ordenação total quando a versão suportar. Para acumulados e médias móveis, defina `PARTITION BY`, ordem e frame explicitamente; pares com o mesmo valor de ordenação podem mudar o resultado. Confirme suporte da versão antes de gerar funções de janela ou CTEs.

## Valores e partes dinâmicas

Use placeholders no estilo do dialeto e documente tipos em `parameters.json`; veja [Dialetos e parâmetros](dialects.md). Valores nunca devem ser interpolados como fragmentos SQL.

Parâmetros representam valores, não nomes de tabelas, colunas, operadores ou `ASC/DESC`. Para escolhas dinâmicas de identificador, crie um mapeamento fechado entre opções de interface e identificadores confirmados; valide a opção e aplique o delimitador do dialeto. Não aceite SQL livre como “nome de coluna”.

Uma lista não se transforma automaticamente em vários argumentos de `IN`. Escolha a estratégia do driver: um placeholder por item, array nativo com operador compatível ou mecanismo próprio do banco. Defina o comportamento da lista vazia: zero resultados ou ausência de filtro são regras diferentes. Nunca produza `IN ()` nem remova um filtro sem registrar a mudança de intenção.

Para pesquisa com `LIKE`, binding não elimina o significado de `%` e `_`. Defina se são curingas ou caracteres literais e escape segundo o dialeto quando necessário.

## Entrega e revisão

Entregue `query.sql`, `parameters.json`, `explanation.md`, `source-map.json` e `review.json` no diretório de saída definido no `SKILL.md`. Queries de leitura não exigem `preview.sql` nem `verify.sql`; escritas seguem [Escritas](write-queries.md).

Na explicação, detalhe granularidade, filtros, joins, política de NULL, período, unidades e hipóteses relevantes. Cite os arquivos do esquema usados. Um plano ou índice sugerido deve ser uma hipótese fundamentada, sem inventar cardinalidades ou prometer tempo de execução.

A revisão lexical identifica indícios e limites; não confirma nomes resolvidos, tipos compatíveis, permissões, regras de negócio, ausência de efeitos colaterais ou desempenho. Preserve `notExecuted: true`. Não rode a consulta para “ver se funciona”; até um SELECT pode chamar funções com efeitos ou adquirir locks.
