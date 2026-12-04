# Regras da skill excel-data-cleaning

## Como o script decide

Para cada coluna, o `sugerir`:
1. infere o **tipo** (`texto`, `inteiro`, `decimal`, `data`, `data_hora`, `hora`, `booleano`) e o **perfil**: `lista`, `chave`, `código`, `e-mail`, `número`, `data` ou `texto livre`;
2. numa coluna-lista, monta a **lista de valores válidos**: valores frequentes, processados do mais comum ao mais raro. Um valor raro que casa com um válido (caixa/acento, sinônimo, palavra a mais, grafia parecida) vira de-para em vez de entrar na lista;
3. agrupa as células por **valor original** (texto e número são chaves diferentes: `"12"` ≠ `12`) e decide um de-para por valor;
4. procura correções entre colunas e linhas: **colunas trocadas**, **valores recuperáveis por outra coluna** e **linhas repetidas**;
5. lista as **pendências**, que são células suspeitas sem correção automática.

Com `--mapeamento <mapping.json>` (saída da `excel-data-mapping`), o tipo, a lista de valores válidos, a regex e o `nulo_permitido` do dicionário valem no lugar dos inferidos.

## Catálogo de correções

| Correção | Ação | Confiança | Exemplo |
|---|---|---|---|
| `espacos` | corrigir | alta | `' CON-001 '` → `CON-001`; tab, quebra de linha, NBSP, largura zero |
| `nulo_textual` | esvaziar | alta | `NULL`, `N/A`, `-`, `nao informado`, `#N/A` → vazio |
| `encoding` | corrigir | alta | `JosÃ©` → `José` (por trecho, mapa cp1252) |
| `caixa_acento` | corrigir | alta | `360 spider` → `360 Spider` |
| `sinonimo` | corrigir | alta | `Brasil` → `BR`, `US$` → `USD`, `miles` → `MI`, `sim` → `TRUE` |
| `grafia_parecida` | corrigir | média | `F43Or` → `F430` (O/0, I/1, letra a mais) |
| `prefixo_extra` | corrigir | média | `Ferrari 360 Spider` → `360 Spider` |
| `caixa_nome` | corrigir | média | `LUIZA HADDAD` → `Luiza Haddad` (coluna de nomes com iniciais maiúsculas) |
| `caixa_codigo` | corrigir | alta | `con-001` → `CON-001` |
| `email` | corrigir | alta, média se tinha 2 e-mails | `a[at]b.com` → `a@b.com`; minúsculas; fica o 1º e-mail |
| `numero_texto` | corrigir | alta; média com moeda ou %; baixa se cair fora da lista | `1.234,56` → `1234.56`; `USD 1,234.56` → `1234.56` |
| `data_texto` | corrigir | alta; média se a ordem dia/mês é inferida | `31/08/2024` → data; dd/mm × mm/dd decidido pela ordem com as outras datas da linha |
| `booleano_texto` | corrigir | alta | `sim`/`yes`/`1` → TRUE |
| `sinal_invertido` | corrigir | média | `-12` → `12` numa coluna positiva em que `12` é válido |
| `escala` | corrigir | média | `5` → `0.05` numa lista de frações |
| `sentinela` | esvaziar | média | `999`, `00000`, `ZZ`, `-1`, `1900-01-01`; chave-padrão repetida numa coluna de chave |
| `outra_coluna` | corrigir (condicional) | alta se pureza ≥ 99,9% e suporte ≥ 10; senão média | `CON-999` → `CON-012` porque a `concessionaria_nome` da linha determina o id |
| `valor_unico` | corrigir | **baixa** | `Lamborghini` → `Ferrari` numa coluna com um único valor válido |
| `fora_do_dominio` | revisar | — | `VENDIDOO`: fora da lista e sem correção automática |
| `tipo_invalido` | revisar | — | `2025-02-30`, `talvez` numa coluna booleana |
| `manual` | conforme a revisão | revisão | de-para criado pelo Claude na revisão |
| `colunas_trocadas` | trocar | média | `cliente_nome` ↔ `cliente_email` na mesma linha |
| `linha_duplicada` | remover linha | revisão | linha igual a uma anterior, exceto ids técnicos |

Detalhes:
- Os de-paras de uma mesma célula se combinam numa única correção. Por exemplo, espaços + acentuação + caixa viram um só de-para, com a correção principal.
- **Recuperado de outra coluna:** a coluna B determina A quando cada valor de B corresponde a um único A em ≥ 98% das linhas limpas, com suporte ≥ 3 e B cobrindo ≥ 50% das linhas ruins. O de-para é **condicional**: `'CON-999' → 'CON-012' se concessionaria_nome ∈ {…}`. Ele sobrepõe o de-para base (esvaziar), e as linhas que não casam ficam com o base.
- **Faixa usual (pendências numéricas):** cercas de 3 × IQR, em escala log quando a coluna é positiva. A faixa é calculada por grupo quando uma coluna de **escala** (moeda, unidade) explica ≥ 30% da variância; preço em iene é comparado com iene. Sem coluna de escala, vale a categoria que reduz pela metade os valores fora da faixa.
- **Chave repetida:** é recalculada no `aplicar`, sobre os valores tratados e sem as linhas removidas.
- **Linhas repetidas:** iguais em todas as colunas, exceto os ids técnicos (100% únicos, com nome de chave). Fica a 1ª ocorrência.

## Confiança e o que é aplicado

| Confiança | Significado | Aplicado por padrão |
|---|---|---|
| alta | Determinística: o mesmo valor escrito de outro jeito | sim |
| média | Inferida dos dados: digitação, sentinela, valor recuperado, ordem de data | sim |
| baixa | Palpite que só vale com evidência | **não** |
| — (revisar) | Sem sugestão automática | **não**: fica pendente até a revisão dar um `para` |

`LD-xx` (linhas repetidas) também não é aplicado sem decisão da revisão.

## Revisão

Arquivo `<base>/_work/<aba>.revisao.json`, ao lado do `depara.json`. Todos os campos são opcionais, mas toda decisão precisa de `motivo`.

```json
{
  "resumo": "2 a 3 frases com a leitura geral, com os números finais.",
  "achados": ["3 a 7 frases com números"],
  "recomendacoes": ["próximos passos"],
  "decisoes": [
    {"coluna": "marca", "correcao": "valor_unico", "aplicar": true, "motivo": "evidência do cruzar"},
    {"coluna": "data_venda", "de": "2025-02-30", "para": null, "motivo": "dia inexistente: esvaziar"},
    {"coluna": "parcelas", "de": "12.5", "aplicar": false, "motivo": "só o negócio sabe se é 12 ou 13"},
    {"coluna": "codigo_postal_loja", "de": "00000", "legitimo": true, "motivo": "100% das lojas de Dubai"},
    {"coluna": "odometro_valor", "de": 90000000, "para": null, "motivo": "sentinela ×233"},
    {"id": "DP-0123", "para": "MANUAL", "motivo": "…"},
    {"tipo": "linha_duplicada", "aplicar": true, "motivo": "…"},
    {"tipo": "colunas_trocadas", "colunas": ["cliente_nome", "cliente_email"], "aplicar": false, "motivo": "…"},
    {"tipo": "remover_linhas", "coluna": "venda_id", "pendencia_contem": "fora do padrão", "motivo": "reimportação: …"}
  ],
  "pendencias_ignoradas": [
    {"coluna": "odometro_valor", "motivo_contem": "abaixo da faixa usual", "motivo": "cauda natural: …"}
  ]
}
```

Como uma decisão encontra o de-para:
- por `id` (`DP-0001`, `TC-01`, `LD-01`), que muda quando o `sugerir` roda de novo; ou
- por `coluna` + `de`, ou `coluna` + `correcao`. Esse formato é estável e é o preferido.

O `de` é o valor original como o `sugerir` mostra:
- texto entre aspas: `"12.5"` casa com o texto, e `12.5` casa com o número;
- espaços e invisíveis exatamente como na célula.

Campos de uma decisão:

| Campo | Efeito |
|---|---|
| `aplicar` | `true` aplica, `false` deixa pendente (amarelo). Padrão: `true` |
| `para` | Novo valor. `null` = esvaziar. Para mudar o tipo, usar `para_tipo` (`texto`, `inteiro`, `decimal`, `data`, `booleano`) |
| `legitimo` | `true` = o valor é válido: não muda e **não** fica amarelo. Entra em *Descartadas na revisão* |
| `coluna` + `de` + `para` sem de-para existente | Cria um de-para manual (`MN-xx`), que vale para o valor em qualquer tipo |

Decisões de linha:

| `tipo` | Efeito |
|---|---|
| `linha_duplicada` | Remove (ou mantém) as linhas repetidas `LD-xx` |
| `colunas_trocadas` | Destroca (ou não) as colunas `TC-xx`. Com `colunas`, escolhe o par |
| `remover_linhas` | Remove as linhas que têm, em `coluna`, uma pendência do `sugerir` cujo motivo contém `pendencia_contem`. Usar só com evidência de que a linha inteira sobra (ex.: `cruzar --par` mostra a original) |

`pendencias_ignoradas` tira do amarelo uma pendência legítima. É sempre pontual: `coluna` + `motivo_contem`.

O `aplicar` imprime `AVISO` quando uma decisão não casa com nada ou falta `motivo`. Os avisos também aparecem no Markdown.

## Anatomia dos arquivos

### `<aba>.tratado.xlsx`

| Aba | Conteúdo |
|---|---|
| `Resumo` | Metadados, totais, legenda das cores, resumo, achados e recomendações da revisão, antes × depois por coluna |
| `<aba>` | A aba tratada: mesmas colunas, sem as linhas removidas, com os tipos certos (data é data, número é número). Verde `C6EFCE` = célula corrigida (o valor original está na aba `Alteracoes`). Amarelo `FFEB9C` = pendente |
| `De_Para` | Todos os de-paras: id, coluna, correção, ação, de (como está e visível), condição, para, ocorrências, células alteradas, confiança, aplicado, origem, motivo, decisão, linhas |
| `Pendencias` | Uma linha por célula pendente: linha, coluna, valor, motivo e origem (pendência ou id do de-para não aplicado) |
| `Alteracoes` | Log célula a célula: linha na origem e na aba tratada, coluna, antes, depois, correção e de-para |
| `Linhas_Removidas` | Linhas que saíram, com a linha igual e o motivo |

### `<aba>.depara.md`

1. Metadados e resumo.
2. Principais achados.
3. De-paras por tipo de correção.
4. Correções entre colunas e linhas.
5. De-paras por coluna, até 12 por correção, os de mais ocorrências primeiro.
6. Pendências: de-paras não aplicados, sem correção automática e descartadas na revisão.
7. Decisões da revisão.
8. Antes e depois por coluna.
9. Recomendações e como foi feito.

Na coluna *De*, os invisíveis aparecem marcados:

| Marca | Caractere |
|---|---|
| `·` | espaço nas pontas |
| `⍽` | NBSP |
| `∅` | largura zero |
| `⇥` | tabulação |
| `↵` | quebra de linha |

## Fora do escopo

- Regras entre colunas que não viram de-para, como total = preço − desconto + imposto e a ordem das datas: medir com a `excel-data-health`.
- Escolher entre dois valores plausíveis sem evidência: fica pendente.
- Corrigir na origem: a skill entrega o tratado e o log, e a correção na origem é decisão do usuário.
