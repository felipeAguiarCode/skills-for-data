# Verificação da distribuição 1.0.0

Data: 1 de dezembro de 2026. Ambiente de execução: Linux, Node.js 24.22.3,
Python 3.12.16 e TypeScript 5.9.3.

## Testes executados

| Verificação | Resultado observado |
| --- | --- |
| Validação do formato da skill | Aprovada; SKILL.md com 200 linhas, frontmatter mínimo e referências locais existentes |
| TypeScript estrito | `tsc --noEmit` aprovado |
| Build de distribuição | CLI, editor HTML e testes pré-compilados gerados |
| Suíte automatizada completa | **58 testes aprovados; zero falhas e zero testes ignorados** |
| Execução sem dependências instaladas | Suíte completa e geração de exemplos passaram com `node_modules` removido |
| JSON Schema do exemplo | Draft 2020-12 validado; Musicbox aprovado com validação de formatos |
| SQLite real | DDL executado em memória, com testes de FK, unicidade, PK composta, CASCADE, RESTRICT, SET NULL e identidade |
| PostgreSQL/MySQL | Geração, validação e asserções sobre o DDL; nenhum servidor desses bancos foi usado |
| Continuidade HTML/JSON | Snapshot extraído de HTML baixado após edição no navegador é idêntico ao JSON baixado |
| HTML independente | Scripts e estilos incorporados, sem CDN, chave de API ou chamada de geração por rede |

A suíte contém 17 testes da CLI, 16 de persistência e 25 do motor de schema.
Ela inclui conflitos de saída, substituição limitada, IDs duplicados, aliases,
links simbólicos, entradas grandes/malformadas, escaping de `</script>`,
separadores Unicode, defaults e documentação correspondente ao dialeto SQL.

## Simulações em sessões novas

Dois agentes em sessões novas usaram o SKILL.md e seus recursos sem instruções
adicionais sobre a solução e sem modificar a skill:

| Pedido | Resultado e evidência |
| --- | --- |
| Clube de leitura PostgreSQL: pessoas, clubes, participações, livros/autores, encontros, presenças e resenhas | 9 tabelas, 40 colunas e 11 FKs; seis arquivos finais; zero erros/avisos; JSON Schema aprovado; extração e reconstrução produziram os cinco artefatos idênticos |
| Acrescentar colaboradores com papéis às playlists existentes e gerar MySQL | 7 tabelas e 8 relações; seis tabelas e seis relações originais preservadas integralmente, incluindo IDs, posições e cores; fonte intacta; zero erros/avisos; snapshot e SQL regenerados conferidos |

Os agentes registraram as limitações reais de domínio, como ausência de CHECK
para notas ou papéis e de FK composta para cruzamento de participação e clube.
Zero avisos estruturais não foi apresentado como prova dessas regras de negócio.

A revisão encontrou uma divergência entre o default canônico do JSON e o
Markdown para MySQL. A distribuição foi corrigida para reutilizar o mesmo
formatador SQL nos tipos/defaults do dicionário e ganhou três testes de regressão.
As simulações acima antecederam essa correção; a suíte completa e a inspeção da
interface de documentação foram executadas novamente depois dela.

Os quatro cenários de `evals.json` continuam definidos para futuras avaliações.
As duas simulações descritas são casos próprios, não uma alegação de execução
dos quatro cenários nem de comparação com baseline.

## Verificação no navegador

- Editor renderizado com o modelo Musicbox, tabela `playlists` selecionada e
  painel de propriedades disponível.
- Campo `collaboration_note` adicionado, renomeado e convertido para TEXT.
- A aba SQL refletiu a mudança; JSON e HTML baixados preservaram o campo.
- A CLI revalidou o JSON e extraiu do HTML um modelo idêntico ao JSON baixado.
- A documentação MySQL exibiu `CHAR(36)` e `(UUID())` após a correção.
- O fluxo de continuação exportou JSON e mostrou o pedido completo na interface.
- O TXT do pedido foi baixado e conferido: contém `/database-design`, o nome do
  JSON e a alteração solicitada. O clipboard virtual da automação não permitiu
  comprovar a colagem; a caixa de texto e o download TXT foram verificados.
- O armazenamento local da skill foi separado do aplicativo original, evitando
  restaurar por engano um projeto de outra ferramenta servido na mesma origem.

## Limites da evidência

O executável Claude Code não estava disponível neste ambiente. Não foi feito
um teste de acionamento do comando em uma instalação real do Claude Code, nem
uma comparação entre modelos Claude. O formato de instalação e os recursos de
SKILL.md foram conferidos na documentação oficial:

- https://code.claude.com/docs/en/skills
- https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices

A compatibilidade declarada é Node.js 20+; a versão efetivamente executada foi
24.22.3. Windows e macOS não foram executados aqui. O pacote usa APIs padrão de
Node para caminhos e arquivos, mas esses ambientes continuam sendo alvos de
verificação próprios. A edição visual foi exercitada no navegador disponível,
sem afirmar cobertura de todos os navegadores, dispositivos ou fluxos da UI.
