# Desenvolvimento e verificação

## Execução distribuída

Node.js 20+ é suficiente para usar `scripts/database-design.mjs`. O script já
inclui o motor de schema e não instala pacotes nem chama serviços. O HTML contém
React, React DOM e ícones Lucide incorporados; consulte os avisos de terceiros
em `assets/third-party-notices.txt`.

Os arquivos `source/` são a fonte de manutenção. Para alterar o toolkit, instale
as dependências de desenvolvimento a partir desta pasta e execute:

```bash
npm ci
npm run typecheck
npm run build
npm test
```

`build` reconstrói o editor HTML, a CLI e os testes pré-compilados. Não altere
diretamente o JavaScript gerado e deixe o TypeScript divergente. Preserve o
marcador `schema-embedded-project`, o escaping de `<` e a ausência de rede no
editor. Arquivos de saída do usuário nunca são assets do toolkit.

## Testes sem instalar dependências

```bash
node --test tests/cli.test.mjs
node scripts/test.mjs
```

O primeiro comando testa o contrato da CLI com Node. O segundo também executa
os testes pré-compilados do motor e da persistência. Os testes SQLite precisam
do comando `python3` no PATH, com o módulo padrão `sqlite3`; Python não é exigido
para utilizar a skill ou gerar SQL/HTML.

Os testes cobrem integridade de FKs, chaves compostas, unicidade, ações
referenciais, valores padrão, serialização, restauração local, conflitos de
arquivos e extração do snapshot. Os testes de SQLite usam um banco temporário
em memória. Geração/asserções sobre PostgreSQL ou MySQL não equivalem a executar
o DDL em servidores desses produtos.

## Avaliação da skill

`evals/evals.json` contém pedidos completos e critérios para sessões novas.
Execute os cenários com a skill no Claude Code que pretende usar e compare
com uma execução sem a skill, quando quiser medir o ganho. Avalie separadamente:

- Acionamento: o Claude reconhece quando a skill se aplica?
- Modelagem: preserva requisitos, cardinalidade e regras de integridade?
- Execução: realmente usa a CLI e entrega arquivos coerentes?
- Revisão: preserva IDs, layout e elementos fora do pedido?
- Transparência: distingue verificações executadas de limitações não testadas?

Uma simulação por outro agente e a suíte local não provam comportamento idêntico
em todas as versões e modelos do Claude Code. Registre ambiente, resultados e
limitações em `evals/verification.md` quando preparar uma distribuição.
