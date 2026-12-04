# Verificações da distribuição SQL Design 1.0.0

Data: **2026-12-02**. Este relatório separa verificações observadas de cenários
apenas definidos. Não houve execução em um banco do usuário ou conexão a servidor.

## Resultado observado

| Verificação | Resultado |
| --- | --- |
| TypeScript strict (`tsc --noEmit`) | Passou |
| Build da CLI e testes com esbuild | Passou |
| Suíte Node completa | **94 testes passaram, 0 falhas, 0 ignorados** |
| Lexer | 12 testes |
| Catálogo de arquivos SQL | 14 testes |
| Auditor lexical/contratos | 45 testes |
| Integração CLI e preservação de arquivos | 15 testes |
| Exemplos e rastreabilidade | 8 testes |
| Runtime sem node_modules | Suíte completa e CLI passaram com o symlink de desenvolvimento removido temporariamente |
| Contratos JSON Schema | Os 2 schemas e os 8 manifestos de exemplos PostgreSQL foram validados |
| Exemplos PostgreSQL | 10 SQLs revisados offline; zero erros lexicais; hashes das fontes conferidos |
| Uso em contextos novos | 2 pedidos independentes concluídos, com resultados conferidos em SQLite em memória |

Ambiente: Linux, Node.js **24.22.3**, Python **3.12.16**, SQLite **3.53.1**,
TypeScript **5.9.3** e esbuild **0.28.0**. O target compilado é Node 20;
a execução observada foi em Node 24. O pacote não contém dependências npm de runtime.

## Casos semânticos executados

Os exemplos SQLite usam bancos descartáveis `:memory:` e valores sintéticos.
A suíte confere SELECT com pagamentos/estornos separados, valores repetidos,
tenants com IDs coincidentes, datas nas fronteiras, moedas distintas e soft delete.
Confere também UPDATE apenas de pendentes sem captura, DELETE apenas de clientes
órfãos elegíveis, INSERT com unicidade/FK e a diferença entre LIMIT da prévia e
o conjunto completo de escrita (107 candidatos, 100 linhas mostradas).

São adaptações explícitas dos exemplos PostgreSQL. Mudam placeholders, tipos de
ID/data, default de ID e qualificadores. Não constituem um teste de PostgreSQL
nem um conversor geral entre dialetos. A afinidade NUMERIC do SQLite não equivale
à aritmética decimal do PostgreSQL; as fixtures usam valores inteiros.

## Uso com contexto novo

Dois agentes receberam somente o caminho da skill, um snapshot diferente dos
exemplos e um pedido natural. Não receberam respostas esperadas nem diagnóstico.
Eles geraram arquivos e relatórios sem executar SQL. Posteriormente, uma etapa
independente executou apenas as queries resultantes em fixtures SQLite em memória.

1. **Relatório por conta:** faturas liquidadas por organização/moeda/período,
   recebimentos capturados e estornos processados. Resultado observado: conta
   Alpha com 2 faturas, bruto 15000 e líquido 12500 centavos; Beta com 1 fatura,
   bruto 7000 e líquido zero. Linhas filhas, moedas e organizações diferentes não
   alteraram esses valores. Não foi acrescentado LIMIT não solicitado.
2. **Exclusão de coleções:** prévia, DELETE e conferência com tenant, cutoff,
   documento nullable e documentos arquivados. Um candidato foi removido;
   cinco chaves protegidas permaneceram. O predicado da prévia coincidiu com
   o da escrita, e a conferência de escopo retornou zero candidatos restantes.

Hashes das queries e resultados concretos estão em `observed-results.json`.
Esta passagem foi feita por agentes disponíveis no ambiente, **não pelo executável
Claude Code**. Nenhum teste comparativo com uma sessão sem a skill foi realizado;
não há medição de ganho de qualidade do modelo nem garantia de acionamento automático.

## Limites da evidência

- O executável Claude Code não estava disponível. Estrutura e caminhos de instalação
  seguem a documentação oficial consultada; descoberta/execução nativa não foi testada.
- PostgreSQL, MySQL e SQL Server não foram iniciados. Seus perfis de inventário,
  placeholders e alertas foram testados offline; sintaxe e semântica em servidor
  permanecem dependentes da versão e do projeto.
- Testes de concorrência, locks, triggers, planos e performance não foram realizados.
- As cinco avaliações de `evals.json` continuam **defined_not_executed**. São cenários
  adicionais com critérios e fixtures para futura avaliação, não testes já aprovados.
- `review_required` significa revisão semântica necessária. Não é aprovação de
  segurança, correção universal ou prontidão para produção.

Para repetir a suíte distribuída: `node scripts/test.mjs`. Para recompilar após
alterar TypeScript: consultar `references/development.md`. O arquivo MANIFEST.sha256
cobre o conteúdo distribuído, exceto ele próprio e metadados de interface específicos
do hospedeiro em `agents/`; verificar os hashes após extrair o ZIP.
