# skills-for-data

Skills do [Claude Code](https://claude.com/claude-code) para trabalhar com dados: diagnosticar, mapear e limpar
planilhas Excel, modelar um banco relacional e escrever SQL em cima dele.

Juntas, as skills formam um pipeline: **planilha suja → diagnóstico → dicionário de dados → banco relacional → query de negócio**.

```
planilha .xlsx
   │
   ├── excel-data-health ───▶ quantos registros parecem estranhos e onde (HTML com gráficos de rosca)
   ├── excel-data-cleaning ─▶ de-paras sugeridos + Excel novo com a aba tratada
   │
   │  excel-data-mapping
   ▼
dicionário de dados (tipo, regex, listas de valores válidos) em .md + .xlsx
   │  database-design
   ▼
modelo relacional: editor ER offline, DDL, JSON e Markdown
   │  sql-design
   ▼
query parametrizada, revisada e fundamentada no esquema
```

## Skills

| Skill | O que faz | Precisa de |
|---|---|---|
| [`excel-data-health`](skills/excel-data-health/SKILL.md) | Mede a saúde de uma aba: quantos registros parecem estranhos e as principais inconsistências por coluna, num relatório HTML com gráficos de rosca. | Python 3.9+ com `openpyxl` |
| [`excel-data-mapping`](skills/excel-data-mapping/SKILL.md) | Gera o dicionário da aba em Markdown e Excel: nome, tipo, valor esperado, regex de validação, descrição e listas de valores válidos. | Python 3.9+ com `openpyxl` |
| [`excel-data-cleaning`](skills/excel-data-cleaning/SKILL.md) | Sugere todos os de-paras (valor original → valor corrigido) para limpar e padronizar a aba, revisa com evidência e entrega um Markdown com os de-paras e um Excel com a aba tratada. | Python 3.9+ com `openpyxl` |
| [`database-design`](skills/database-design/SKILL.md) | Transforma requisitos em linguagem natural num modelo relacional, com editor ER offline em HTML, SQL, JSON e Markdown. | Node.js 20+ (sem `npm install`) |
| [`sql-design`](skills/sql-design/SKILL.md) | Escreve e revisa SQL (SELECT, INSERT, UPDATE, DELETE, relatórios, otimização) a partir dos arquivos de esquema do projeto. | Node.js 20+ (sem `npm install`) |

## Instalação

Copie a pasta da skill para um destes lugares:

- `.claude/skills/` dentro do projeto, para usar só nele;
- `~/.claude/skills/`, para usar em todos os projetos.

```bash
git clone https://github.com/felipeAguiarCode/skills-for-data.git
cp -r skills-for-data/skills/* ~/.claude/skills/
```

Depois é só pedir no Claude Code, por exemplo: *"mapeia a aba Vendas do arquivo vendas.xlsx"* ou
*"qual a saúde da aba Clientes de base.xlsx?"*. Também dá para chamar direto: `/excel-data-health`.

## Desenvolvimento

`database-design` e `sql-design` já vêm compilados (`scripts/*.mjs` e `assets/`), então rodam sem instalar nada.
Para alterar o código-fonte em `source/`, rode `npm install`, `npm run build` e `npm test` dentro da pasta da skill.
O `MANIFEST.sha256` de cada uma lista os hashes dos arquivos.
