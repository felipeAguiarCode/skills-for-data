# Projetar INSERT, UPDATE, DELETE e outras escritas

## Conteúdo

- [Limite da tarefa](#limite-da-tarefa)
- [Definir exatamente o alvo](#definir-exatamente-o-alvo)
- [Preview e verificação](#preview-e-verificação)
- [Concorrência e determinismo](#concorrência-e-determinismo)
- [Transações](#transações-modelos-para-revisão-humana)
- [Casos que exigem leitura cuidadosa](#casos-que-exigem-leitura-cuidadosa)
- [Critério de entrega](#critério-de-entrega)

## Limite da tarefa

Gerar SQL é diferente de executá-lo. Esta skill produz arquivos revisáveis e não se conecta a bancos. Isso vale para a escrita, preview, verificação, SELECT, procedures e EXPLAIN. Uma solicitação explícita de execução deve ser tratada fora dos utilitários desta skill, usando o contexto e as permissões já existentes.

O foco é escrever queries sobre um esquema existente. Quando o usuário pedir DDL, manutenção, MERGE ou procedures, explique particularidades e entregue um rascunho com revisão manual adequada; não altere o esquema para contornar uma coluna ausente.

## Definir exatamente o alvo

Antes de uma escrita, estabeleça: tabela qualificada, chave estável, tenant, filtros, estados anteriores, valores novos e critério de sucesso. Registre se o pedido inclui todas as linhas; a presença de `WHERE`, sozinha, não prova que o escopo é restrito.

| Operação | Informação adicional necessária |
| --- | --- |
| INSERT | Colunas explícitas, defaults, geradas/identity, obrigatoriedade, unicidade, FKs e política de conflitos. |
| UPDATE | Colunas permitidas, estado anterior, chave dos alvos e multiplicidade da fonte. |
| DELETE | Exclusão física ou lógica, retenção solicitada, referências, cascatas, triggers e alvo preciso. |
| UPSERT | Chave única que representa identidade e quais campos podem mudar num conflito. |
| MERGE / escrita em lote | Correspondência única, concorrência e semântica específica da versão. |

Nunca preencha valores obrigatórios ausentes com dados fictícios. Não escolha “apagar tudo”, truncar, desabilitar constraints ou ignorar conflitos para facilitar a operação.

## Preview e verificação

Gere `preview.sql` e `verify.sql` além dos cinco arquivos comuns. Devem ser consultas de leitura revisáveis; não embuta a mutação em uma CTE do preview.

O preview apresenta as chaves completas dos candidatos, valores atuais relevantes e contagem total. Uma amostra limitada não substitui a contagem. Se o join multiplicar linhas, conte chaves de alvo únicas; para PK composta, agrupe pelas partes da chave. Um INSERT pode mostrar linhas de origem, validações de obrigatoriedade e conflitos esperados.

Use a mesma lógica de elegibilidade, joins e parâmetros no preview e na mutação. Compare-os literalmente durante a revisão. Uma discrepância de tenant, exclusão lógica, timezone ou limite temporal invalida a correspondência.

Em `explanation.md`, registre expectativa de linhas afetadas e o limite máximo solicitado. Sem limite fornecido, não invente um número “seguro”: documente que o operador deve defini-lo antes de executar uma operação em lote.

Um comentário como “máximo 100” não impõe esse limite. Se houver uma proteção executável específica do banco, explique como interrompe a operação e como foi revisada. Caso contrário, diga explicitamente que a conferência do limite é manual e impede continuar quando excedido.

Verificação deve usar as chaves dos candidatos efetivamente escolhidos e testar o estado final esperado. Após mudar `status`, repetir apenas o predicado do status antigo não demonstra quais linhas foram atualizadas. Para DELETE, confira ausência das chaves, incluindo política de soft delete se aplicável; para INSERT, confira chaves e valores inseridos.

O catálogo e a revisão local não conhecem dados reais. Nunca declare “42 linhas serão alteradas”, “sem órfãos” ou “não haverá conflito” sem evidência de execução externa fornecida pelo usuário.

## Concorrência e determinismo

Um preview e uma escrita separados podem observar conjuntos diferentes. Reutilizar o predicado reduz divergência lógica, mas não elimina corridas. Conforme o caso, proponha conferência dentro da mesma transação, isolamento adequado, locks explícitos ou condição otimista com estado/versão anterior. Explique a necessidade e não execute locks para testar.

Para preservar um conjunto revisado, uma abordagem possível é capturar chaves candidatas e validar novamente as condições de elegibilidade na escrita. A implementação deve respeitar a transação, tamanho do lote e dialeto; uma lista de IDs colada horas depois não conserva automaticamente a validade.

Em `UPDATE ... FROM`, cada alvo deve corresponder a no máximo uma linha de origem. No PostgreSQL, múltiplas correspondências podem escolher uma fonte imprevisível. Resolva com unicidade comprovada, pré-agregação ou escolha determinística ligada à regra de negócio. [UPDATE oficial](https://www.postgresql.org/docs/current/sql-update.html).

Uma checagem “se não existe, insere” em statements separados pode disputar com outra sessão. Para UPSERT, confirme constraint apropriada e comportamento do dialeto; não prometa idempotência sem explicar chave, conflito e efeitos de nova tentativa.

## Transações: modelos para revisão humana

As estruturas abaixo são molduras, sem mutação real. Gere SQL concreto somente com o esquema confirmado. Elas terminam em ROLLBACK para ensaio manual; não execute e não troque por COMMIT automaticamente.

```sql
-- PostgreSQL: apenas estrutura; substituir comentários por SQL revisado.
BEGIN;
-- preview / obtenção das chaves / verificação do limite
-- mutação / verificação do estado final e linhas afetadas
ROLLBACK;
```

```sql
-- MySQL: exige engine transacional e revisão de cada statement.
START TRANSACTION;
-- DML revisado e verificações; não incluir DDL nesta moldura
ROLLBACK;
```

```sql
-- SQLite: discutir contenção de escrita antes de escolher outro modo.
BEGIN TRANSACTION;
-- DML revisado e verificações
ROLLBACK;
```

```sql
-- SQL Server: esboço de tratamento de erro para revisão.
SET XACT_ABORT ON;
BEGIN TRY
    BEGIN TRANSACTION;
    -- DML revisado, chaves, contagens e invariantes
    ROLLBACK TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;
```

ROLLBACK não é uma garantia universal de ausência de efeitos: objetos não transacionais, sequências, chamadas externas e efeitos de funções/triggers precisam de análise própria. Confirme comportamento da engine e da versão; não prometa desfazer efeitos fora da transação.

No SQL Server, `XACT_ABORT` trata erros de execução, mas não cobre erros de compilação, como sintaxe inválida. O modelo é uma base para revisão, não um executor universal. [SET XACT_ABORT](https://learn.microsoft.com/en-us/sql/t-sql/statements/set-xact-abort-transact-sql?view=sql-server-ver17).

## Casos que exigem leitura cuidadosa

- PostgreSQL permite escrita dentro de `WITH`: uma query terminada em SELECT pode executar INSERT/UPDATE/DELETE. CTEs de escrita executam mesmo quando a saída não é consumida; não as use como preview. [WITH oficial](https://www.postgresql.org/docs/current/queries-with.html).
- `EXPLAIN ANALYZE` no PostgreSQL executa o statement e seus efeitos. A skill pode sugerir um plano de medição, mas não o executa. [EXPLAIN oficial](https://www.postgresql.org/docs/current/sql-explain.html).
- No MySQL, várias operações DDL encerram a transação implicitamente. Um BEGIN/ROLLBACK em volta não torna essas operações reversíveis. [Commits implícitos](https://dev.mysql.com/doc/refman/8.4/en/implicit-commit.html).
- No SQL Server, `OUTPUT` pode devolver linhas mesmo quando há erro e rollback; não comprova commit e seus valores podem anteceder triggers. [OUTPUT oficial](https://learn.microsoft.com/en-us/sql/t-sql/queries/output-clause-transact-sql?view=sql-server-ver17).
- No SQLite, `RETURNING` exige versão 3.35.0 ou posterior e informa alterações diretas, sem representar todas as mudanças de cascatas ou triggers. [RETURNING oficial](https://www.sqlite.org/lang_returning.html).

## Critério de entrega

Revise sintaxe segundo o dialeto, origem de objetos, tipos e placeholders, equivalência do preview, unicidade dos alvos, limite de impacto e verificação posterior. Descreva cascatas, triggers e dependências não inspecionadas que possam mudar o resultado. A ausência de alertas lexicais não transforma esse processo em prova de segurança.

Deixe `review.json` com `notExecuted: true` e registre pendências reais em `explanation.md`. Quando houver ambiguidade material de escopo, não finja que o rascunho está pronto para execução: mantenha o resultado revisável e faça a pergunta que falta.
