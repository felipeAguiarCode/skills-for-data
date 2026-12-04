# Adaptação para testes relacionais

Estes SQLs foram adaptados explicitamente dos quatro exemplos PostgreSQL para
fixtures sintéticas em SQLite >= 3.35, usando somente bancos `:memory:`. Não são
um conversor entre dialetos nem evidência de execução em PostgreSQL.

- `sales` foi removido; os dados estão no banco temporário principal.
- UUIDs são TEXT e o ID de cliente usa randomblob, sem equivalência de formato UUID.
- Datas usam UTC e formato ISO idêntico nos dados da fixture; comparação textual
  não reproduz toda a semântica de TIMESTAMPTZ.
- Dinheiro usa valores inteiros nas fixtures. NUMERIC no SQLite não garante a mesma
  aritmética decimal exata de NUMERIC no PostgreSQL.
- Placeholders são nomeados; colunas de RETURNING não usam alias de tabela.
- PK/FK compostas e constraints são habilitadas com PRAGMA foreign_keys = ON.

`tests/examples.test.mjs` chama `tests/fixtures/verify_examples.py`, que testa os
resultados e as fronteiras das escritas. Não abre arquivos de banco persistentes,
não lê credenciais e não se conecta à rede.
