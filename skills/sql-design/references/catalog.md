# Catálogo local de esquema

O catálogo é um **índice lexical parcial para navegar nos SQLs**. Ele relaciona
arquivos, hashes, nomes de objetos, algumas colunas e referências com suas linhas
de origem. Use-o para localizar evidências e depois leia as definições relevantes.
Ele não representa um esquema efetivo já reconciliado.

Toda saída mantém estes indicadores, mesmo quando não houver avisos:

```json
{
  "coverage": {
    "authoritative": false,
    "requiresManualReview": true
  }
}
```

Cada objeto também tem `complete: false`. Ausência de aviso não comprova que uma
definição foi inteiramente compreendida, que uma coluna existe no banco atual ou
que uma query executará corretamente. Nenhum comando da CLI executa SQL.

## Gerar e conferir

```bash
node scripts/sql-design.mjs catalog --schema ./database/schema --dialect postgresql --out ./catalog.json
node scripts/sql-design.mjs verify-sources --catalog ./catalog.json
```

`--schema` aceita um arquivo `.sql` ou um diretório. Os dialetos aceitos são
`postgresql`, `mysql`, `sqlite` e `sqlserver`. Omitir `--dialect` produz
`dialect: null` e um aviso; a ferramenta não adivinha o banco. Veja os detalhes
de saída, sobrescrita e códigos de retorno em [CLI](cli.md).

`root` é **sempre um diretório absoluto real**. Quando a entrada é um arquivo,
`root` é seu diretório pai e `files[].path` é o nome desse arquivo. Em uma árvore,
cada `files[].path` é um caminho POSIX relativo a `root`. As fontes dos objetos
usam esses mesmos caminhos. `source.startLine` e `source.endLine` contam a partir
de 1 e incluem as linhas inicial e final do trecho.

Cada arquivo contém `sha256`, `bytes` e `lines`. O hash corresponde exatamente
aos bytes UTF-8 lidos, incluindo BOM e terminadores de linha. Uma cópia do catálogo
não substitui os SQLs: o caminho absoluto pode precisar de um novo catálogo em
outra máquina. Gere novamente o índice quando arquivos forem adicionados,
removidos ou editados; `verify-sources` confere somente a lista já registrada.

## Snapshot e migrations

O padrão é `--mode snapshot`. Essa escolha declara a intenção do usuário; não
transforma um dump com `ALTER`, `DROP` ou SQL dinâmico em estado final confiável.

```bash
node scripts/sql-design.mjs catalog --schema ./database/migrations --dialect postgresql --mode migrations --order ./ordem.json --out ./catalog.json
```

Exemplo de `ordem.json`:

```json
[
  "001-create-customers.sql",
  "002-create-orders.sql",
  "indexes/003-orders-customer.sql"
]
```

Sem `--order`, `fileOrder` é `lexical-inventory`: ordenação lexical de caminhos,
útil para listar fontes, sem comprovar a ordem de um runner. Com `--order`, o
valor é `explicit`, e `files`/`objects` preservam a sequência informada. A lista
deve conter **todos os SQLs encontrados, exatamente uma vez**, com o caminho
relativo POSIX exato. Caminhos absolutos, `..`, `.`, barras invertidas, aliases,
duplicatas e arquivos inexistentes são recusados.

Nenhuma das opções aplica migrations, resolve condicionais, renomes, dependências
ou transações. `ALTER` e `DROP` aparecem como evidência da mudança; suas ações não
alteram os objetos `CREATE` já extraídos. Para decidir qual versão vale, leia a
cadeia relevante e confirme a ordem e o estado aplicado no projeto. Definições
repetidas recebem aviso, mas diferenças de collation, quoting e regras de nomes
podem exigir comparação manual adicional.

## Campos e cobertura

| Campo | Interpretação |
| --- | --- |
| `objects[].kind` | `table`, `view`, `index`, `sequence`, `type`, `routine` ou `schema`, quando reconhecido |
| `operation` | `create`, `alter` ou `drop`, conforme encontrado no texto |
| `name` | Partes do nome qualificado, preservando a grafia após remover delimitadores |
| `quoted` | Um booleano por parte do nome; texto literal não é identificador |
| `columns` | Colunas extraídas de listas simples de `CREATE TABLE`; não são a forma final após migrations |
| `dataType` | Texto do tipo observado; não é validação do tipo nem de seus modificadores |
| `nullable` | `false` para `NOT NULL` explícito na declaração reconhecida, `true` para `NULL` explícito, `null` quando não concluído |
| `primaryKey` | Indício de PK inline ou constraint simples da tabela; não resolve índices, herança nem mudanças posteriores |
| `references` | Algumas FKs inline ou de tabela, com colunas, destino e origem; quoting dos nomes referenciados deve ser conferido no SQL |
| `source` | Arquivo e linhas para ler a evidência completa |

A análise de nullability é deliberadamente conservadora. A ausência de `NOT NULL`
não vira `true`; `NULL` dentro de `DEFAULT` ou `CHECK` não vira uma declaração.
Constraints depois de uma expressão podem permanecer inconclusivas. PK é um
campo separado: suas implicações dependem do dialeto e da forma da tabela.

O índice reconhece algumas variantes de `CREATE`, inclusive tabelas temporárias,
views materializadas e índices únicos. Views, rotinas e triggers ficam indexados
por nome e origem, sem inferir suas colunas, dependências ou efeitos. Formas
`CREATE TABLE AS SELECT`, `LIKE`, `USING`, herança, particionamento, extensões,
constraints complexas e batches compostos podem ser incompletas ou opacas.
`DROP` com vários alvos pode registrar só o primeiro e emite aviso. Consulte sempre
todo o trecho indicado e o contexto de namespace/modo SQL.

O JSON não copia instruções `INSERT`, `UPDATE`, `DELETE`, corpos de rotinas nem
valores DML. Instruções não catalogadas recebem tipo, posição e contagem. Nomes e
tipos fazem parte do esquema; tipos como `ENUM(...)` podem conter seus rótulos.

## Lexer e diagnósticos

Strings, comentários e identificadores delimitados são tokens separados. O lexer
reconhece escapes/delimitação comuns, dollar quotes PostgreSQL, parâmetros e
parênteses. `;` separa instruções apenas fora de parênteses e literais; em SQL
Server, `GO` sozinho em uma linha também separa batches. Não há interpretação
completa de corpos procedurais, repetição `GO n`, scripts de clientes ou modos de
sessão. `DELIMITER` é sinalizado como diretiva não resolvida.

| Diagnóstico | Ação na leitura do esquema |
| --- | --- |
| `UNTERMINATED_*`, `UNBALANCED_PARENTHESES` | Corrigir/entender a fonte antes de confiar na extração |
| `EXECUTABLE_COMMENT` | Ler `/*!...*/`/`/*M!...*/` como possível SQL executável do dialeto; o índice trata o conteúdo como opaco |
| `DELIMITER_DIRECTIVE`, `ROUTINE_BODY_UNRESOLVED`, `DYNAMIC_SQL_UNRESOLVED` | Ler a rotina, script ou chamada integralmente |
| `MYSQL_DOUBLE_QUOTE_MODE`, `NESTED_COMMENT_DIALECT`, `NAMESPACE_CONTEXT` | Confirmar dialeto e configuração que alteram a interpretação |
| `SCHEMA_MUTATION`, `DUPLICATE_DEFINITION`, `MIGRATION_*` | Reconciliar versão, sequência e estado aplicado |
| `DDL_UNRESOLVED`, `TABLE_COLUMNS_UNRESOLVED`, `VIEW_SHAPE_UNRESOLVED`, `COMPOUND_DDL_UNRESOLVED` | Localizar o trecho e completar a leitura manual |
| `SYMLINK_SKIPPED` | Decidir se uma origem real precisa ser incluída explicitamente |

Erros lexicais são preservados no catálogo para tornar a lacuna visível. Eles não
fazem da saída um inventário validado. Comentários executáveis e delimitadores
customizados nunca são expandidos nem executados.

## Entradas e limites

O inventário busca `.sql` recursivamente, sem diferenciar maiúsculas/minúsculas
na extensão. Ignora os diretórios `.git`, `node_modules`, `dist`, `build`, `.venv`
e `.sql-design`. Arquivos de outros tipos não são lidos. A entrada precisa usar
UTF-8 válido e arquivos comuns.

| Limite | Valor |
| --- | --- |
| Tamanho de um SQL | 2 MiB |
| Soma dos SQLs | 16 MiB |
| Quantidade de SQLs | 500 |
| Profundidade de subdiretórios | 20 níveis abaixo da raiz |

Estourar um limite aborta o comando; não produz um snapshot parcial silencioso.
Entradas que atravessam symlinks são recusadas. Links encontrados dentro da árvore
são ignorados e avisados; hard links que duplicam o mesmo arquivo são recusados.
O leitor verifica identidade, tamanho e alterações observáveis durante a leitura.
Escolha uma árvore estável de fontes e não a modifique durante a geração.

## Contrato para desenvolvimento

`source/lexer.ts` exporta `lexSQL(sql, dialect?)` e
`splitStatements(tokens, dialect?)`. O lexer inclui comentários em `tokens`, e o
splitter os remove. `parameter.value` mantém o placeholder inteiro (`$1`, `?`,
`:name`, `@name` e formas SQLite reconhecidas). `identifier.value` remove quoting
e desfaz delimitadores duplicados; `text` preserva o token original.

`depth` é a profundidade **antes** do token, com duas convenções: `)` reduz a
profundidade antes de registrar o token e `(` aumenta depois. Assim, os dois
parênteses que envolvem uma lista têm a mesma profundidade.

`source/catalog.ts` exporta `getSchemaCatalog({schemaPath, dialect?, mode?, order?})`.
`order` já é a lista de caminhos; a CLI lê o arquivo JSON. O módulo retorna
`SchemaCatalog` com versão 1 ou lança erro de entrada/leitura. Não depende de
driver SQL, rede, executor de banco ou pacote externo em runtime.
