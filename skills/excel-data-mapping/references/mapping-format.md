# Formato do mapeamento (`<aba>.mapping.json`)

O `profile` cria um rascunho. O Claude revisa e completa. O `check` acrescenta `conformidade` em cada coluna e `verificado_em` no topo. O `render` lê este arquivo para gerar o `.md` e o `.xlsx`.

```json
{
  "arquivo": "raw/Exemplo.xlsx",
  "aba": "Vendas",
  "linha_cabecalho": 1,
  "linhas": 25000,
  "colunas_total": 80,
  "gerado_em": "2026-12-03",
  "granularidade": "Uma linha = um snapshot de uma transação de venda de um veículo (inferido).",
  "achados": [
    "353 datas de venda gravadas como texto (250 ISO, 103 dd/mm/aaaa).",
    "250 preços em texto no formato brasileiro (1.234,56)."
  ],
  "colunas": [
    {
      "ordem": 10,
      "nome": "status_venda",
      "tipo": "texto",
      "nulo_permitido": "NAO",
      "unico": false,
      "valor_esperado": "Lista de 3 valores válidos: CONCLUIDA, CANCELADA, RESERVADA",
      "valores_validos": ["CONCLUIDA", "CANCELADA", "RESERVADA"],
      "regex": "^(?:CONCLUIDA|CANCELADA|RESERVADA)$",
      "exemplo": "CONCLUIDA",
      "descricao": "Situação da transação de venda.",
      "observacoes": "238 linhas com 'VENDIDOO', fora da lista."
    }
  ]
}
```

## Campos por coluna

| Campo | Obrigatório | Regra |
|---|---|---|
| `ordem` | sim | Posição da coluna na aba (1 = coluna A). |
| `nome` | sim | Exatamente como no cabeçalho. É a chave usada pelo `check`. |
| `tipo` | sim | `texto`, `inteiro`, `decimal`, `data`, `data_hora`, `hora` ou `booleano`. |
| `nulo_permitido` | sim | `SIM`, `NAO` ou `CONDICIONAL`. |
| `unico` | não | `true` quando os valores não podem repetir. O `check` conta os duplicados. |
| `valor_esperado` | sim | Regra legível: faixa, janela de datas, formato, condição ou resumo da lista. |
| `valores_validos` | só em listas | Lista fechada de valores aceitos, na serialização canônica (strings). Ver abaixo. |
| `regex` | sim | Regex Python aplicada com `fullmatch` sobre a serialização canônica. |
| `exemplo` | recomendado | Um valor real e válido. |
| `descricao` | sim | Significado de negócio (inferido do nome e dos valores). |
| `observacoes` | não | Desvios e decisões, em uma frase com números. |
| `conformidade` | gerado | Escrito pelo `check`. Não editar à mão. |

### Tipos e o que conta como "tipo ok"

| `tipo` | Tipo nativo aceito no Excel |
|---|---|
| `texto` | célula de texto |
| `inteiro` | número sem parte decimal (`24` ou `24.0`) |
| `decimal` | qualquer número |
| `data` | data/hora com horário 00:00:00 |
| `data_hora` | data/hora |
| `hora` | hora |
| `booleano` | VERDADEIRO/FALSO nativo (o texto `"sim"` **não** conta) |

Uma célula vazia (`None` ou texto `""`) não entra no cálculo de tipo, regex nem lista. Ela conta como vazio:
- com `NAO`, é vazio indevido;
- com `SIM`, é aceito;
- com `CONDICIONAL`, não é avaliado e só é relatado.

Textos como `NULL`, `N/A` e `-` **não** são vazios: são texto e falham no tipo e na regex de colunas não textuais.

## Serialização canônica (sobre o que a regex roda)

| Valor nativo | Texto usado na regex |
|---|---|
| inteiro | `123`, `-5` |
| decimal | `1234.5`: ponto decimal, sem separador de milhar, sem notação científica. Número com valor inteiro sai sem casas (`24`) |
| booleano | `TRUE` / `FALSE` |
| data | `AAAA-MM-DD` |
| data e hora | `AAAA-MM-DD HH:MM:SS` (numa coluna `data_hora`, inclusive meia-noite) |
| hora | `HH:MM:SS` |
| texto | exatamente como está na célula, **sem** remover espaços ou caracteres invisíveis |

Consequências:
- Uma data gravada como texto `31/08/2024` não casa com `^\d{4}-\d{2}-\d{2}$`. Isso é desejado: é um desvio.
- `" CON-002 "` com espaços não casa com `^CON-\d{3}$`. Também é desejado.
- O número `0.05` vira `0.05`; `1e-05` vira `0.00001`.

## Regex portáveis

Usar só `^`, `$`, classes (`[A-Z]`, `\d`, `\s`), quantificadores (`{n}`, `{m,n}`, `+`, `*`, `?`), grupos não capturantes `(?:…)` e alternância `|`. Não usar lookbehind/lookahead, grupos nomeados nem flags inline. Assim a regex funciona também em SQL (PostgreSQL `~`), JavaScript e pandas.

Escapar só o necessário: `. ^ $ * + ? ( ) [ ] { } | \`. Hífen fora de classe não precisa de escape.

## Listas de valores (`valores_validos`)

O `profile` marca `lista_de_valores: true` e sugere `valores_validos_sugeridos` quando a coluna é texto e atende a todas as condições:
- não é única;
- tem até 50 valores válidos depois de descontar os suspeitos;
- tem distintos ≤ 50% das linhas preenchidas.

Inteiros com até 12 valores distintos aparecem como `lista_candidata_numerica` para decisão do Claude.

Valores excluídos da sugestão (listados em `variantes` com o motivo):
- **caixa/acentos/espaços/pontuação**: só diferem de um valor mais frequente nesses aspectos (`Concluida`, `  CON-002 `);
- **grafia parecida**: raros (< 2%), com os mesmos dígitos e até 2 caracteres de diferença de um valor frequente (`USA` → `US`);
- **forma rara**: raros (< 2%) cuja forma (estrutura de letras, dígitos e pontuação) cobre < 1,5% da coluna (`DSG-9`, `miles`, `R$`);
- **valor raro**: menos de 0,5% da coluna.

Valores que sobram na sugestão ainda podem ser sujeira com forma válida, como `VENDIDOO`, `ZZ`, `CON-999` ou `DIESEL` numa base só de gasolina. O Claude revisa e remove.

O `check` grava em `conformidade`:
- `lista_ok`: células preenchidas cujo valor canônico está na lista;
- `ocorrencias_validos`: contagem de cada valor válido (inclusive zero);
- `fora_da_lista`: até 15 valores fora da lista mais frequentes, com tipo lido, contagem e primeira linha do Excel;
- `fora_da_lista_distintos`: quantos valores distintos ficaram fora.

## `conformidade` (gerado pelo `check`)

```json
{
  "linhas": 25000, "preenchidos": 24747, "vazios": 253, "vazios_indevidos": 253,
  "tipo_ok": 24394, "regex_ok": 24394,
  "exemplos_fora_tipo":  [{"valor": "2024-08-31", "tipo_lido": "texto", "contagem": 3, "linha_excel": 812}],
  "exemplos_fora_regex": [{"valor": "31/08/2024", "tipo_lido": "texto", "contagem": 2, "linha_excel": 977}],
  "duplicados": 0,
  "lista_ok": 24762, "ocorrencias_validos": {"CONCLUIDA": 20523}, "fora_da_lista": [], "fora_da_lista_distintos": 1
}
```
