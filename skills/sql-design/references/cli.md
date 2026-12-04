# CLI local

A CLI usa Node.js 20+ e módulos nativos. Seus comandos leem arquivos locais e
escrevem relatórios JSON. Nenhum conecta ao banco, executa SQL, lê `.env`, chama IA
ou instala pacotes. O diretório de trabalho pode ser qualquer um; os caminhos
relativos são resolvidos a partir dele. Preserve `scripts/` ao lado de `assets/`.

## Comandos

| Comando | Uso e efeito |
| --- | --- |
| `doctor` | Verifica Node e os recursos principais; não verifica o Claude Code |
| `catalog --schema CAMINHO` | Indexa um SQL ou diretório de SQLs, com hashes e linhas |
| `check --sql ARQUIVO --dialect BANCO` | Revisa tokens, parâmetros e alguns riscos recorrentes |
| `verify-sources --catalog ARQUIVO` | Confere os hashes das origens já indexadas |
| `--help` | Mostra a sintaxe completa |

Exemplos abaixo assumem execução a partir da pasta da skill. No Claude Code, use
o caminho `${CLAUDE_SKILL_DIR}/scripts/sql-design.mjs`.

```bash
node scripts/sql-design.mjs doctor
node scripts/sql-design.mjs catalog --schema ./examples/postgresql/schema --dialect postgresql --out ./catalog.json
node scripts/sql-design.mjs check --sql ./query.sql --dialect postgresql --catalog ./catalog.json --parameters ./parameters.json --out ./review.json
node scripts/sql-design.mjs verify-sources --catalog ./catalog.json
```

Os dialetos aceitos são `postgresql`, `mysql`, `sqlite` e `sqlserver`.
`catalog` permite omitir o dialeto e registra `null`; isso não é autodetecção.
`check` exige dialeto explícito. Se o catálogo declarar outro dialeto, o comando
recusa a revisão para evitar misturar contextos.

## Catálogo e migrations

`catalog` aceita `--mode snapshot|migrations`, com snapshot como padrão. Para uma
ordem explícita de arquivos, use `--order ordem.json`. O conteúdo é uma lista de
caminhos POSIX relativos à raiz indexada, por exemplo:

```json
["001-create.sql", "002-rename.sql", "003-indexes.sql"]
```

A lista precisa cobrir exatamente os SQLs encontrados, sem repetição ou traversal.
Ela informa ordem, mas não aplica as migrations. `ALTER`, `DROP`, views, rotinas e
construções não reconhecidas exigem leitura das fontes. Ver detalhes em
[catálogo](catalog.md).

## Relatórios e códigos de saída

Por padrão, o JSON é impresso em stdout. Use `--out arquivo.json` para também
salvá-lo. A extensão `.json` é obrigatória. Arquivos existentes não são
substituídos sem `--overwrite`; essa opção exige `--out`. A entrada nunca pode
ser o destino de um relatório. Um relatório de query bloqueada pode ser salvo:
é um diagnóstico, não uma query aprovada.

| Saída | Significado |
| --- | --- |
| `0` | Operação concluída; a revisão ainda pode ter avisos e exigir decisão humana |
| `1` | Argumentos, ambiente, I/O, formato de catálogo ou manifesto JSON inválido |
| `2` | Query com bloqueio, catálogo com erro identificado ou fontes alteradas/indisponíveis |

Em `check`, `status: review_required` é a melhor classificação possível.
`status: blocked` indica erros detectados. Ambos incluem `notExecuted: true` e
`method: offline-lexical`. Consulte `issues`, não apenas o código de saída.

`--allow-all-rows` somente reconhece a intenção explícita de uma escrita sem filtro;
não concede autorização de execução, não elimina outros erros e mantém um aviso.
Não use a opção para disfarçar um filtro ausente por engano.

## Conferir fontes

`verify-sources` lê apenas arquivos já registrados no catálogo, sem seguir links
simbólicos. Retorna `unchanged`, `changed` ou `unavailable` por origem. Não descobre
arquivos adicionados depois do índice; gerar um catálogo novo no início de cada
pedido continua sendo necessário. Os hashes se referem aos bytes UTF-8 originais.

O comando confere arquivos, não o estado atual de um servidor nem a ordem de
aplicação das migrations. Um catálogo intacto ainda exige revisão semântica.

## Limites e gravação

Queries têm limite de 2 MiB. Relatórios/manifestos de entrada têm limite de 16 MiB;
o catálogo aplica limites próprios de arquivos e volume, descritos em sua referência.
Entradas precisam ser arquivos comuns e UTF-8 válidos. Arquivos de saída e seus
diretórios não podem ser links simbólicos; usar o caminho real nesses casos.

A gravação prepara um arquivo temporário, sincroniza e instala o relatório por
operação atômica de arquivo. Verifica conflitos antes de gravar e não apaga os
SQLs de origem. A segurança de execução de banco não é responsabilidade dessa
mecânica de arquivos. Não edite o relatório ao mesmo tempo em que a CLI o grava.
