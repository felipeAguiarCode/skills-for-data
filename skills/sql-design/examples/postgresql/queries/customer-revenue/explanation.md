# Receita líquida por cliente

**Granularidade:** uma linha por cliente na moeda informada. A query soma valores
já agregados por pedido; vários itens, pagamentos ou estornos não multiplicam os
valores. `order_items` não participa porque seu conteúdo não é necessário ao pedido.

O período filtra a **criação do pedido**, não a data do pagamento ou estorno.
Inclui todos os movimentos atuais dos pedidos elegíveis: não é um saldo histórico
"as of". Pedidos sem captura entram com valor líquido zero. Não se usa
`SUM(DISTINCT amount)`, que descartaria pagamentos legítimos de mesmo valor.
`NUMERIC` preserva a aritmética decimal; não há mistura nem conversão de moedas.

Usar todos os cinco parâmetros por binding do driver, na ordem do manifesto.
Validar `start_at < end_at` e `row_limit > 0`. Datas exigem offset explícito; nomes
de parâmetros e exemplos não são valores aplicados automaticamente. Todos os
JOINs de entidades persistidas incluem tenant e ID conforme suas FKs compostas.

A pré-agregação é uma escolha de correção, não uma promessa de plano/performance.
Os índices existentes são pistas; o servidor e dados reais determinam o plano.

**Verificação:** `review.json` registra a análise lexical offline. PostgreSQL não
foi iniciado nem recebeu esta query. Testes relacionais em SQLite usam adaptações
separadas e não comprovam compatibilidade com PostgreSQL.
