# CLI Reference

A CLI transforma o JSON elaborado pelo Claude Code em arquivos locais. Usa apenas módulos nativos do Node.js e o motor de modelagem incluído na skill. Não depende de `npm install`, não acessa a rede, não lê `.env`, não chama modelos de linguagem e não executa o SQL gerado.

## Requirements

Use Node.js **20 ou superior**. Preserve a estrutura da skill: `scripts/database-design.mjs` localiza o template em `../assets/schema-studio.html`. O diretório de trabalho pode ser qualquer um; os caminhos relativos de entrada e saída são resolvidos a partir dele.

Nos comandos abaixo, substitua `/caminho/database-design` pelo diretório instalado da skill. Dentro da skill, o Claude Code pode obter esse caminho com `${CLAUDE_SKILL_DIR}`.

```bash
node /caminho/database-design/scripts/database-design.mjs doctor
node /caminho/database-design/scripts/database-design.mjs --help
```

`doctor` verifica a versão do Node, a leitura do template e a presença de um único marcador vazio compatível. Seu sucesso não afirma que o Claude Code esteja instalado, autenticado ou autorizado a executar ferramentas.

## Commands

### Validate

```bash
node /caminho/database-design/scripts/database-design.mjs validate \
  --schema ./schema.json \
  --report ./validation.json
```

`--schema` é obrigatório. `--report` é opcional. O relatório completo sempre vai para a saída padrão em JSON. Quando solicitado, o arquivo do relatório é criado também para schemas inválidos: esse diagnóstico é a única exceção à regra de não gravar arquivos quando houver erros no modelo.

O relatório existente nunca é substituído; `validate` não aceita `--overwrite`. Escolha outro nome ou remova o relatório anterior conscientemente. O comando não aceita `--dialect`: valida o dialeto informado no próprio JSON, com `postgresql` como padrão quando a propriedade está ausente.

### Build

```bash
node /caminho/database-design/scripts/database-design.mjs build \
  --schema ./schema.json \
  --out ./database-design-output
```

Para selecionar outro dialeto ou substituir arquivos gerados anteriormente:

```bash
node /caminho/database-design/scripts/database-design.mjs build \
  --schema ./schema-revisado.json \
  --out ./database-design-output \
  --dialect mysql \
  --overwrite
```

| Arquivo | Conteúdo |
| --- | --- |
| `schema.json` | Modelo normalizado, com IDs preservados e o dialeto efetivamente usado. |
| `diagram.html` | Editor visual independente, com o snapshot do modelo incorporado. |
| `schema.sql` | DDL de criação das tabelas, chaves, índices e relacionamentos suportados. |
| `database.md` | Dicionário de dados e tabelas Markdown de campos, índices e relacionamentos. |
| `validation.json` | Resultado real da validação, incluindo todos os avisos do dialeto escolhido. |

O diretório de saída é criado se necessário, depois de validar o modelo e preparar todos os conteúdos. Sem `--overwrite`, a existência de qualquer um desses cinco arquivos interrompe o build inteiro antes de escrever as demais saídas. Com `--overwrite`, somente esses cinco nomes são substituídos; outros arquivos e subdiretórios são preservados.

### SQL

```bash
node /caminho/database-design/scripts/database-design.mjs sql \
  --schema ./schema.json \
  --out ./schema.sqlite.sql \
  --dialect sqlite
```

Gera apenas o SQL. `--schema` e `--out` são obrigatórios; `--dialect` e `--overwrite` são opcionais. Os dialetos aceitos são exatamente `postgresql`, `mysql` e `sqlite`, em letras minúsculas. Não há aliases de dialeto. Sem a opção, usa o dialeto do modelo; a opção substitui essa propriedade para a validação e a geração, sem modificar a entrada.

O SQL é um script para criar uma estrutura em um banco vazio. O comando não aplica migrações nem se conecta ao banco.

### Extract

```bash
node /caminho/database-design/scripts/database-design.mjs extract \
  --html ./diagram-exportado.html \
  --out ./schema-extraido.json
```

Lê o JSON inerte do marcador `schema-embedded-project`, valida o modelo e salva uma versão normalizada. `--html` e `--out` são obrigatórios; `--overwrite` é opcional. O HTML deve conter exatamente um marcador `script` de tipo `application/json`, com JSON válido. Marcadores ausentes, duplicados, malformados ou com outro tipo são recusados. Nenhum script do HTML é executado.

**A extração recupera o último snapshot incorporado ao arquivo HTML exportado.** Ela não acessa a aba aberta, seu `localStorage` ou alterações ainda não exportadas. Depois de editar no navegador, exporte novamente o HTML ou use a exportação JSON do editor antes de continuar no Claude Code.

## Input Contract

O formato do modelo é a versão `1` do Schema Studio. Consulte a referência do modelo e `examples/musicbox.schema.json` para a estrutura completa.

- Projeto, tabelas, campos, índices e relações precisam de IDs explícitos e globalmente únicos. Um ID deve ter entre 1 e 160 caracteres, sem espaços nas extremidades e sem caracteres de controle. A CLI não inventa IDs na importação.
- Referências de campos, índices e relações usam esses IDs; renomear uma tabela ou campo não exige mudar seu ID.
- Campos opcionais são normalizados pelo motor compartilhado com o editor. Por exemplo, `VARCHAR` sem tamanho recebe `255`, posições ausentes recebem um layout inicial e listas de índices e relações ausentes recebem `[]`.
- `updatedAt` é preservado quando fornecido. Quando omitido, recebe `1970-01-01T00:00:00.000Z`, um marcador estável de data desconhecida. Ao criar um modelo, informe a data real; a CLI não altera silenciosamente essa data a cada execução.
- Os aliases de tipo aceitos pelo motor são: `INT`/`INT4` → `INTEGER`; `INT8` → `BIGINT`; `NUMERIC` → `DECIMAL`; `DATETIME` → `TIMESTAMP`; `JSONB` → `JSON`; `FLOAT` → `REAL`; `DOUBLE PRECISION` → `DOUBLE`; `BYTEA` → `BLOB`; `BOOL` → `BOOLEAN`. Essa normalização não implica suporte a características específicas do tipo original, como operações exclusivas de `JSONB`.
- Entradas JSON e snapshots incorporados têm limite de **2 MiB**; arquivos HTML têm limite de **8 MiB**. Arquivos devem ser UTF-8 válidos e comuns; diretórios e dispositivos não são aceitos como entrada.

Com o mesmo JSON, dialeto e versão do template, `build` produz o mesmo conteúdo dos cinco arquivos. Os recibos da saída padrão incluem caminhos absolutos, que variam conforme o destino.

## Validation Report

O relatório contém os campos abaixo. Os avisos não bloqueiam a geração, mas devem ser apresentados ao usuário antes de ele executar o SQL.

| Campo | Significado |
| --- | --- |
| `tool` | Sempre `database-design`. |
| `reportVersion` | Versão do formato do relatório; atualmente `1`. |
| `valid` | `true` quando não há erros. Avisos podem estar presentes. |
| `dialect` | Dialeto realmente validado; `null` quando não foi possível determiná-lo. |
| `project` | ID, nome e contagem de tabelas e relações, ou `null` se a normalização falhou. |
| `errors` / `warnings` | Quantidade de erros e avisos. |
| `issues` | Lista integral de mensagens com severidade e IDs de localização quando disponíveis. |

Nomes inválidos, IDs repetidos, campos removidos referenciados por índices ou relações, incompatibilidades de tipos e ações referenciais inconsistentes são exemplos de erros. Uma tabela sem chave primária e as limitações de precisão `DECIMAL` do SQLite geram avisos.

## Exit Codes and Output

| Código | Significado |
| --- | --- |
| `0` | Operação concluída, inclusive quando existem avisos. |
| `1` | Argumentos inválidos, conflito de saída, entrada inacessível, tamanho/UTF-8 inválido, HTML sem marcador válido, problema de ambiente ou erro de gravação. |
| `2` | JSON malformado ou modelo com erros de estrutura, IDs ou validação semântica. |

`validate` imprime o relatório completo. `build`, `sql` e `extract` imprimem um recibo JSON no sucesso; quando encontram um modelo inválido, imprimem o relatório em JSON e saem com código `2`. `doctor` imprime um recibo de verificação. A ajuda imprime texto. Mensagens de erro e avisos legíveis são enviados ao stderr. Não use a presença de stderr como único indicador de falha: consulte o código de saída.

Opções desconhecidas, repetidas ou incompatíveis com o comando são erros. Use a forma `--opção valor`; a CLI não aceita `--opção=valor` nem argumentos posicionais extras.

## File Safety

`build`, `sql` e `extract` recusam modelos inválidos antes de criar diretórios, arquivos ou temporários. Todos os conflitos de saída são verificados antes da primeira gravação. `validate --report` pode gravar seu diagnóstico de erro, conforme descrito acima.

Entrada e saída nunca podem ser o mesmo arquivo, mesmo com `--overwrite`; isso inclui hard links. Portanto, para atualizar uma pasta gerada, forneça como entrada um JSON revisado fora dos cinco destinos. Links simbólicos de entrada são resolvidos; links simbólicos no arquivo ou no caminho de saída são recusados. Use o caminho real do destino.

Os conteúdos são preparados em arquivos temporários no diretório de destino, sincronizados e instalados por operações atômicas de arquivo. Se a gravação falhar, a CLI tenta restaurar os arquivos anteriores e remove os temporários. Se outro processo impedir a restauração, a mensagem informa a pasta com as cópias de recuperação; ela é preservada. O conjunto de cinco arquivos não é uma transação do sistema de arquivos: interrupções abruptas do sistema durante a substituição podem exigir recuperar os backups. Evite editar os arquivos de saída simultaneamente a um build.

O JSON incorporado escapa `<`, U+2028 e U+2029 para manter o conteúdo inerte dentro do HTML. O processo não usa `eval`, não abre o navegador e não lê o estado salvo nele.

## Verification

Os testes da CLI usam o executor nativo do Node.js e a versão já empacotada do script:

```bash
node --test /caminho/database-design/tests/cli.test.mjs
```

Eles verificam geração e extração, escaping de conteúdo, determinismo, dialetos e avisos, IDs inválidos, ausência de gravações em falhas, conflitos, substituição limitada, aliases e links simbólicos. As dependências de desenvolvimento são necessárias somente para alterar e recompilar os arquivos TypeScript, não para usar os comandos distribuídos.
