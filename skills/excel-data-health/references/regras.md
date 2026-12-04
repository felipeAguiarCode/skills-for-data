# Regras, revisão e relatório

## Como uma célula vira suspeita

O `scan` lê a aba uma vez e decide, coluna a coluna:
- o **tipo dominante**: `texto`, `inteiro`, `decimal`, `data`, `data_hora`, `booleano` ou `hora`;
- o **perfil**, que define quais regras se aplicam: `chave`, `lista`, `código`, `e-mail`, `texto livre`, `número`, `data`, `booleano` ou `constante`.

Depois compara cada célula com o padrão da própria coluna. Uma célula recebe **no máximo 1 regra**: a de maior prioridade, na ordem da tabela. Assim, a soma das regras é o total de células suspeitas.

Um **registro estranho** é uma linha com pelo menos uma das duas condições:
- 1 célula suspeita ou mais;
- linha repetida.

### Perfis

| Perfil | Quando | Regras específicas |
|---|---|---|
| `chave` | Pelo menos 99% distintos, ou pelo menos 90% distintos com nome de chave (`id`, `cod`, `chave`, `chassi`, `placa`, `nf`...) | Chave repetida; formato fora do padrão |
| `lista` | Texto com até 200 valores distintos que somam até 50% das células preenchidas, ou número com até 12 distintos | Variante de grafia, forma rara, valor raro ou isolado |
| `e-mail` | Pelo menos 80% dos valores são e-mails válidos | E-mail inválido ou com mais de um endereço |
| `código` | Texto livre em que até 6 formas cobrem pelo menos 90% e a forma principal tem dígito ou pontuação | Formato fora do padrão |
| `número` | Tipo inteiro ou decimal com mais de 12 valores distintos | Extremos e negativos |
| `data` / `data e hora` | Tipo data dominante | Janela usual, sentinelas e cronologia |

### Catálogo (prioridade = ordem)

| # | Regra (`codigo`) | Categoria | Detecta | Limites |
|---|---|---|---|---|
| 1 | Erro de fórmula (`erro_excel`) | Tipo de dado | `#N/A`, `#DIV/0!`, `#REF!`... | — |
| 2 | Nulo gravado como texto (`nulo_textual`) | Vazios e nulos | `NULL`, `N/A`, `-`, `nao informado`, só espaços | Lista fixa de marcadores |
| 3 | Tipo diferente do dominante (`tipo_divergente`) | Tipo de dado | Data ou número em texto (ISO, dd/mm, BR, moeda, %), data inexistente, booleano em texto, decimal em coluna de inteiros | Só se o tipo dominante tiver ≥ 90% |
| 4 | Código sentinela (`sentinela`) | Raros e sentinelas | `999`, `CON-999`, `000`, `XX`, `ZZ`, `TESTE`, `TBD`; números `-1`, `9999`... fora de p1–p99; datas 1900-01-01, 9999-12-31... | Código < 5% da coluna; número < 1% |
| 5 | Texto corrompido ou deslocado (`texto_corrompido`) | Formato e grafia | Encoding quebrado (`JosÃ©`, `â€™`, `�`); e-mail numa coluna que não é de e-mail | E-mails < 5% da coluna |
| 6 | Variante de grafia (`variante_grafia`) | Formato e grafia | Mesmo valor com outra caixa, acento ou pontuação; grafia parecida com valor ≥ 5× mais frequente | Similaridade ≥ 0,8, mesmos dígitos, valor < 2% |
| 7 | Formato fora do padrão (`formato_divergente`) | Formato e grafia | Forma fora das dominantes (chave ou código); forma rara numa lista de valores curtos; e-mail inválido | Formas ≥ 3% até cobrir 97%; forma rara < 1,5% |
| 8 | Espaços ou invisíveis (`espacos_invisiveis`) | Formato e grafia | Espaços nas pontas, NBSP, tabulação, largura zero; quebras de linha e espaços duplos raros | Quebra ou espaço duplo em ≤ 5% da coluna |
| 9 | Valor raro ou isolado (`valor_raro`) | Raros e sentinelas | Valor < 2% isolado entre valores ≥ 5% (até 3 valores pequenos); valor < 0,5% e abaixo de 20% da mediana | Só em listas |
| 10 | Número extremo (`extremo_numerico`) | Extremos e cronologia | Fora de Q1 − 3·IQR e Q3 + 3·IQR (veja abaixo); negativo raro; zero raro em coluna positiva | Negativos ≤ 2%; zeros ≤ 2% |
| 11 | Data fora da janela (`data_improvavel`) | Extremos e cronologia | Fora de Q1 − 3·IQR e Q3 + 3·IQR em dias; ano < 1900 ou mais de 5 anos no futuro | — |
| 12 | Cronologia invertida (`ordem_datas`) | Extremos e cronologia | Pares de datas com A ≤ B em ≥ 98% das linhas; marca a data que participa de mais inversões na linha | Pelo menos 30 linhas com as duas datas |
| 13 | Chave repetida (`chave_duplicada`) | Duplicidade | Valor repetido numa coluna `chave`, da 2ª ocorrência em diante | — |
| 14 | Vazio inesperado (`vazio_inesperado`) | Vazios e nulos | Vazio numa coluna preenchida em ≥ 98% das linhas, ou vazio onde a categoria da linha costuma ter valor | Pureza da explicação ≥ 95% |
| 15 | Preenchido fora da regra (`preenchido_inesperado`) | Vazios e nulos | Valor onde a categoria da linha costuma deixar a coluna vazia | Idem |
| — | Registro repetido (`linha_duplicada`) | Duplicidade | Linha idêntica a uma anterior, sem contar os identificadores técnicos (100% únicos e com nome de chave, ex.: `registro_id`) | Regra de linha, não de célula |

**Extremos numéricos.**
- Quando os valores diferentes de zero são positivos (≥ 95%), as cercas são calculadas em **escala log**. Zeros frequentes, como "sem desconto", ficam de fora.
- Se uma coluna de categoria (até 30 distintos, ≥ 90% preenchida) faz a escala variar e as faixas por grupo deixam **menos da metade** dos valores fora, as cercas passam a ser calculadas **por grupo**. Exemplo: valores em moedas diferentes. Grupos com menos de 30 valores não são avaliados.
- A nota da coluna diz qual faixa foi usada.

**Vazios condicionais.** Para cada coluna com vazios, o `scan` procura uma coluna de categoria (2 a 12 valores) que separe as linhas assim:
- categorias em que a coluna fica quase sempre vazia (≥ 90%);
- categorias em que fica quase sempre preenchida (≤ 10% vazia).

Exemplo: datas de entrega vazias quando o status não é concluído. Se a separação explica pelo menos 95% das linhas:
- vazios no grupo "preenchido" viram `vazio_inesperado`;
- valores no grupo "vazio" viram `preenchido_inesperado`.

A nota da coluna registra a explicação.

**Alertas de estrutura** são da coluna, não da célula, e não entram na contagem de registros:
- cabeçalho vazio ou duplicado;
- coluna vazia;
- coluna constante;
- tipos misturados (sem tipo com ≥ 90%; as regras de tipo não são aplicadas);
- coluna quase vazia.

**Faixa de saúde** (pela % de registros estranhos):

| % de registros estranhos | Faixa |
|---|---|
| Menos de 5% | Saudável |
| De 5% a 20% | Atenção |
| 20% ou mais | Crítica |

## Revisão

Arquivo `<base>/_work/<aba>.revisao.json`, escrito pelo Claude. Todos os campos são opcionais.

```json
{
  "resumo": "2 a 3 frases: o que a base tem de estranho e onde se concentra.",
  "achados": [
    "Frase com número: 1.000 reimportações repetem pedido, veículo, placa e chassi (4,0% das linhas).",
    "..."
  ],
  "notas": {
    "codigo_postal_loja": "Leitura curta exibida no cartão da coluna."
  },
  "recomendacoes": ["Próximo passo prático.", "..."],
  "ignorar": [
    {"coluna": "odometro_valor", "regra": "extremo_numerico", "motivo_contem": "abaixo do usual",
     "motivo": "Quilometragem baixa é plausível em carro seminovo; só os altos e negativos ficam."},
    {"coluna": "forma_pagamento", "regra": "valor_raro", "valor": "CONSORCIO",
     "motivo": "Forma de pagamento válida e pouco usada (cruzar: distribuída por todas as lojas)."},
    {"coluna": "*", "regra": "linha_duplicada", "motivo": "..."}
  ]
}
```

Campos de cada item de `ignorar`:

| Campo | Obrigatório | Alcance |
|---|---|---|
| `coluna` | não (padrão `*`) | Nome exato da coluna, ou `*` para todas |
| `regra` | não (padrão `*`) | Código da regra (tabela acima) ou `linha_duplicada` |
| `valor` | não | Só ocorrências com esse valor exato, como aparece entre aspas no `scan` |
| `motivo_contem` | não | Só ocorrências cujo motivo contém esse trecho |
| `motivo` | **sim** | Evidência de que é falso positivo; aparece no HTML |

As ocorrências ignoradas saem de **todos** os números e gráficos. O HTML lista cada item ignorado com a contagem de células, para manter a transparência.

## Anatomia do HTML

| Seção | Conteúdo |
|---|---|
| Cabeçalho | Arquivo, aba, dimensões, linhas do Excel, data; botão de tema claro/escuro |
| Índice | % de registros estranhos (número em destaque) com faixa de saúde (ícone + rótulo); blocos de registros sem suspeita, células suspeitas, colunas com suspeita e registros repetidos |
| Leitura da base | `resumo` e `achados` da revisão |
| Visão geral | 4 roscas com legenda (valor e %), dica ao passar o mouse ou focar com Tab, e tabela: **Registros** (sem / 1 / 2+ suspeitas), **Células** (preenchidas OK / suspeitas / vazias OK), **Tipo de problema** (6 categorias), **Colunas** (sem / até 1% / 1–5% / acima de 5%) |
| Colunas com mais suspeitas | Barras horizontais empilhadas por categoria, 15 primeiras, com tabela de todas |
| Principais possíveis inconsistências | Um cartão por coluna: perfil, % de linhas, regras com motivos, exemplos (espaços e invisíveis ficam visíveis), linhas do Excel, nota da revisão e alertas. Filtro por categoria; 10 cartões abertos e "mostrar todas" |
| Registros mais estranhos | As 20 linhas com mais suspeitas e as células de cada uma; distribuição por número de suspeitas |
| Alertas de estrutura | Avisos do cabeçalho e alertas de coluna |
| Próximos passos | `recomendacoes` |
| Como ler | Catálogo das regras com a contagem de cada uma e a tabela do que foi ignorado |

Cores:
- As categorias usam 6 cores fixas (azul, laranja, aqua, violeta, amarelo, magenta), sempre na mesma ordem: a cor segue a categoria, nunca o ranking.
- Status (sem suspeita, atenção, alto, crítico) usam verde, amarelo, laranja e vermelho, sempre com ícone e rótulo.
- A paleta foi validada como anel (o último segmento encosta no primeiro) para daltonismo, nos temas claro e escuro.
