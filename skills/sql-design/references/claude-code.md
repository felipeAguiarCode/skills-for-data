# Uso no Claude Code

## Instalar o pacote

Extrair o ZIP e colocar a pasta `sql-design` inteira em um dos locais:

| Escopo | Caminho do arquivo principal |
| --- | --- |
| Só o projeto | `<projeto>/.claude/skills/sql-design/SKILL.md` |
| Todos os projetos locais do usuário | `~/.claude/skills/sql-design/SKILL.md` |
| Usuário no Windows | `%USERPROFILE%\.claude\skills\sql-design\SKILL.md` |

O ZIP já contém uma única pasta raiz `sql-design/`. Não criar outra pasta
`sql-design` por fora dela. No PowerShell, a partir do diretório que contém o ZIP:

```powershell
# Para instalar no projeto atual:
Expand-Archive -LiteralPath .\sql-design-claude-code.zip -DestinationPath .\.claude\skills
```

Se já houver uma versão local com alterações, comparar os arquivos e preservá-las
antes de substituir. A instalação local é baseada em arquivos; não requer upload
para uma API. O comando da skill será `/sql-design`. O Claude também pode ativá-la
quando a descrição do pedido corresponder ao propósito declarado.

Fonte oficial: [Skills no Claude Code](https://code.claude.com/docs/en/skills).

## Requisito do toolkit

Node.js 20 ou superior. O interpretador de linguagem natural é o próprio Claude;
os scripts não usam chave de API, driver de banco nem dependências npm em runtime.
Não é necessário compilar para usar. Em uma instalação no projeto:

```bash
node .claude/skills/sql-design/scripts/sql-design.mjs doctor
```

Esse `doctor` verifica os arquivos do toolkit e o Node, não a instalação ou conta
do Claude Code. Para reconstruir o código TypeScript, consultar development.md.
Os testes de resultado em SQLite também precisam de Python 3 com SQLite >= 3.35;
isso não é um requisito para gerar queries ou executar a CLI normal.

## Pedidos de exemplo

```text
/sql-design Leia o snapshot PostgreSQL em ./database/schema.
Liste os clientes com pedidos pagos criados entre duas datas,
para um tenant, somando pagamentos capturados menos estornos processados.
Mostre os parâmetros e explique como evitou duplicar valores nos JOINs.
```

```text
/sql-design Use os SQLs em ./db/schema e o dialeto MySQL 8.4.
Gere um UPDATE que inative usuários sem login antes de uma data limite,
apenas na organização informada. Use os nomes e regras reais do esquema.
Entregue também a prévia dos alvos e uma query de conferência.
```

```text
/sql-design Leia ./database/migrations na ordem definida em ./migrations-order.json.
O alvo é o esquema após a última migration de subida dessa lista, em SQL Server.
Revise ./queries/report.sql: a contagem está maior que o esperado.
Explique a causa e gere uma versão corrigida, mantendo a granularidade pedida.
```

Por padrão, o resultado de cada pedido vai para `.sql-design/<nome-do-pedido>/`.
O usuário pode indicar outro diretório. O esquema de exemplo da skill serve só
para demonstração; o Claude deve ler o diretório indicado para cada projeto.

## Limites verificados

O toolkit faz inventário e revisão lexical offline. A skill orienta a revisão
semântica feita pelo Claude, mas não oferece uma prova automática de correção.
O catálogo não aplica migrations; a ordem e o estado alvo precisam ser entendidos.
Os SQLs são entregues como arquivos, sem conectar ou executar em um banco real.
Resultados de testes e limites da validação estão em `evals/verification.md`.
