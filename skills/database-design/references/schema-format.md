# Formato canônico do projeto

Leia [project.schema.json](../assets/project.schema.json) para a estrutura e [musicbox.schema.json](../examples/musicbox.schema.json) para um exemplo completo. O JSON Schema descreve o **formato canônico completo**, com propriedades explícitas e sem campos adicionais. O importador tolera alguns valores ausentes e aliases, mas novos modelos devem usar este formato. A CLI e o motor fazem a validação semântica; JSON Schema sozinho não verifica referências ou SQL válido.

## Objetos

| Objeto | Propriedades obrigatórias |
| --- | --- |
| Project | `version`, `id`, `name`, `description`, `dialect`, `tables`, `relations`, `updatedAt` |
| Table | `id`, `name`, `comment`, `color`, `x`, `y`, `columns`, `indexes` |
| Column | `id`, `name`, `type`, `length`, `primaryKey`, `unique`, `nullable`, `autoIncrement`, `defaultValue`, `comment` |
| TableIndex | `id`, `name`, `columns`, `unique` |
| Relation | `id`, `name`, `fromTableId`, `fromColumnId`, `toTableId`, `toColumnId`, `onDelete`, `onUpdate`, `kind` |

`version` é `1`. `dialect` aceita `postgresql`, `mysql` ou `sqlite`. `updatedAt` deve ser uma data ISO 8601 com fuso. `name` do projeto é um título; nomes de tabela, campo, índice e relação são identificadores SQL.

Todos os IDs, inclusive o ID do projeto, devem ser explícitos, não vazios e **globalmente únicos**. Use IDs estáveis como `table_users`, `column_users_email`, `index_users_email`, `relation_playlists_user`. Não reutilize o mesmo `id` em campos de tabelas diferentes. Nomes podem mudar sem mudar IDs. `TableIndex.columns` contém IDs de campos da própria tabela, em ordem; não contém nomes.

Cores usam `#RRGGBB`. Coordenadas são números finitos entre -100000 e 100000. Distribua tabelas sem sobreposição e preserve posições recebidas. As listas podem representar um rascunho vazio, mas SQL exige pelo menos uma tabela e pelo menos um campo por tabela.

## Tipos e campos

Tipos canônicos: `UUID`, `VARCHAR`, `CHAR`, `TEXT`, `INTEGER`, `SMALLINT`, `BIGINT`, `DECIMAL`, `REAL`, `DOUBLE`, `BOOLEAN`, `DATE`, `TIME`, `TIMESTAMP`, `TIMESTAMPTZ`, `JSON`, `BLOB`.

`length` é sempre string: `"255"` para VARCHAR, `"36"` para CHAR, `"12,2"` para DECIMAL e `""` para tipos sem tamanho. VARCHAR admite 1–16383 e CHAR 1–255; DECIMAL admite precisão 1–65 e escala 0–30, sem exceder a precisão. Valores vazios recebem respectivamente 255, 1 e 12,2 no gerador.

`primaryKey`, `unique`, `nullable` e `autoIncrement` são booleanos. Para PK composta, marque `primaryKey: true` em cada coluna participante; sua ordem é a ordem das colunas da tabela. Coluna PK não aceita nulo. Autoincremento exige tipo inteiro, NOT NULL e `defaultValue: ""`; há condições específicas por dialeto.

`defaultValue` é uma string de valor, não um fragmento SQL livre. `""` significa sem padrão; `"NULL"` exige coluna anulável; `"true"`/`"false"` ou `"0"`/`"1"` servem a BOOLEAN. Números são literais numéricos. Strings são escapadas como literais pelo gerador. Use `gen_random_uuid()` para UUID gerado, `CURRENT_TIMESTAMP`, `CURRENT_DATE` ou `CURRENT_TIME` para seus respectivos tipos. JSON padrão deve conter JSON válido. Expressões arbitrárias e subconsultas não são suportadas.

## Índices e relacionamentos

Um índice precisa de pelo menos um ID de campo existente, sem repetição. `unique: true` aplica unicidade ao conjunto de campos. A ordem é significativa. Um índice único com múltiplas colunas não torna cada coluna isoladamente única.

Exemplo de relação:

```json
{
  "id": "relation_playlists_user",
  "name": "fk_playlists_user",
  "fromTableId": "table_playlists",
  "fromColumnId": "column_playlists_user_id",
  "toTableId": "table_users",
  "toColumnId": "column_users_id",
  "onDelete": "RESTRICT",
  "onUpdate": "CASCADE",
  "kind": "one-to-many"
}
```

A origem é o campo FK **filho**; o destino é o campo **pai**. Destino precisa ser PK simples, coluna UNIQUE ou índice UNIQUE de uma coluna; o motor também considera a unicidade produzida por uma relação 1:1. Origem e destino devem gerar o mesmo tipo SQL no dialeto escolhido. Referenciar apenas uma coluna de uma PK composta exige unicidade independente nessa coluna e altera a regra de negócio; não faça isso para contornar uma FK composta não suportada.

`kind` aceita `one-to-many` ou `one-to-one`. O último adiciona UNIQUE na origem. N:N usa uma tabela associativa e duas relações N:1. Ações permitidas: `NO ACTION`, `RESTRICT`, `CASCADE`, `SET NULL`. SET NULL exige origem anulável e fora da PK. Autorreferência entre campos diferentes da mesma tabela é permitida.

## Limites e validação

| Limite | Valor |
| --- | --- |
| Tabelas | 120 |
| Campos por tabela | 160 |
| Índices explícitos por tabela | 80 |
| Relações | 600 |
| Identificadores SQL | Até 63 bytes UTF-8, sem espaços nas extremidades ou controles |
| IDs internos e títulos/nomes estruturais | Até 160 caracteres no importador; nomes SQL também obedecem ao limite de bytes |
| Comentários e padrões | Até 4000 caracteres |
| Descrição do projeto | Até 16000 caracteres |

Nomes de tabela não se repetem no projeto; nomes de coluna não se repetem na tabela, sem distinção de maiúsculas. Para portabilidade, use nomes de índices e relações globalmente distintos. A ausência de PK gera aviso; referências quebradas, IDs duplicados, tipos incompatíveis e defaults inválidos geram erro. O comando `build` bloqueia erros e preserva avisos no relatório. Não confunda validação do modelo com teste de execução em um servidor SQL.
