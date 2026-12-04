# Manutenção e testes

## Usar a distribuição

`node scripts/sql-design.mjs --help` funciona sem instalar dependências. A CLI e
os testes TypeScript pré-compilados acompanham o pacote. Ela não possui driver de
banco nem cliente de IA. O Claude realiza a interpretação e a revisão semântica.

## Alterar o toolkit

O código-fonte está em `source/`, com tipagem estrita, nomes em inglês e módulos
funcionais. Dependências de desenvolvimento estão fixadas no package-lock.

```bash
npm ci
npm run typecheck
npm run build
npm test
```

`build` recompila a CLI e os testes do lexer, catálogo e auditor. Não edite somente
o JavaScript distribuído deixando o TypeScript divergente. Se mudar o contrato de
parâmetros ou catálogo, atualize tipos, schemas, referências e casos de teste.

## Executar os testes já compilados

```bash
node scripts/test.mjs
```

Os testes de CLI usam arquivos temporários e nunca bancos externos. A verificação
semântica dos exemplos usa Python 3 com o módulo padrão sqlite3, em memória.
Quando esse requisito não existe, o teste de exemplos informa a indisponibilidade;
o uso normal da skill continua exigindo apenas Node. Para escolher outro executável
Python (por exemplo no Windows), definir `SQL_DESIGN_PYTHON` com seu caminho.

Os testes precisam verificar comportamento, por exemplo fan-out, limite de tenant,
WHERE no escopo incorreto, parâmetros ausentes, nomes delimitados, migrations não
resolvidas, hashes alterados e preservação das fontes. Uma query que passa em
SQLite não foi automaticamente validada para outro banco.

## Avaliar a skill

`evals/evals.json` define pedidos e critérios para sessões novas. Testar acionamento
separadamente da qualidade dos outputs. Quando medir ganho de modelagem, comparar
com uma sessão sem a skill. Não passar a resposta esperada ou a correção pretendida
para o agente que executará um cenário. Manter fixtures sintéticas e artefatos de
cada execução isolados.

O relatório `evals/verification.md` registra apenas verificações realmente
executadas na distribuição. Não substituir evidência de execução por exemplos
corretos ou pela presença de arquivos de teste.
