# Cadastro de cliente

**Resultado:** uma nova linha em sales.customers. O ID usa o DEFAULT declarado;
o comando devolve tenant, ID e e-mail. Os dois valores são parâmetros de binding.
Não há UPSERT porque o pedido exige falha quando o e-mail já existe no tenant.

A prévia confere existência do tenant e possível duplicação de e-mail; se não
retornar linha, o tenant não existe. Uma duplicação pode surgir após a prévia:
a UNIQUE (tenant_id, email) decide o conflito na escrita. A normalização e
validação de e-mail pertencem à aplicação; não se inventa case folding/collation.

`verify.sql` busca a linha pelo par único tenant/e-mail, mas uma linha existente
por outro processo não prova que este INSERT foi o autor. Usar o ID de RETURNING
e o resultado da transação para vincular a operação. Os mesmos dois parâmetros
são usados em todos os arquivos. RETURNING não comprova commit.

**Verificação:** revisão lexical offline; esta query não foi executada em
PostgreSQL. O teste SQLite tem outro DEFAULT de ID, explicitamente didático.
