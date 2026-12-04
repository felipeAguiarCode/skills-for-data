#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
excel_health.py - saude (health) de uma aba Excel (skill excel-data-health).

Subcomandos:
  list   <xlsx>
      Lista as abas do arquivo com as dimensoes.
  scan   <xlsx> <aba> [--header-row N] [--out DIR]
      Le a aba, aplica as regras heuristicas celula a celula e grava
      <out>/_work/<aba>.health.json com cada ocorrencia suspeita (linha, valor, motivo).
  render <health.json> [--revisao JSON] [--out DIR]
      Aplica a revisao (falsos positivos a ignorar, leitura do Claude) e gera
      <out>/<aba>.health.html: graficos de rosca, ranking de colunas, principais
      inconsistencias e registros mais estranhos. HTML autocontido, sem recursos externos.
  cruzar <health.json> --coluna C [--regra R] [--valor V] --com C1 [C2 ...]
      Mostra como outras colunas da mesma aba se distribuem nas linhas marcadas
      (evidencia para decidir se uma suspeita e falso positivo).

Usa somente openpyxl + biblioteca padrao. Nunca altera o arquivo de origem.
"""
from __future__ import annotations

import argparse
import collections
import datetime as dt
import difflib
import html
import json
import math
import re
import sys
import unicodedata
from decimal import Decimal
from pathlib import Path

try:
    import openpyxl
    from openpyxl.utils import get_column_letter
except ImportError:  # pragma: no cover
    sys.stderr.write(
        "ERRO: o pacote 'openpyxl' nao esta instalado neste Python.\n"
        "Instale com: python -m pip install --user openpyxl\n"
    )
    sys.exit(3)

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(errors="replace")
    except Exception:  # pragma: no cover
        pass

VERSAO = 1

# --------------------------------------------------------------------------- catalogo de regras

# Ordem fixa das categorias = ordem fixa das cores nos graficos (a cor segue a categoria, nunca o rank).
# Cores (claro/escuro) em CSS --c1..--c6: azul, laranja, aqua, violeta, amarelo, magenta. Ordem validada como
# anel (o 6o segmento encosta no 1o) com o validador de paleta da skill dataviz: CVD dE >= 12,6 nos dois temas.
# O verde fica de fora de proposito: e a cor de status "sem suspeita" nas outras roscas.
CATEGORIAS = [
    ("vazios", "Vazios e nulos"),
    ("tipo", "Tipo de dado"),
    ("formato", "Formato e grafia"),
    ("raros", "Raros e sentinelas"),
    ("extremos", "Extremos e cronologia"),
    ("duplicidade", "Duplicidade"),
]
CATEGORIA_ROTULO = dict(CATEGORIAS)

# prioridade: quando mais de uma regra se aplica a mesma celula, vale a de menor numero.
REGRAS = {
    "erro_excel": {
        "categoria": "tipo", "prioridade": 1, "rotulo": "Erro de fórmula",
        "descricao": "Célula com erro do Excel (#N/A, #DIV/0!, #REF!...).",
    },
    "nulo_textual": {
        "categoria": "vazios", "prioridade": 2, "rotulo": "Nulo gravado como texto",
        "descricao": "Texto que significa ausência de valor (NULL, N/A, -, só espaços) no lugar de célula vazia.",
    },
    "tipo_divergente": {
        "categoria": "tipo", "prioridade": 3, "rotulo": "Tipo diferente do dominante",
        "descricao": "Célula de tipo minoritário (≤ 10%) numa coluna com tipo dominante: data ou número gravado "
                     "como texto, texto em coluna numérica, decimal em coluna de inteiros.",
    },
    "sentinela": {
        "categoria": "raros", "prioridade": 4, "rotulo": "Código sentinela",
        "descricao": "Valor de preenchimento: códigos só com 9 (999, CON-999), XX/ZZ/TESTE/TBD, números "
                     "como -1/9999 fora da faixa usual, datas como 1900-01-01 e 9999-12-31.",
    },
    "texto_corrompido": {
        "categoria": "formato", "prioridade": 5, "rotulo": "Texto corrompido ou deslocado",
        "descricao": "Acentuação quebrada por encoding (JosÃ©, â€™, �) ou conteúdo de outra coluna, como um "
                     "e-mail numa coluna que não é de e-mail.",
    },
    "variante_grafia": {
        "categoria": "formato", "prioridade": 5.5, "rotulo": "Variante de grafia",
        "descricao": "Em colunas de poucos valores: mesmo valor com outra caixa, acento ou pontuação, "
                     "ou grafia quase igual a um valor frequente (erro de digitação).",
    },
    "formato_divergente": {
        "categoria": "formato", "prioridade": 6, "rotulo": "Formato fora do padrão",
        "descricao": "Valor cuja forma (letras, dígitos e pontuação) foge das formas dominantes da coluna; "
                     "e-mail inválido ou com mais de um endereço.",
    },
    "espacos_invisiveis": {
        "categoria": "formato", "prioridade": 7, "rotulo": "Espaços ou caracteres invisíveis",
        "descricao": "Espaços nas pontas, espaços duplos, quebras de linha raras, NBSP, tabulação ou "
                     "caracteres de largura zero.",
    },
    "valor_raro": {
        "categoria": "raros", "prioridade": 8, "rotulo": "Valor raro ou isolado",
        "descricao": "Em colunas de poucos valores: valor < 2% isolado entre valores dominantes (≥ 5%), "
                     "ou valor < 0,5% muito abaixo da frequência típica dos demais.",
    },
    "extremo_numerico": {
        "categoria": "extremos", "prioridade": 9, "rotulo": "Número extremo",
        "descricao": "Fora das cercas Q1 − 3·IQR e Q3 + 3·IQR (em escala log quando a coluna é positiva); "
                     "negativo ou zero numa coluna que quase nunca tem.",
    },
    "data_improvavel": {
        "categoria": "extremos", "prioridade": 10, "rotulo": "Data fora da janela",
        "descricao": "Data fora das cercas Q1 − 3·IQR e Q3 + 3·IQR (em dias), antes de 1900 ou mais de "
                     "5 anos no futuro.",
    },
    "ordem_datas": {
        "categoria": "extremos", "prioridade": 11, "rotulo": "Cronologia invertida",
        "descricao": "Par de colunas de data em que A ≤ B vale em ≥ 98% das linhas; marca a data que "
                     "participa de mais inversões na linha.",
    },
    "chave_duplicada": {
        "categoria": "duplicidade", "prioridade": 12, "rotulo": "Chave repetida",
        "descricao": "Coluna com cara de identificador (≥ 90% distintos e nome de chave, ou ≥ 99% distintos) "
                     "em que o valor repete; marca da 2ª ocorrência em diante.",
    },
    "vazio_inesperado": {
        "categoria": "vazios", "prioridade": 13, "rotulo": "Vazio inesperado",
        "descricao": "Vazio numa coluna preenchida em ≥ 98% das linhas, ou vazio onde a categoria da linha "
                     "(outra coluna) costuma ter valor.",
    },
    "preenchido_inesperado": {
        "categoria": "vazios", "prioridade": 14, "rotulo": "Preenchido fora da regra",
        "descricao": "Valor onde a categoria da linha (outra coluna) costuma deixar a coluna vazia.",
    },
}
# A prioridade segue a ordem de declaracao acima (garante numeros inteiros e sem empate).
for _i, _k in enumerate(REGRAS):
    REGRAS[_k]["prioridade"] = _i + 1

REGRA_LINHA = {
    "codigo": "linha_duplicada", "categoria": "duplicidade", "rotulo": "Registro repetido",
    "descricao": "Linha idêntica a uma anterior em todas as colunas, exceto os identificadores técnicos "
                 "(100% únicos e com nome de chave, ex.: registro_id).",
}

NULL_MARKERS = {
    "null", "none", "nil", "n/a", "n.a.", "na", "nan", "-", "--", "---", "?", "??", "vazio", "s/i",
    "sem informacao", "sem informação", "undefined", "n/d", "nd", "nao informado", "não informado",
    "desconhecido", "unknown",
}
EXCEL_ERRORS = {"#n/a", "#div/0!", "#value!", "#ref!", "#name?", "#num!", "#null!", "#spill!", "#calc!",
                "#getting_data", "#field!", "#blocked!", "#unknown!", "#busy!"}
SENTINEL_WORDS = {"xx", "xxx", "xxxx", "zz", "zzz", "zzzz", "tbd", "teste", "test", "dummy", "asdf",
                  "qwerty", "lorem ipsum", "a definir", "placeholder", "fake", "foo", "bar"}
SENTINEL_RX = re.compile(r"^[A-Za-z]{0,6}[-_ /.]?9{3,}$")
ZERO_RX = re.compile(r"^0{3,}$")
MOJIBAKE_RX = re.compile("[ÃÂ][\u0080-¿‘-„†-•…‰‹›€™Œœ"
                         "ŠšŸŽžƒˆ˜]|â€|�")
NUM_SENTINELS = {-1, -9, -99, -999, -9999, 999, 9999, 99999, 999999, 9999999}
DATE_SENTINELS = {(1899, 12, 30), (1899, 12, 31), (1900, 1, 1), (1900, 1, 0), (1970, 1, 1),
                  (2099, 12, 31), (2999, 12, 31), (9999, 12, 31)}
INVISIBLE = {" ": "NBSP", "​": "largura zero", "‌": "largura zero", "‍": "largura zero",
             "﻿": "BOM", "\t": "tabulação"}
BOOL_WORDS = {"sim", "nao", "não", "yes", "no", "true", "false", "verdadeiro", "falso", "y", "s", "n", "ok"}
EMAIL_RX = re.compile(r"^[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$")
KEY_NAME_RX = re.compile(
    r"(?:^|[_\W])(?:id|cod|codigo|código|chave|key|uuid|guid|vin|chassi|placa|cpf|cnpj|matricula|"
    r"matrícula|protocolo|nf|nota)(?:$|[_\W])|_id$|^id_", re.I)

TEXT_LOOKS_LIKE = [
    ("data gravada como texto (AAAA-MM-DD)", re.compile(r"^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?$")),
    ("data gravada como texto (dd/mm/aaaa)", re.compile(r"^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$")),
    ("valor com símbolo de moeda (texto)", re.compile(
        r"^(?:(?:%(iso)s)\s?|R\$\s?|US\$\s?|\$\s?|€\s?|£\s?|¥\s?)-?\d[\d.,]*$|^-?\d[\d.,]*\s?(?:%(iso)s|€|£)$"
        % {"iso": "USD|BRL|EUR|GBP|JPY|AED|CHF|CAD|AUD|CNY|MXN|ARS|CLP|COP|PEN|INR|KRW|HKD|SGD|ZAR"})),
    ("percentual em texto", re.compile(r"^[+-]?\d+(?:[.,]\d+)?\s?%$")),
    ("número em formato BR (texto)", re.compile(r"^[+-]?\d{1,3}(?:\.\d{3})+(?:,\d+)?$|^[+-]?\d+,\d+$")),
    ("número com milhar em vírgula (texto)", re.compile(r"^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$")),
    ("número gravado como texto", re.compile(r"^[+-]?\d+(?:\.\d+)?$")),
]
TIPO_PT = {"texto": "texto", "inteiro": "inteiro", "decimal": "decimal", "data": "data",
           "data_hora": "data e hora", "hora": "hora", "booleano": "booleano"}
FAMILIA_PT = {"texto": "texto", "numero": "número", "data": "data", "hora": "hora", "booleano": "booleano"}

# --------------------------------------------------------------------------- utilidades


def die(msg: str, code: int = 2) -> None:
    sys.stderr.write(f"ERRO: {msg}\n")
    sys.exit(code)


def safe_name(name: str) -> str:
    base = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode("ascii")
    base = re.sub(r"[^A-Za-z0-9._-]+", "_", base).strip("._")
    return base or "aba"


def is_empty(v) -> bool:
    return v is None or (isinstance(v, str) and v == "")


def family(v) -> str:
    if isinstance(v, bool):
        return "booleano"
    if isinstance(v, (int, float)):
        return "numero"
    if isinstance(v, (dt.datetime, dt.date)):
        return "data"
    if isinstance(v, dt.time):
        return "hora"
    if isinstance(v, str):
        return "texto"
    return "texto"


def is_midnight(v) -> bool:
    if isinstance(v, dt.datetime):
        return v.hour == 0 and v.minute == 0 and v.second == 0 and v.microsecond == 0
    return isinstance(v, dt.date)


def canon(v) -> str:
    """Representacao textual estavel do valor (datas ISO, decimais sem notacao cientifica)."""
    if v is None:
        return ""
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        if math.isnan(v) or math.isinf(v):
            return repr(v)
        if v.is_integer() and abs(v) < 1e16:
            return str(int(v))
        return format(Decimal(repr(v)), "f")
    if isinstance(v, dt.datetime):
        d = f"{v.year:04d}-{v.month:02d}-{v.day:02d}"
        return d if is_midnight(v) else f"{d} {v.hour:02d}:{v.minute:02d}:{v.second:02d}"
    if isinstance(v, dt.date):
        return f"{v.year:04d}-{v.month:02d}-{v.day:02d}"
    if isinstance(v, dt.time):
        return f"{v.hour:02d}:{v.minute:02d}:{v.second:02d}"
    return str(v)


def short(s, limit: int = 60) -> str:
    s = str(s)
    return s if len(s) <= limit else s[: limit - 1] + "…"


def now_iso() -> str:
    return dt.datetime.now().replace(microsecond=0).isoformat(sep=" ")


def load_json(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        die(f"arquivo nao encontrado: {path}")
    except json.JSONDecodeError as exc:
        die(f"JSON invalido em {path}: {exc}")
    return {}


def save_json(path: Path, data: dict, indent=None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=indent, separators=None if indent else (",", ":")),
                    encoding="utf-8")


def default_out(xlsx: Path) -> Path:
    return Path("health") / safe_name(xlsx.stem)


def br_int(n) -> str:
    return f"{int(n):,}".replace(",", ".")


def br_num(x, casas: int = 2) -> str:
    if x is None:
        return "—"
    if isinstance(x, int) or (isinstance(x, float) and x.is_integer() and abs(x) < 1e15):
        return br_int(int(x))
    s = f"{x:,.{casas}f}"
    return s.replace(",", "§").replace(".", ",").replace("§", ".")


def br_share(n, total) -> str:
    """Participacao arredondada, 1 casa; nunca mostra 0,0% para algo nao nulo."""
    if not total:
        return "—"
    if n == 0:
        return "0%"
    if n == total:
        return "100%"
    p = 100 * n / total
    if p < 0.05:
        return "<0,1%"
    if p > 99.95:
        return ">99,9%"
    return f"{p:.1f}%".replace(".", ",")


def plural(n, singular, plural_) -> str:
    return f"{br_int(n)} {singular if n == 1 else plural_}"


def quantile(sorted_vals, q: float):
    if not sorted_vals:
        return None
    pos = q * (len(sorted_vals) - 1)
    lo = int(math.floor(pos))
    hi = min(lo + 1, len(sorted_vals) - 1)
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (pos - lo)


# --------------------------------------------------------------------------- leitura


def open_workbook(path: Path):
    if not path.exists():
        die(f"arquivo nao encontrado: {path}")
    if path.suffix.lower() == ".xls":
        die("formato .xls (Excel 97-2003) nao e suportado pelo openpyxl; salve como .xlsx.")
    try:
        return openpyxl.load_workbook(path, read_only=True, data_only=True)
    except Exception as exc:  # pragma: no cover
        die(f"nao foi possivel abrir {path}: {exc}")


def resolve_sheet(wb, sheet: str) -> str:
    if sheet in wb.sheetnames:
        return sheet
    matches = [s for s in wb.sheetnames if s.casefold() == sheet.casefold()]
    if len(matches) == 1:
        return matches[0]
    die(f"aba '{sheet}' nao encontrada. Abas disponiveis: " + ", ".join(wb.sheetnames))
    return ""


def read_sheet(path: Path, sheet: str, header_row: int = 1) -> dict:
    wb = open_workbook(path)
    try:
        sheet = resolve_sheet(wb, sheet)
        it = wb[sheet].iter_rows(values_only=True)
        header = None
        for _ in range(header_row):
            header = next(it, None)
        if header is None:
            die(f"a aba '{sheet}' nao tem a linha de cabecalho {header_row}.")
        rows, empty_rows, excel_row = [], 0, header_row
        for r in it:
            excel_row += 1
            if r is None or all(v is None or (isinstance(v, str) and v.strip() == "") for v in r):
                empty_rows += 1
                continue
            rows.append((excel_row, r))
    finally:
        wb.close()

    header = list(header)
    hw = max((i + 1 for i, v in enumerate(header) if v is not None), default=0)
    dw = 0
    for _, r in rows:
        for i in range(len(r) - 1, -1, -1):
            if r[i] is not None:
                dw = max(dw, i + 1)
                break
    width = max(hw, dw)
    avisos, names, seen = [], [], collections.Counter()
    for i in range(width):
        raw = header[i] if i < len(header) else None
        if raw is None or str(raw).strip() == "":
            name = f"coluna_{i + 1}"
            where = "cabeçalho vazio" if i < hw else "dados além do cabeçalho"
            avisos.append(f"{where} na coluna {get_column_letter(i + 1)}; nomeada '{name}'.")
        else:
            name = str(raw).strip()
        seen[name] += 1
        if seen[name] > 1:
            new = f"{name}_{seen[name]}"
            avisos.append(f"nome de coluna duplicado '{name}' renomeado para '{new}'.")
            name = new
        names.append(name)
    padded = [(er, tuple(r[:width]) + (None,) * max(0, width - len(r))) for er, r in rows]
    return {"sheet": sheet, "header": names, "rows": padded, "empty_rows": empty_rows, "avisos": avisos}


# --------------------------------------------------------------------------- forma do texto


def tokenize(s: str):
    tokens, i, n = [], 0, len(s)
    while i < n:
        c = s[i]
        if "0" <= c <= "9":
            j = i + 1
            while j < n and "0" <= s[j] <= "9":
                j += 1
            kind = "D"
        elif c.isalpha():
            j = i + 1
            while j < n and s[j].isalpha():
                j += 1
            kind = "L"
        elif c.isspace():
            j = i + 1
            while j < n and s[j].isspace():
                j += 1
            kind = "S"
        else:
            j, kind = i + 1, "P"
        tokens.append((kind, s[i:j]))
        i = j
    return tokens


def case_class(t: str) -> str:
    if t.isupper():
        return "U"
    if t.islower():
        return "l"
    if len(t) > 1 and t[0].isupper() and t[1:].islower():
        return "C"
    return "M"


def shape(s: str) -> tuple:
    key = []
    for kind, text in tokenize(s):
        if kind == "L":
            key.append("L" + case_class(text))
        elif kind == "P":
            key.append(text)
        else:
            key.append(kind)
    return tuple(key)


def norm_key(s: str) -> str:
    s = unicodedata.normalize("NFKD", s.strip().casefold())
    s = "".join(c for c in s if not unicodedata.combining(c))
    return re.sub(r"[^0-9a-z]+", "", s)


def digits_of(s: str) -> str:
    return re.sub(r"\D", "", s)


def edit_size(a: str, b: str) -> int:
    sm = difflib.SequenceMatcher(None, a, b)
    return sum(max(i2 - i1, j2 - j1) for op, i1, i2, j1, j2 in sm.get_opcodes() if op != "equal")


def valid_text_date(t: str):
    """True/False para textos com cara de data; None se nao for data."""
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", t)
    if m:
        y, mo, d = (int(x) for x in m.groups())
    else:
        m = re.match(r"^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$", t)
        if not m:
            return None
        d, mo, y = (int(x) for x in m.groups())
        y += 2000 if y < 100 else 0
    try:
        dt.date(y, mo, d)
        return True
    except ValueError:
        return False


def looks_like(v: str):
    t = v.strip()
    for label, rx in TEXT_LOOKS_LIKE:
        if rx.match(t):
            if label.startswith("data") and valid_text_date(t) is False:
                return "data inexistente gravada como texto"
            return label
    if t.casefold() in BOOL_WORDS:
        return "booleano em texto"
    return None


# --------------------------------------------------------------------------- analise por coluna


class Coluna:
    """Resultado da analise de uma coluna: perfil + celulas marcadas (no maximo 1 regra por celula)."""

    def __init__(self, ordem: int, nome: str, cells):
        self.ordem, self.nome, self.cells = ordem, nome, cells  # cells: [(linha_excel, valor)]
        self.flags = {}  # linha -> [regra, valor, motivo]
        self.alertas = []
        self.tipo, self.perfil, self.conf = "texto", "texto livre", 1.0
        self.notas = []

    def flag(self, linha: int, regra: str, valor, motivo: str) -> None:
        cur = self.flags.get(linha)
        if cur is None or REGRAS[regra]["prioridade"] < REGRAS[cur[0]]["prioridade"]:
            self.flags[linha] = [regra, short(valor if isinstance(valor, str) else canon(valor), 80), motivo]


def is_key_column(nome: str, ratio: float) -> bool:
    return ratio >= 0.99 or (ratio >= 0.9 and bool(KEY_NAME_RX.search(nome)))


def rare_values(counter: collections.Counter, skip: set):
    """Valores raros numa coluna de poucos valores. Retorna {valor: motivo}."""
    total = sum(counter.values())
    pool = [(v, n) for v, n in counter.items() if v not in skip]
    if not total or len(pool) < 2:
        return {}
    shares = {v: n / total for v, n in pool}
    main = [v for v, s in shares.items() if s >= 0.05]
    minor = [v for v, s in shares.items() if s < 0.05]
    counts = sorted(n for _, n in pool)
    median = quantile(counts, 0.5)
    out = {}
    for v, n in pool:
        s = shares[v]
        if main and len(minor) <= 3 and s < 0.02:
            out[v] = f"valor isolado ({br_share(n, total)}) numa coluna dominada por " \
                     f"{plural(len(main), 'valor', 'valores')} ≥ 5%"
        elif s < 0.005 and n < 0.2 * median:
            out[v] = f"valor raro ({br_int(n)} ocorrências; típico ≈ {br_int(round(median))})"
    return out


def analyze_text(col: Coluna, strs) -> None:
    """strs: [(linha, str)] ja sem nulos textuais e sem celulas de tipo minoritario."""
    n = len(strs)
    if not n:
        return
    # espacos e invisiveis
    breaks = sum(1 for _, v in strs if "\n" in v or "\r" in v)
    doubles = sum(1 for _, v in strs if "  " in v.strip())
    for r, v in strs:
        motivos = []
        if v != v.strip():
            motivos.append("espaços nas pontas")
        inv = sorted({INVISIBLE[c] for c in v if c in INVISIBLE})
        if inv:
            motivos.append("caractere invisível (" + ", ".join(inv) + ")")
        if ("\n" in v or "\r" in v) and breaks <= 0.05 * n:
            motivos.append("quebra de linha")
        if "  " in v.strip() and doubles <= 0.05 * n:
            motivos.append("espaços duplos")
        if motivos:
            col.flag(r, "espacos_invisiveis", v, " + ".join(motivos))

    stripped = collections.Counter(v.strip() for _, v in strs)
    raw_counter = collections.Counter(v for _, v in strs)
    distinct = len(stripped)
    emails = sum(c for t, c in stripped.items() if EMAIL_RX.fullmatch(t))
    # texto corrompido (encoding) ou deslocado (e-mail numa coluna que nao e de e-mail)
    for r, v in strs:
        if MOJIBAKE_RX.search(v):
            col.flag(r, "texto_corrompido", v, "acentuação corrompida (encoding)")
        elif emails < 0.05 * n and EMAIL_RX.fullmatch(v.strip()):
            col.flag(r, "texto_corrompido", v, "e-mail numa coluna que não é de e-mail")
    # sentinelas
    sentinels = {}
    for t, c in stripped.items():
        if t.casefold() in SENTINEL_WORDS:
            sentinels[t] = f"texto de preenchimento '{t}'"
        elif SENTINEL_RX.fullmatch(t) and c < 0.05 * n:
            sentinels[t] = "código sentinela (só 9)"
        elif ZERO_RX.fullmatch(t) and c < 0.05 * n and distinct > 2:
            sentinels[t] = "código sentinela (só 0)"
    for r, v in strs:
        t = v.strip()
        if t in sentinels:
            col.flag(r, "sentinela", v, sentinels[t])

    ratio = len(raw_counter) / n
    lista = n >= 20 and distinct <= 200 and distinct <= 0.5 * n
    if distinct == 1 and n >= 2:
        col.perfil = "constante"
    elif is_key_column(col.nome, ratio):
        col.perfil = "chave"
    elif emails >= 0.8 * n:
        col.perfil = "e-mail"
    elif lista:
        col.perfil = "lista"

    if col.perfil == "lista":
        analyze_list_text(col, strs, stripped, set(sentinels))
    elif col.perfil == "e-mail":
        for r, v in strs:
            t = v.strip()
            if EMAIL_RX.fullmatch(t) or t in sentinels:
                continue
            if any(sep in t for sep in (";", ",", " ")) and t.count("@") > 1:
                motivo = "mais de um e-mail na célula"
            elif "@" not in t:
                motivo = "e-mail sem @" + (" ([at] no lugar de @)" if "[at]" in t.casefold() or "(at)" in t.casefold() else "")
            else:
                motivo = "e-mail fora do formato"
            col.flag(r, "formato_divergente", v, motivo)
    elif col.perfil in ("chave", "texto livre"):
        analyze_shapes(col, strs, stripped, set(sentinels))

    if col.perfil == "chave":
        seen = set()
        for r, v in strs:
            if v in seen:
                col.flag(r, "chave_duplicada", v, "valor já usado em linha anterior")
            else:
                seen.add(v)


def analyze_shapes(col: Coluna, strs, stripped: collections.Counter, skip: set) -> None:
    shapes = collections.Counter()
    example = {}
    for t, c in stripped.items():
        if t in skip:
            continue
        k = shape(t)
        shapes[k] += c
        example.setdefault(k, t)
    total = sum(shapes.values())
    if not total:
        return
    chosen, cum = [], 0
    for k, c in shapes.most_common():
        if chosen and (cum / total >= 0.97 or c / total < 0.03 or len(chosen) >= 6):
            break
        chosen.append(k)
        cum += c
    top = chosen[0]
    code_like = any(tok == "D" or (len(tok) == 1 and not tok.isalnum() and not tok.isspace()) for tok in top)
    if cum / total < 0.9 or not code_like:
        return
    if col.perfil == "texto livre":
        col.perfil = "código"
    ok = set(chosen)
    exemplo = example[top]
    for r, v in strs:
        t = v.strip()
        if t in skip or shape(t) in ok:
            continue
        col.flag(r, "formato_divergente", v, f"forma fora do padrão da coluna (ex. do padrão: {short(exemplo, 30)})")


def analyze_list_text(col: Coluna, strs, stripped: collections.Counter, skip: set) -> None:
    total = sum(c for t, c in stripped.items() if t not in skip)
    by_key = collections.defaultdict(list)
    for t, c in stripped.most_common():
        if t not in skip:
            by_key[norm_key(t)].append((t, c))
    motivo = {}
    for members in by_key.values():
        canon_v = members[0][0]
        for t, _ in members[1:]:
            motivo[t] = ("variante_grafia", f"variante de '{short(canon_v, 30)}' (caixa, acento ou pontuação)")
    # grafia parecida: valor raro (< 2%) quase igual a um valor ao menos 5x mais frequente
    for t, c in stripped.items():
        if t in skip or t in motivo or c / total >= 0.02:
            continue
        best, best_ratio = None, 0.0
        a = norm_key(t)
        for f, fc in stripped.items():
            if f == t or f in skip or f in motivo or fc < 5 * c or digits_of(f) != digits_of(t):
                continue
            b = norm_key(f)
            if not a or not b or edit_size(a, b) > max(2, round(0.1 * max(len(a), len(b)))):
                continue
            ratio = difflib.SequenceMatcher(None, a, b).ratio()
            if ratio > best_ratio:
                best, best_ratio = f, ratio
        if best is not None and best_ratio >= 0.8:
            motivo[t] = ("variante_grafia", f"grafia parecida com '{short(best, 30)}'")
    # forma rara: so em listas de valores curtos (codigos, siglas, nomes); frases ficam de fora
    lens = sorted(len(t) for t, c in stripped.items() if t not in skip for _ in range(min(c, 50)))
    if lens and quantile(lens, 0.5) <= 25:
        shape_share = collections.Counter()
        for t, c in stripped.items():
            if t not in skip:
                shape_share[shape(t)] += c / total
        for t, c in stripped.items():
            if t in skip or t in motivo:
                continue
            if shape_share[shape(t)] < 0.015 and c / total < 0.02:
                motivo[t] = ("formato_divergente", "forma rara na coluna (< 1,5% dos valores têm essa forma)")
    rare = rare_values(collections.Counter({t: c for t, c in stripped.items() if t not in motivo}), skip)
    for t, m in rare.items():
        motivo[t] = ("valor_raro", m)
    for r, v in strs:
        t = v.strip()
        if t in motivo:
            regra, m = motivo[t]
            col.flag(r, regra, v, m)


def iqr_fences(xs):
    """(limite_inferior, limite_superior, iqr) com cercas de 3*IQR; None se IQR = 0."""
    vals = sorted(xs)
    q1, q3 = quantile(vals, 0.25), quantile(vals, 0.75)
    iqr = q3 - q1
    if iqr <= 0:
        return None
    return q1 - 3 * iqr, q3 + 3 * iqr, iqr


def analyze_numeric(col: Coluna, nums) -> None:
    """nums: [(linha, numero)]"""
    n = len(nums)
    if not n:
        return
    values = [v for _, v in nums]
    counter = collections.Counter(canon(v) for v in values)
    distinct = len(counter)
    s_vals = sorted(values)
    p1, p99 = quantile(s_vals, 0.01), quantile(s_vals, 0.99)
    if col.tipo == "inteiro":
        for r, v in nums:
            if isinstance(v, float) and not v.is_integer():
                col.flag(r, "tipo_divergente", v, "decimal numa coluna de inteiros")
    for r, v in nums:
        if v in NUM_SENTINELS and counter[canon(v)] < 0.01 * n and not (p1 <= v <= p99):
            col.flag(r, "sentinela", v, f"número sentinela ({canon(v)})")
    if distinct == 1 and n >= 2:
        col.perfil = "constante"
        return
    ratio = distinct / n
    if col.tipo == "inteiro" and is_key_column(col.nome, ratio):
        col.perfil = "chave"
        seen = set()
        for r, v in nums:
            k = canon(v)
            if k in seen:
                col.flag(r, "chave_duplicada", v, "valor já usado em linha anterior")
            else:
                seen.add(k)
        return
    if distinct <= 12 and n >= 20:
        col.perfil = "lista"
        for k, m in rare_values(counter, set()).items():
            for r, v in nums:
                if canon(v) == k:
                    col.flag(r, "valor_raro", v, m)
        return
    col.perfil = "número"
    col.nums = nums  # extremos sao avaliados depois, com acesso as outras colunas (numeric_extremes)


def analyze_dates(col: Coluna, dates) -> None:
    n = len(dates)
    if not n:
        return
    col.perfil = "data" if col.tipo == "data" else "data e hora"
    this_year = dt.date.today().year
    ords = []
    for r, v in dates:
        d = v if isinstance(v, dt.datetime) else dt.datetime(v.year, v.month, v.day)
        if (d.year, d.month, d.day) in DATE_SENTINELS:
            col.flag(r, "sentinela", v, f"data sentinela ({canon(v)[:10]})")
        elif d.year < 1900 or d.year > this_year + 5:
            col.flag(r, "data_improvavel", v, f"ano {d.year} implausível")
        ords.append((r, v, d.toordinal()))
    if n < 30:
        return
    vals = sorted(o for _, _, o in ords)
    q1, q3 = quantile(vals, 0.25), quantile(vals, 0.75)
    iqr = q3 - q1
    if iqr <= 0:
        return
    lo, hi = q1 - 3 * iqr, q3 + 3 * iqr
    lo_d = dt.date.fromordinal(max(1, int(math.ceil(lo))))
    hi_d = dt.date.fromordinal(min(dt.date.max.toordinal(), int(math.floor(hi))))
    col.notas.append(f"janela usual: {lo_d.isoformat()} a {hi_d.isoformat()}")
    for r, v, o in ords:
        if o < lo:
            col.flag(r, "data_improvavel", v, f"antes da janela usual (< {lo_d.isoformat()})")
        elif o > hi:
            col.flag(r, "data_improvavel", v, f"depois da janela usual (> {hi_d.isoformat()})")


def analyze_column(ordem: int, nome: str, cells, n_rows: int) -> Coluna:
    col = Coluna(ordem, nome, cells)
    filled = [(r, v) for r, v in cells if not is_empty(v)]
    col.preenchidos = len(filled)
    col.vazios = n_rows - len(filled)
    rest = []
    for r, v in filled:
        if isinstance(v, str):
            t = v.strip().casefold()
            if t in EXCEL_ERRORS:
                col.flag(r, "erro_excel", v, f"erro de fórmula {v.strip()}")
                continue
            if t == "":
                col.flag(r, "nulo_textual", v, "só espaços")
                continue
            if t in NULL_MARKERS:
                col.flag(r, "nulo_textual", v, f"'{short(v.strip(), 20)}' no lugar de vazio")
                continue
        rest.append((r, v))
    col.distintos = len({canon(v) for _, v in filled})
    if not rest:
        col.perfil = "vazia" if not filled else "só nulos"
        col.alertas.append("coluna vazia" if not filled else "coluna só com nulos em texto")
        return col

    fam = collections.Counter(family(v) for _, v in rest)
    dom, dom_n = fam.most_common(1)[0]
    col.conf = dom_n / len(rest)
    if dom == "numero":
        nums = [v for _, v in rest if family(v) == "numero"]
        non_int = sum(1 for v in nums if isinstance(v, float) and not v.is_integer())
        col.tipo = "inteiro" if non_int <= 0.01 * len(nums) else "decimal"
    elif dom == "data":
        dts = [v for _, v in rest if family(v) == "data"]
        non_mid = sum(1 for v in dts if not is_midnight(v))
        col.tipo = "data" if non_mid <= 0.01 * len(dts) else "data_hora"
    else:
        col.tipo = dom

    typed = rest
    if col.conf >= 0.9:
        typed = []
        for r, v in rest:
            f = family(v)
            if f == dom:
                typed.append((r, v))
                continue
            if isinstance(v, str):
                motivo = looks_like(v) or f"texto numa coluna de {TIPO_PT[col.tipo]}"
                t = v.strip()
                if t.casefold() in SENTINEL_WORDS or SENTINEL_RX.fullmatch(t):
                    col.flag(r, "sentinela", v, f"texto de preenchimento '{short(t, 20)}' numa coluna de {TIPO_PT[col.tipo]}")
                    continue
            else:
                motivo = f"{FAMILIA_PT.get(f, f)} numa coluna de {TIPO_PT[col.tipo]}"
            col.flag(r, "tipo_divergente", v, motivo)
    else:
        parts = ", ".join(f"{FAMILIA_PT.get(k, k)} {br_share(c, len(rest))}" for k, c in fam.most_common())
        col.alertas.append(f"tipos misturados ({parts}); regras de tipo não aplicadas")

    if dom == "texto":
        analyze_text(col, [(r, v) for r, v in typed if isinstance(v, str)])
    elif dom == "numero":
        analyze_numeric(col, [(r, v) for r, v in typed if family(v) == "numero"])
    elif dom == "data":
        analyze_dates(col, [(r, v) for r, v in typed if family(v) == "data"])
    elif dom == "booleano":
        col.perfil = "booleano"
    elif dom == "hora":
        col.perfil = "hora"
    if col.perfil == "constante":
        col.alertas.append("valor constante: a coluna não diferencia registros")
    if n_rows and 0 < col.preenchidos < 0.05 * n_rows:
        col.alertas.append(f"quase vazia ({br_share(col.preenchidos, n_rows)} preenchida)")
    return col


# --------------------------------------------------------------------------- regras entre colunas


def conditional_empties(cols, rows, n_rows: int) -> None:
    cats = [c for c in cols if c.tipo in ("texto", "booleano") and 2 <= c.distintos <= 12
            and c.preenchidos >= 0.9 * n_rows]
    cat_vals = {c.ordem: [canon(r[c.ordem - 1]) if not is_empty(r[c.ordem - 1]) else "(vazio)" for _, r in rows]
                for c in cats}
    for c in cols:
        share = c.vazios / n_rows if n_rows else 0
        if not (0.0001 <= share <= 0.999) or c.perfil in ("vazia", "só nulos"):
            continue
        empties = [is_empty(r[c.ordem - 1]) for _, r in rows]
        best = None
        for cat in cats:
            if cat.ordem == c.ordem:
                continue
            tot, emp = collections.Counter(), collections.Counter()
            for e, k in zip(empties, cat_vals[cat.ordem]):
                tot[k] += 1
                if e:
                    emp[k] += 1
            high = [k for k in tot if emp[k] / tot[k] >= 0.9]
            if not high:
                continue
            low = [k for k in tot if emp[k] / tot[k] <= 0.1]
            if not low:
                continue
            score = (sum(emp[k] for k in high) + sum(tot[k] - emp[k] for k in low)) / n_rows
            if best is None or score > best[0]:
                best = (score, cat, tot, emp, set(high), set(low))
        if best and best[0] >= 0.95:
            _, cat, tot, emp, high, low = best
            c.notas.append(f"vazios explicados por '{cat.nome}' (vazia quando {cat.nome} ∈ "
                           + ", ".join(sorted(short(k, 20) for k in high)) + ")")
            keys = cat_vals[cat.ordem]
            for (linha, r), e, k in zip(rows, empties, keys):
                if e and k in low:
                    filled_pct = br_share(tot[k] - emp[k], tot[k])
                    c.flag(linha, "vazio_inesperado", "",
                           f"vazio, mas com {cat.nome} = {short(k, 20)} a coluna vem preenchida em {filled_pct}")
                elif not e and k in high:
                    c.flag(linha, "preenchido_inesperado", r[c.ordem - 1],
                           f"preenchido, mas com {cat.nome} = {short(k, 20)} a coluna vem vazia em {br_share(emp[k], tot[k])}")
        elif share <= 0.02:
            filled_pct = br_share(c.preenchidos, n_rows)
            for (linha, r), e in zip(rows, empties):
                if e:
                    c.flag(linha, "vazio_inesperado", "", f"vazio numa coluna preenchida em {filled_pct} das linhas")


def numeric_extremes(cols, rows) -> None:
    """Numeros extremos. Se uma coluna de categoria (ex.: moeda, unidade) explica a escala dos valores,
    as cercas sao calculadas dentro de cada grupo dessa categoria."""
    pos_of = {linha: i for i, (linha, _) in enumerate(rows)}
    n_rows = len(rows)
    cats = [c for c in cols if c.tipo in ("texto", "booleano") and 2 <= c.distintos <= 30
            and c.preenchidos >= 0.9 * n_rows]
    cat_keys = {c.ordem: [canon(r[c.ordem - 1]).strip() if not is_empty(r[c.ordem - 1]) else "(vazio)"
                          for _, r in rows] for c in cats}
    for col in cols:
        nums = getattr(col, "nums", None)
        if col.perfil != "número" or not nums or len(nums) < 30:
            continue
        n = len(nums)
        neg = sum(1 for _, v in nums if v < 0)
        zero = sum(1 for _, v in nums if v == 0)
        pos = n - neg - zero
        if 0 < neg <= 0.02 * n:
            for r, v in nums:
                if v < 0:
                    col.flag(r, "extremo_numerico", v, "negativo numa coluna quase sem negativos")
        # Escala log quando os valores nao nulos sao positivos (zeros frequentes, ex.: "sem desconto", ficam de fora).
        log = pos >= 30 and pos >= 0.95 * (pos + neg)
        if log:
            if 0 < zero <= 0.02 * n and pos >= 0.95 * n:
                for r, v in nums:
                    if v == 0:
                        col.flag(r, "extremo_numerico", v, "zero numa coluna positiva")
            sample = [(r, math.log10(v), v) for r, v in nums if v > 0]
        else:
            sample = [(r, v, v) for r, v in nums]
        glob = iqr_fences([x for _, x, _ in sample])
        if glob is None:
            continue
        glob_out = sum(1 for _, x, _ in sample if x < glob[0] or x > glob[1])
        # Escolhe a categoria cujas faixas por grupo deixam menos valores fora (escala por moeda, unidade...).
        best = None
        for cat in cats:
            keys = cat_keys[cat.ordem]
            groups = collections.defaultdict(list)
            for r, x, _ in sample:
                groups[keys[pos_of[r]]].append(x)
            big = {k: xs for k, xs in groups.items() if len(xs) >= 30}
            covered = sum(len(xs) for xs in big.values())
            if len(big) < 2 or covered < 0.9 * len(sample):
                continue
            limits = {k: iqr_fences(xs) for k, xs in big.items()}
            out = sum(1 for k, xs in big.items() if limits[k] for x in xs if x < limits[k][0] or x > limits[k][1])
            if best is None or out < best[0]:
                best = (out, cat, limits)
        back = (lambda x: 10 ** x) if log else (lambda x: x)
        if best and best[0] <= 0.5 * glob_out:
            _, cat, limits = best
            big = limits
            col.notas.append(f"faixa usual calculada por {cat.nome} ({len(big)} grupos; grupos com < 30 valores "
                             f"não são avaliados)")
            keys = cat_keys[cat.ordem]
            for r, x, v in sample:
                k = keys[pos_of[r]]
                f = limits.get(k)
                if not f:
                    continue
                if x > f[1]:
                    col.flag(r, "extremo_numerico", v, f"acima do usual para {cat.nome} = {short(k, 15)} "
                                                       f"(> {br_num(back(f[1]))})")
                elif x < f[0]:
                    col.flag(r, "extremo_numerico", v, f"abaixo do usual para {cat.nome} = {short(k, 15)} "
                                                       f"(< {br_num(back(f[0]))})")
        else:
            lo, hi = back(glob[0]), back(glob[1])
            col.notas.append(f"faixa usual: {br_num(lo)} a {br_num(hi)}")
            for r, x, v in sample:
                if x > glob[1]:
                    col.flag(r, "extremo_numerico", v, f"acima do usual (> {br_num(hi)})")
                elif x < glob[0]:
                    col.flag(r, "extremo_numerico", v, f"abaixo do usual (< {br_num(lo)})")


def date_order(cols, rows) -> None:
    dcols = [c for c in cols if c.tipo in ("data", "data_hora")]
    if len(dcols) < 2:
        return

    def as_dt(v):
        if isinstance(v, dt.datetime):
            return v
        if isinstance(v, dt.date):
            return dt.datetime(v.year, v.month, v.day)
        return None

    def comparable(a, b, ca, cb):
        # data x data_hora: compara so o dia para nao acusar horario
        if ca.tipo != cb.tipo:
            return a.date(), b.date()
        return a, b

    vals = {c.ordem: [as_dt(r[c.ordem - 1]) for _, r in rows] for c in dcols}
    rules = []
    for a in dcols:
        for b in dcols:
            if a is b:
                continue
            n = le = ge = 0
            for x, y in zip(vals[a.ordem], vals[b.ordem]):
                if x is None or y is None:
                    continue
                x, y = comparable(x, y, a, b)
                n += 1
                le += x <= y
                ge += x >= y
            if n >= 30 and le / n >= 0.98 and ge / n < 0.98 and le < n:
                rules.append((a, b, le / n))
    if not rules:
        return
    for i, (linha, _) in enumerate(rows):
        viol = []
        for a, b, _ in rules:
            x, y = vals[a.ordem][i], vals[b.ordem][i]
            if x is None or y is None:
                continue
            x, y = comparable(x, y, a, b)
            if x > y:
                viol.append((a, b))
        if not viol:
            continue
        involve = collections.Counter()
        for a, b in viol:
            involve[a.ordem] += 1
            involve[b.ordem] += 1
        top = max(involve.values())
        for a, b in viol:
            target, other = (b, a) if involve[b.ordem] == top else ((a, b) if involve[a.ordem] == top else (None, None))
            if target is None:
                continue
            v = rows[i][1][target.ordem - 1]
            motivo = f"anterior a {a.nome}" if target is b else f"posterior a {b.nome}"
            target.flag(linha, "ordem_datas", v, motivo)
    for a, b, share in rules:
        a.notas.append(f"{a.nome} ≤ {b.nome} em {br_share(round(share * 10000), 10000)} das linhas")


def duplicate_rows(cols, rows):
    # Desconsidera so os identificadores tecnicos (100% unicos e com nome de chave, ex.: registro_id). Outras
    # colunas unicas (nome, endereco) continuam na comparacao: sem elas, cadastros pequenos viram "repetidos".
    unique_cols = [c.ordem - 1 for c in cols if c.preenchidos == len(rows) and c.distintos == len(rows)
                   and KEY_NAME_RX.search(c.nome)]
    keep = [i for i in range(len(cols)) if i not in set(unique_cols)]
    if not keep:
        return [], []
    seen, out = {}, []
    for linha, r in rows:
        key = tuple(canon(r[i]) for i in keep)
        if key in seen:
            out.append([linha, seen[key]])
        else:
            seen[key] = linha
    return out, [cols[i].nome for i in unique_cols]


# --------------------------------------------------------------------------- scan


def column_json(c: Coluna) -> dict:
    by_rule = collections.defaultdict(list)
    for linha, (regra, valor, motivo) in sorted(c.flags.items()):
        by_rule[regra].append((linha, valor, motivo))
    achados = []
    for regra in sorted(by_rule, key=lambda k: REGRAS[k]["prioridade"]):
        occ = by_rule[regra]
        motivos = []
        idx = {}
        rows_out = []
        for linha, valor, motivo in occ:
            if motivo not in idx:
                idx[motivo] = len(motivos)
                motivos.append(motivo)
            rows_out.append([linha, valor, idx[motivo]])
        achados.append({"regra": regra, "motivos": motivos, "ocorrencias": rows_out})
    return {
        "ordem": c.ordem,
        "nome": c.nome,
        "letra": get_column_letter(c.ordem),
        "tipo": c.tipo,
        "perfil": c.perfil,
        "confianca_tipo": round(c.conf, 4),
        "preenchidos": c.preenchidos,
        "vazios": c.vazios,
        "distintos": c.distintos,
        "alertas": c.alertas,
        "notas": c.notas,
        "achados": achados,
    }


def cmd_list(args) -> None:
    path = Path(args.xlsx)
    wb = open_workbook(path)
    try:
        print(f"{path.name}: {len(wb.sheetnames)} abas")
        for ws in wb.worksheets:
            print(f"- {ws.title}  ({ws.max_row or '?'} linhas x {ws.max_column or '?'} colunas, incluindo cabecalho)")
    finally:
        wb.close()


def cmd_scan(args) -> None:
    path = Path(args.xlsx)
    data = read_sheet(path, args.aba, args.header_row)
    rows = data["rows"]
    n_rows = len(rows)
    if not n_rows:
        die(f"a aba '{data['sheet']}' nao tem linhas de dados abaixo do cabecalho {args.header_row}.")
    cols = []
    for i, name in enumerate(data["header"]):
        cells = [(er, r[i]) for er, r in rows]
        cols.append(analyze_column(i + 1, name, cells, n_rows))
    conditional_empties(cols, rows, n_rows)
    numeric_extremes(cols, rows)
    date_order(cols, rows)
    dups, dup_ignored = duplicate_rows(cols, rows)

    health = {
        "versao": VERSAO,
        "arquivo": path.as_posix(),
        "aba": data["sheet"],
        "linha_cabecalho": args.header_row,
        "linhas": n_rows,
        "primeira_linha": rows[0][0],
        "ultima_linha": rows[-1][0],
        "linhas_vazias_ignoradas": data["empty_rows"],
        "colunas_total": len(cols),
        "gerado_em": now_iso(),
        "avisos": data["avisos"],
        "colunas": [column_json(c) for c in cols],
        "linhas_duplicadas": {"colunas_desconsideradas": dup_ignored, "ocorrencias": dups},
    }
    out = Path(args.out) if args.out else default_out(path)
    hp = out / "_work" / f"{safe_name(data['sheet'])}.health.json"
    save_json(hp, health)
    summary = summarize(health, {})
    print_summary(health, summary, detalhe=True)
    print()
    print(f"Evidência: {hp}")


# --------------------------------------------------------------------------- consolidacao (scan e render)


def ignore_matcher(revisao: dict):
    rules = []
    for item in revisao.get("ignorar", []) or []:
        regra = item.get("regra")
        if regra and regra not in REGRAS and regra != REGRA_LINHA["codigo"]:
            die(f"revisao: regra desconhecida '{regra}'. Regras: " + ", ".join(list(REGRAS) + [REGRA_LINHA["codigo"]]))
        if not item.get("motivo"):
            die(f"revisao: item de 'ignorar' sem 'motivo': {item}")
        rules.append(item)

    def match(coluna: str, regra: str, valor=None, motivo=None) -> int:
        """Indice do primeiro item de 'ignorar' que cobre a ocorrencia, ou -1."""
        for i, it in enumerate(rules):
            if it.get("coluna", "*") not in ("*", coluna):
                continue
            if it.get("regra", "*") not in ("*", regra):
                continue
            if "valor" in it and (valor is None or it["valor"] != valor):
                continue
            if "motivo_contem" in it and (motivo is None or it["motivo_contem"] not in motivo):
                continue
            return i
        return -1

    return rules, match


def summarize(health: dict, revisao: dict) -> dict:
    rules, match = ignore_matcher(revisao)
    known = {c["nome"] for c in health["colunas"]} | {"*"}
    for it in rules:
        if it.get("coluna", "*") not in known:
            die(f"revisao: coluna '{it.get('coluna')}' nao existe na aba.")
    n_rows = health["linhas"]
    row_flags = collections.defaultdict(list)  # linha -> [(coluna, regra, valor, motivo)]
    cat_cells = collections.Counter()
    ignored = collections.Counter()
    cols_out = []
    cells_flagged = cells_flagged_empty = 0
    for c in health["colunas"]:
        achados = []
        col_cells = 0
        col_cat = collections.Counter()
        for a in c["achados"]:
            regra = a["regra"]
            kept = []
            for linha, valor, mi in a["ocorrencias"]:
                hit = match(c["nome"], regra, valor, a["motivos"][mi])
                if hit >= 0:
                    ignored[hit] += 1
                    continue
                kept.append((linha, valor, a["motivos"][mi]))
            if not kept:
                continue
            motivos = collections.Counter(m for _, _, m in kept)
            exemplos = collections.Counter(v for _, v, _ in kept)
            achados.append({
                "regra": regra,
                "n": len(kept),
                "motivos": motivos.most_common(4),
                "motivos_total": len(motivos),
                "exemplos": exemplos.most_common(5),
                "distintos": len(exemplos),
                "linhas": [k[0] for k in kept[:8]],
            })
            for linha, valor, motivo in kept:
                row_flags[linha].append((c["nome"], regra, valor, motivo))
            col_cells += len(kept)
            col_cat[REGRAS[regra]["categoria"]] += len(kept)
            if regra == "vazio_inesperado":
                cells_flagged_empty += len(kept)
        cells_flagged += col_cells
        cat_cells.update(col_cat)
        achados.sort(key=lambda x: (-x["n"], REGRAS[x["regra"]]["prioridade"]))
        cols_out.append({**{k: c[k] for k in ("ordem", "nome", "letra", "tipo", "perfil", "preenchidos",
                                               "vazios", "distintos", "alertas", "notas", "confianca_tipo")},
                         "celulas": col_cells, "por_categoria": dict(col_cat), "achados": achados})

    dups = []
    hit = match("*", REGRA_LINHA["codigo"])
    if hit < 0:
        dups = health["linhas_duplicadas"]["ocorrencias"]
    else:
        ignored[hit] += len(health["linhas_duplicadas"]["ocorrencias"])
    dup_of = {linha: orig for linha, orig in dups}

    row_count = collections.Counter({linha: len(v) for linha, v in row_flags.items()})
    for linha in dup_of:
        row_count[linha] += 1
    strange = len(row_count)
    one = sum(1 for n in row_count.values() if n == 1)
    multi = strange - one
    filled_total = sum(c["preenchidos"] for c in health["colunas"])
    empty_total = sum(c["vazios"] for c in health["colunas"])
    bands = collections.Counter()
    for c in cols_out:
        share = c["celulas"] / n_rows if n_rows else 0
        if c["celulas"] == 0:
            bands["sem"] += 1
        elif share <= 0.01:
            bands["ate1"] += 1
        elif share <= 0.05:
            bands["ate5"] += 1
        else:
            bands["acima5"] += 1
    top_rows = sorted(row_count.items(), key=lambda kv: (-kv[1], kv[0]))[:20]
    top = []
    for linha, n in top_rows:
        top.append({"linha": linha, "n": n, "celulas": row_flags.get(linha, []), "duplicada_de": dup_of.get(linha)})
    dist = collections.Counter(min(n, 5) for n in row_count.values())
    return {
        "linhas": n_rows,
        "estranhos": strange,
        "com_1": one,
        "com_2mais": multi,
        "limpos": n_rows - strange,
        "celulas_total": n_rows * health["colunas_total"],
        "celulas_suspeitas": cells_flagged,
        "celulas_suspeitas_vazias": cells_flagged_empty,
        "preenchidas": filled_total,
        "vazias": empty_total,
        "por_categoria": {k: cat_cells.get(k, 0) for k, _ in CATEGORIAS},
        "colunas": cols_out,
        "faixas_colunas": {k: bands.get(k, 0) for k in ("sem", "ate1", "ate5", "acima5")},
        "duplicadas": len(dups),
        "top_registros": top,
        "distribuicao": {str(k): dist.get(k, 0) for k in range(1, 6)},
        "ignorados": [{**it, "celulas": ignored.get(i, 0)} for i, it in enumerate(rules)],
    }


def status_of(s: dict):
    share = s["estranhos"] / s["linhas"] if s["linhas"] else 0
    if share < 0.05:
        return "good", "✓", "Saudável", "menos de 5% dos registros com suspeita"
    if share < 0.20:
        return "warning", "!", "Atenção", "entre 5% e 20% dos registros com suspeita"
    return "critical", "✕", "Crítica", "20% ou mais dos registros com suspeita"


def print_summary(health: dict, s: dict, detalhe: bool) -> None:
    n = s["linhas"]
    print(f"Aba '{health['aba']}': {br_int(n)} registros x {health['colunas_total']} colunas "
          f"(linhas {health['primeira_linha']}–{health['ultima_linha']} do Excel; "
          f"{health['linhas_vazias_ignoradas']} linhas vazias ignoradas).")
    for a in health["avisos"]:
        print(f"AVISO: {a}")
    _, _, label, _ = status_of(s)
    print(f"Registros que parecem estranhos: {br_int(s['estranhos'])} ({br_share(s['estranhos'], n)}) -> {label}"
          f" | 1 suspeita: {br_int(s['com_1'])} | 2+: {br_int(s['com_2mais'])}"
          f" | registros repetidos: {br_int(s['duplicadas'])}")
    print(f"Células suspeitas: {br_int(s['celulas_suspeitas'])} de {br_int(s['celulas_total'])} "
          f"({br_share(s['celulas_suspeitas'], s['celulas_total'])})")
    print("Por categoria: " + " | ".join(f"{CATEGORIA_ROTULO[k]}: {br_int(v)}" for k, v in s["por_categoria"].items()))
    afetadas = sum(1 for c in s["colunas"] if c["celulas"])
    print(f"Colunas com suspeita: {afetadas} de {health['colunas_total']}")
    if s["ignorados"]:
        print("Ignorado pela revisão: " + "; ".join(
            f"{i.get('coluna', '*')}/{i.get('regra', '*')}"
            + (f"={json.dumps(i['valor'], ensure_ascii=False)}" if "valor" in i else "")
            + (f"~'{i['motivo_contem']}'" if "motivo_contem" in i else "")
            + f": {br_int(i['celulas'])}" for i in s["ignorados"]))
        for i in s["ignorados"]:
            if not i["celulas"]:
                print(f"AVISO: o item de 'ignorar' {i} não cobriu nenhuma ocorrência; confira coluna, regra e valor.")
    print()
    cols = sorted(s["colunas"], key=lambda c: (-c["celulas"], c["ordem"]))
    for c in cols:
        if not c["celulas"] and not c["alertas"]:
            continue
        head = (f"{c['ordem']:>3} {short(c['nome'], 30):<30} {c['tipo']:<9} {short(c['perfil'], 12):<12} "
                f"{br_int(c['celulas']):>7} ({br_share(c['celulas'], n)})")
        print(head + ("  ALERTA: " + "; ".join(c["alertas"]) if c["alertas"] else ""))
        if not detalhe:
            continue
        for a in c["achados"]:
            ex = ", ".join(f"{json.dumps(v, ensure_ascii=False)}×{k}" for v, k in a["exemplos"][:3])
            mot = "; ".join(f"{m} ×{k}" for m, k in a["motivos"][:2])
            print(f"      - {a['regra']}: {br_int(a['n'])} | {short(mot, 110)} | ex: {short(ex, 110)}")
        for nota in c["notas"]:
            print(f"      · {short(nota, 140)}")


# --------------------------------------------------------------------------- render


def esc(s) -> str:
    return html.escape(str(s), quote=True)


def show_value(v: str) -> str:
    """Valor para exibicao: torna visiveis espacos nas pontas e caracteres invisiveis."""
    if v == "":
        return '<span class="v-empty">(vazio)</span>'
    out = esc(v)
    out = (out.replace(" ", '<span class="inv" title="NBSP">⍽</span>')
           .replace("\t", '<span class="inv" title="tabulação">⇥</span>')
           .replace("\n", '<span class="inv" title="quebra de linha">↵</span>')
           .replace("\r", "")
           .replace("​", '<span class="inv" title="largura zero">◌</span>')
           .replace("﻿", '<span class="inv" title="BOM">◌</span>'))
    lead = len(v) - len(v.lstrip(" "))
    trail = len(v) - len(v.rstrip(" "))
    if lead or trail:
        core = out.strip(" ")
        out = '<span class="sp">·</span>' * lead + core + '<span class="sp">·</span>' * trail
    return out


def donut_svg(parts, center_value: str, center_label: str, aria: str, size: int = 168) -> str:
    """parts: [(rotulo, valor, var_css, detalhe)]. Aneis com 2px de folga entre segmentos."""
    total = sum(p[1] for p in parts)
    r_out, r_in = size / 2 - 2, size / 2 - 2 - 22
    cx = cy = size / 2
    gap_px = 2.0
    segs = []
    nonzero = [p for p in parts if p[1] > 0]
    if total <= 0:
        segs.append(f'<circle cx="{cx}" cy="{cy}" r="{(r_out + r_in) / 2:.2f}" fill="none" '
                    f'stroke="var(--grid)" stroke-width="{r_out - r_in:.2f}"/>')
    elif len(nonzero) == 1:
        p = nonzero[0]
        tip = f"{p[0]}|{p[3]}"
        segs.append(f'<circle class="seg" tabindex="0" data-tip="{esc(tip)}" aria-label="{esc(p[0] + ": " + p[3])}" '
                    f'cx="{cx}" cy="{cy}" r="{(r_out + r_in) / 2:.2f}" fill="none" stroke="var({p[2]})" '
                    f'stroke-width="{r_out - r_in:.2f}"/>')
    else:
        start = -math.pi / 2
        for label, value, var, detail in parts:
            if value <= 0:
                continue
            sweep = 2 * math.pi * value / total
            g_out, g_in = gap_px / 2 / r_out, gap_px / 2 / r_in
            a0o, a1o = start + g_out, start + sweep - g_out
            a0i, a1i = start + g_in, start + sweep - g_in
            if a1i <= a0i:  # fatia menor que a folga: desenha um traco minimo
                mid = start + sweep / 2
                a0o = a0i = mid - 0.004
                a1o = a1i = mid + 0.004
            large = 1 if (a1o - a0o) > math.pi else 0
            pts = [
                (cx + r_out * math.cos(a0o), cy + r_out * math.sin(a0o)),
                (cx + r_out * math.cos(a1o), cy + r_out * math.sin(a1o)),
                (cx + r_in * math.cos(a1i), cy + r_in * math.sin(a1i)),
                (cx + r_in * math.cos(a0i), cy + r_in * math.sin(a0i)),
            ]
            d = (f"M{pts[0][0]:.2f},{pts[0][1]:.2f} A{r_out:.2f},{r_out:.2f} 0 {large} 1 {pts[1][0]:.2f},{pts[1][1]:.2f} "
                 f"L{pts[2][0]:.2f},{pts[2][1]:.2f} A{r_in:.2f},{r_in:.2f} 0 {large} 0 {pts[3][0]:.2f},{pts[3][1]:.2f} Z")
            tip = f"{label}|{detail}"
            segs.append(f'<path class="seg" tabindex="0" d="{d}" fill="var({var})" data-tip="{esc(tip)}" '
                        f'aria-label="{esc(label + ": " + detail)}"/>')
            start += sweep
    return (f'<svg class="donut" viewBox="0 0 {size} {size}" width="{size}" height="{size}" role="img" '
            f'aria-label="{esc(aria)}">{"".join(segs)}'
            f'<text x="{cx}" y="{cy - 2}" text-anchor="middle" class="d-val">{esc(center_value)}</text>'
            f'<text x="{cx}" y="{cy + 17}" text-anchor="middle" class="d-lab">{esc(center_label)}</text></svg>')


def legend_html(parts, total, icons=None) -> str:
    rows = []
    for i, (label, value, var, _detail) in enumerate(parts):
        icon = f'<span class="st-icon" aria-hidden="true">{icons[i]}</span>' if icons else ""
        rows.append(f'<li><span class="sw" style="background:var({var})"></span>{icon}'
                    f'<span class="lg-l">{esc(label)}</span>'
                    f'<span class="lg-v">{br_int(value)}</span><span class="lg-p">{br_share(value, total)}</span></li>')
    return f'<ul class="legend{" ic" if icons else ""}">' + "".join(rows) + "</ul>"


def table_view(parts, total, head: str) -> str:
    body = "".join(f"<tr><td>{esc(p[0])}</td><td class='num'>{br_int(p[1])}</td>"
                   f"<td class='num'>{br_share(p[1], total)}</td></tr>" for p in parts)
    return (f'<details class="tv"><summary>Ver tabela</summary><table><thead><tr><th>{esc(head)}</th>'
            f'<th class="num">Quantidade</th><th class="num">%</th></tr></thead><tbody>{body}'
            f"<tr class='tot'><td>Total</td><td class='num'>{br_int(total)}</td><td class='num'>100%</td></tr>"
            f"</tbody></table></details>")


def donut_card(title: str, sub: str, parts, center_value, center_label, head, icons=None) -> str:
    total = sum(p[1] for p in parts)
    aria = f"{title}: " + "; ".join(f"{p[0]} {br_int(p[1])} ({br_share(p[1], total)})" for p in parts)
    return (f'<section class="card donut-card"><h3>{esc(title)}</h3><p class="sub">{esc(sub)}</p>'
            f'<div class="donut-wrap">{donut_svg(parts, center_value, center_label, aria)}'
            f'{legend_html(parts, total, icons)}</div>{table_view(parts, total, head)}</section>')


CSS = r"""
:root{color-scheme:light;--page:#f9f9f9;--surface:#ffffff;--ink:#191919;--ink2:#666666;--grid:#e7e7e7;
--axis:#c2c2c2;--border:rgba(11,11,11,.10);--chip:#f1f1f1;
--c1:#257de0;--c2:#f47230;--c3:#00b894;--c4:#6a4ce2;--c5:#f2a600;--c6:#ee7fac;
--good:#0aac23;--warning:#fbb315;--serious:#f18a59;--critical:#dc3c3d;--neutral:#c2c2c2;--okink:#006c10}
@media (prefers-color-scheme:dark){:root:where(:not([data-theme="light"])){color-scheme:dark;--page:#0b0b0b;
--surface:#191919;--ink:#efefef;--ink2:#9c9c9c;--grid:#303030;--axis:#474747;--border:rgba(255,255,255,.10);
--chip:#262626;--c1:#338ced;--c2:#e76624;--c3:#00a888;--c4:#9887ef;--c5:#d28e05;--c6:#e24d8b;--neutral:#474747;
--okink:#53c556}}
:root[data-theme="dark"]{color-scheme:dark;--page:#0b0b0b;--surface:#191919;--ink:#efefef;--ink2:#9c9c9c;
--grid:#303030;--axis:#474747;--border:rgba(255,255,255,.10);--chip:#262626;--c1:#338ced;--c2:#e76624;
--c3:#00a888;--c4:#9887ef;--c5:#d28e05;--c6:#e24d8b;--neutral:#474747;--okink:#53c556}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--ink);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1240px;margin:0 auto;padding:28px 24px 48px}
h1{font-size:24px;margin:0 0 4px;font-weight:650}
h2{font-size:18px;margin:36px 0 4px;font-weight:650}
h3{font-size:15px;margin:0;font-weight:600}
.sub{color:var(--ink2);margin:2px 0 12px;font-size:13px}
.meta{color:var(--ink2);font-size:13px;display:flex;flex-wrap:wrap;gap:6px 18px;margin-top:6px}
.top{display:flex;justify-content:space-between;align-items:flex-start;gap:16px}
.theme{border:1px solid var(--border);background:var(--surface);color:var(--ink);border-radius:8px;
padding:6px 10px;font:inherit;font-size:13px;cursor:pointer}
.card{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:18px}
.hero{display:grid;grid-template-columns:minmax(260px,1.1fr) 2fr;gap:16px;margin-top:20px}
.hero-main .big{font-size:52px;font-weight:650;line-height:1.05;margin:6px 0 2px}
.hero-main .of{color:var(--ink2)}
.badge{display:inline-flex;align-items:center;gap:6px;border-radius:999px;padding:3px 10px 3px 4px;
font-weight:600;font-size:13px;background:var(--chip)}
.badge .dot{width:20px;height:20px;border-radius:50%;display:inline-grid;place-items:center;color:#fff;font-size:12px}
.badge.good .dot{background:var(--good)}.badge.warning .dot{background:var(--warning);color:#0b0b0b}
.badge.critical .dot{background:var(--critical)}
.tiles{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}
.tile{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:14px 16px}
.tile .l{color:var(--ink2);font-size:13px}.tile .v{font-size:26px;font-weight:600;margin-top:2px}
.tile .d{color:var(--ink2);font-size:12px}
.reading{margin-top:16px}.reading p{margin:0 0 8px}.reading ul{margin:6px 0 0;padding-left:18px}
.reading li{margin:3px 0}
.grid4{display:grid;grid-template-columns:repeat(4,1fr);gap:16px;margin-top:12px}
.donut-wrap{display:flex;flex-direction:column;align-items:center;gap:12px}
.donut .seg{cursor:default;outline:none;transition:opacity .12s}
.donut:hover .seg{opacity:.55}.donut .seg:hover,.donut .seg:focus{opacity:1}
.d-val{font-size:22px;font-weight:650;fill:var(--ink)}.d-lab{font-size:12px;fill:var(--ink2)}
.legend{list-style:none;margin:0;padding:0;width:100%;font-size:13px}
.legend li{display:grid;grid-template-columns:12px 1fr auto 52px;align-items:center;gap:6px;padding:2px 0}
.legend.ic li{grid-template-columns:12px 12px 1fr auto 52px}
.sw{width:12px;height:12px;border-radius:3px}
.st-icon{font-size:11px;font-weight:700;color:var(--ink2);width:12px;text-align:center}
.lg-v{font-variant-numeric:tabular-nums;text-align:right}.lg-p{color:var(--ink2);text-align:right;font-variant-numeric:tabular-nums}
details.tv{margin-top:10px;font-size:13px}details.tv summary{cursor:pointer;color:var(--ink2)}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--grid);vertical-align:top}
th{color:var(--ink2);font-weight:600}
.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
tr.tot td{font-weight:600}
.rank{margin-top:12px}
.rank-row{display:grid;grid-template-columns:minmax(150px,230px) 1fr 120px;align-items:center;gap:12px;padding:5px 0}
.rank-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rank-name a{color:var(--ink);text-decoration:none}.rank-name a:hover{text-decoration:underline}
.rank-name .lt{color:var(--ink2);font-size:12px;margin-left:4px}
.track{position:relative;height:14px}
.bar{display:flex;height:14px;gap:2px;border-radius:0 4px 4px 0;overflow:visible}
.bar span{height:100%;min-width:2px;cursor:default;outline:none}
.bar span:last-child{border-radius:0 4px 4px 0}
.bar span:hover,.bar span:focus{filter:brightness(1.12)}
.rank-val{font-variant-numeric:tabular-nums;color:var(--ink2);font-size:13px}
.rank-val b{color:var(--ink);font-weight:600}
.cat-legend{display:flex;flex-wrap:wrap;gap:6px 16px;font-size:13px;margin:8px 0 4px}
.cat-legend span{display:inline-flex;align-items:center;gap:6px}
.filters{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}
.filters button{border:1px solid var(--border);background:var(--surface);color:var(--ink);border-radius:999px;
padding:5px 12px;font:inherit;font-size:13px;cursor:pointer;display:inline-flex;align-items:center;gap:6px}
.filters button[aria-pressed="true"]{background:var(--ink);color:var(--surface)}
.cards{display:grid;grid-template-columns:repeat(2,1fr);gap:14px;align-items:start}
.colcard{scroll-margin-top:16px}
.colcard header{display:flex;justify-content:space-between;gap:12px;align-items:baseline}
.colcard .pct{font-size:22px;font-weight:650;white-space:nowrap}
.colcard .info{color:var(--ink2);font-size:12px;margin-top:2px}
.meter{height:8px;border-radius:999px;background:var(--grid);margin:8px 0 10px;overflow:hidden;display:flex;gap:2px}
.meter span{height:100%}
.chip{display:inline-block;background:var(--chip);border-radius:6px;padding:1px 6px;font-size:12px;color:var(--ink2)}
.find{border-top:1px solid var(--grid);padding:9px 0 4px}
.find .h{display:flex;justify-content:space-between;gap:8px;align-items:baseline}
.find .h .n{font-variant-numeric:tabular-nums;white-space:nowrap;color:var(--ink2);font-size:13px}
.find .h .n b{color:var(--ink)}
.find .t{display:inline-flex;align-items:center;gap:6px;font-weight:600}
.find .why{color:var(--ink2);font-size:13px;margin:2px 0 4px}
.find .why li{margin:1px 0}
.find ul{margin:0;padding-left:16px}
.ex{display:flex;flex-wrap:wrap;gap:4px 6px;margin-top:4px}
code,.ex code{font:12px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;background:var(--chip);border-radius:5px;
padding:1px 5px;white-space:pre;color:var(--ink)}
.ex .k{color:var(--ink2);font-size:12px;margin-left:2px}
.sp,.inv{color:var(--critical);font-weight:700}.v-empty{color:var(--ink2);font-style:italic}
.note{font-size:13px;margin-top:8px;padding:8px 10px;border-radius:8px;background:var(--chip)}
.note b{font-weight:600}
.alerts li{margin:4px 0}
.more{margin-top:12px}
.hidden{display:none!important}
.tip{position:fixed;pointer-events:none;z-index:10;background:var(--surface);color:var(--ink);border:1px solid var(--border);
box-shadow:0 4px 18px rgba(0,0,0,.14);border-radius:8px;padding:8px 10px;font-size:13px;max-width:320px;opacity:0;
transition:opacity .08s}
.tip .tv{font-weight:650;font-size:15px}.tip .tl{color:var(--ink2)}
.foot{color:var(--ink2);font-size:12px;margin-top:36px;border-top:1px solid var(--grid);padding-top:12px}
@media (max-width:1000px){.grid4{grid-template-columns:repeat(2,1fr)}.hero{grid-template-columns:1fr}
.cards{grid-template-columns:1fr}.tiles{grid-template-columns:repeat(2,1fr)}}
@media (max-width:620px){.grid4{grid-template-columns:1fr}.rank-row{grid-template-columns:1fr;gap:4px}}
@media print{.theme,.filters,details.tv summary{display:none}.card{break-inside:avoid}}
"""

JS = r"""
(function(){
  var tip=document.createElement('div');tip.className='tip';tip.setAttribute('role','status');document.body.appendChild(tip);
  function show(el,x,y){var parts=(el.getAttribute('data-tip')||'').split('|');tip.textContent='';
    var v=document.createElement('div');v.className='tv';v.textContent=parts[1]||'';
    var l=document.createElement('div');l.className='tl';l.textContent=parts[0]||'';
    tip.appendChild(v);tip.appendChild(l);tip.style.opacity='1';place(x,y);}
  function place(x,y){var w=tip.offsetWidth,h=tip.offsetHeight;var nx=x+14,ny=y+14;
    if(nx+w>innerWidth-8)nx=x-w-14;if(ny+h>innerHeight-8)ny=y-h-14;tip.style.left=nx+'px';tip.style.top=ny+'px';}
  function hide(){tip.style.opacity='0';}
  document.querySelectorAll('[data-tip]').forEach(function(el){
    el.addEventListener('pointermove',function(e){show(el,e.clientX,e.clientY);});
    el.addEventListener('pointerleave',hide);
    el.addEventListener('focus',function(){var r=el.getBoundingClientRect();show(el,r.left+r.width/2,r.top+r.height/2);});
    el.addEventListener('blur',hide);});
  var root=document.documentElement,btn=document.getElementById('theme');
  if(btn){btn.addEventListener('click',function(){var dark=root.getAttribute('data-theme')==='dark'||
    (!root.getAttribute('data-theme')&&matchMedia('(prefers-color-scheme: dark)').matches);
    root.setAttribute('data-theme',dark?'light':'dark');});}
  var cards=[].slice.call(document.querySelectorAll('.colcard'));var limit=10;var expanded=false;
  var moreBtn=document.getElementById('more');var active='todas';
  function apply(){var shown=0;cards.forEach(function(c){var cats=(c.getAttribute('data-cats')||'').split(' ');
    var ok=active==='todas'||cats.indexOf(active)>=0;if(ok)shown++;
    c.classList.toggle('hidden',!ok||(!expanded&&shown>limit));});
    var total=cards.filter(function(c){var cats=(c.getAttribute('data-cats')||'').split(' ');
      return active==='todas'||cats.indexOf(active)>=0;}).length;
    if(moreBtn){moreBtn.classList.toggle('hidden',total<=limit);
      moreBtn.textContent=expanded?'Mostrar só as 10 primeiras':'Mostrar todas ('+total+')';}}
  document.querySelectorAll('.filters button').forEach(function(b){b.addEventListener('click',function(){
    active=b.getAttribute('data-cat');document.querySelectorAll('.filters button').forEach(function(o){
      o.setAttribute('aria-pressed',o===b?'true':'false');});apply();});});
  if(moreBtn){moreBtn.addEventListener('click',function(){expanded=!expanded;apply();});}
  document.querySelectorAll('a[href^="#col-"]').forEach(function(a){a.addEventListener('click',function(){
    var t=document.querySelector(a.getAttribute('href'));if(t&&t.classList.contains('hidden')){expanded=true;
      active='todas';document.querySelectorAll('.filters button').forEach(function(o){
      o.setAttribute('aria-pressed',o.getAttribute('data-cat')==='todas'?'true':'false');});apply();}});});
  apply();
})();
"""

CAT_VAR = {k: f"--c{i + 1}" for i, (k, _) in enumerate(CATEGORIAS)}


def render_html(health: dict, s: dict, rev: dict) -> str:
    n = s["linhas"]
    st_key, st_icon, st_label, st_rule = status_of(s)
    title = f"Saúde da base · {health['aba']}"
    afetadas = sum(1 for c in s["colunas"] if c["celulas"])
    h = []
    h.append("<!DOCTYPE html><html lang='pt-BR'><head><meta charset='utf-8'>"
             "<meta name='viewport' content='width=device-width,initial-scale=1'>"
             f"<title>{esc(title)}</title><style>{CSS}</style></head><body><main>")
    # cabecalho
    h.append(f"<div class='top'><div><h1>{esc(title)}</h1><div class='meta'>"
             f"<span>Arquivo: <code>{esc(health['arquivo'])}</code></span>"
             f"<span>{br_int(n)} registros × {health['colunas_total']} colunas</span>"
             f"<span>Linhas {health['primeira_linha']}–{health['ultima_linha']} do Excel</span>"
             f"<span>Analisado em {esc(health['gerado_em'])}</span></div></div>"
             "<button class='theme' id='theme' type='button'>Alternar tema</button></div>")
    # hero + tiles
    cells_ok_fill = s["preenchidas"] - (s["celulas_suspeitas"] - s["celulas_suspeitas_vazias"])
    h.append("<div class='hero'><section class='card hero-main'>"
             f"<span class='badge {st_key}'><span class='dot' aria-hidden='true'>{st_icon}</span>"
             f"Saúde {esc(st_label.lower())}</span>"
             f"<div class='big'>{br_share(s['estranhos'], n)}</div>"
             f"<div><b>{br_int(s['estranhos'])}</b> <span class='of'>de {br_int(n)} registros parecem estranhos</span></div>"
             f"<p class='sub'>Registro estranho = linha com ao menos 1 célula suspeita ou repetida. "
             f"Critério da faixa: {esc(st_rule)}.</p></section><div class='tiles'>")
    tiles = [
        ("Registros sem suspeita", br_int(s["limpos"]), br_share(s["limpos"], n) + " da base"),
        ("Células suspeitas", br_int(s["celulas_suspeitas"]),
         br_share(s["celulas_suspeitas"], s["celulas_total"]) + " de " + br_int(s["celulas_total"]) + " células"),
        ("Colunas com suspeita", f"{afetadas} de {health['colunas_total']}",
         f"{s['faixas_colunas']['acima5']} acima de 5% das linhas"),
        ("Registros repetidos", br_int(s["duplicadas"]), "linhas idênticas a uma anterior"),
    ]
    for l, v, d in tiles:
        h.append(f"<div class='tile'><div class='l'>{esc(l)}</div><div class='v'>{v}</div><div class='d'>{esc(d)}</div></div>")
    h.append("</div></div>")
    # leitura do Claude
    if rev.get("resumo") or rev.get("achados"):
        h.append("<section class='card reading'><h3>Leitura da base</h3>")
        if rev.get("resumo"):
            h.append(f"<p>{esc(rev['resumo'])}</p>")
        if rev.get("achados"):
            h.append("<ul>" + "".join(f"<li>{esc(a)}</li>" for a in rev["achados"]) + "</ul>")
        h.append("</section>")

    # roscas
    h.append("<h2>Visão geral</h2><p class='sub'>Passe o mouse ou use Tab nos segmentos para ver os valores; "
             "cada gráfico tem a tabela correspondente.</p><div class='grid4'>")
    p_reg = [("Sem suspeita", s["limpos"], "--good", ""), ("1 suspeita", s["com_1"], "--warning", ""),
             ("2 ou mais suspeitas", s["com_2mais"], "--serious", "")]
    p_reg = [(a, b, c, f"{br_int(b)} registros ({br_share(b, n)})") for a, b, c, _ in p_reg]
    h.append(donut_card("Registros", "Quantas linhas têm alguma suspeita", p_reg,
                        br_share(s["estranhos"], n), "estranhos", "Registros", icons=["✓", "!", "▲"]))
    tot_cells = s["celulas_total"]
    vazias_ok = s["vazias"] - s["celulas_suspeitas_vazias"]
    p_cel = [("Preenchidas sem suspeita", cells_ok_fill, "--good"),
             ("Suspeitas", s["celulas_suspeitas"], "--serious"),
             ("Vazias sem suspeita", vazias_ok, "--neutral")]
    p_cel = [(a, b, c, f"{br_int(b)} células ({br_share(b, tot_cells)})") for a, b, c in p_cel]
    h.append(donut_card("Células", "Todas as células da aba (registros × colunas)", p_cel,
                        br_share(s["celulas_suspeitas"], tot_cells), "suspeitas", "Células", icons=["✓", "▲", "○"]))
    tot_cat = sum(s["por_categoria"].values())
    p_cat = [(CATEGORIA_ROTULO[k], v, CAT_VAR[k], f"{br_int(v)} células ({br_share(v, tot_cat)})")
             for k, v in s["por_categoria"].items()]
    h.append(donut_card("Tipo de problema", "Células suspeitas por categoria (1 regra por célula)", p_cat,
                        br_int(tot_cat), "células", "Categoria"))
    fb = s["faixas_colunas"]
    ncols = health["colunas_total"]
    p_col = [("Sem suspeita", fb["sem"], "--good"), ("Até 1% das linhas", fb["ate1"], "--warning"),
             ("De 1% a 5%", fb["ate5"], "--serious"), ("Acima de 5%", fb["acima5"], "--critical")]
    p_col = [(a, b, c, f"{plural(b, 'coluna', 'colunas')} ({br_share(b, ncols)})") for a, b, c in p_col]
    h.append(donut_card("Colunas", "Colunas pela parcela de linhas com célula suspeita", p_col,
                        f"{afetadas}/{ncols}", "com suspeita", "Faixa", icons=["✓", "!", "▲", "✕"]))
    h.append("</div>")

    # ranking
    ranked = [c for c in sorted(s["colunas"], key=lambda c: (-c["celulas"], c["ordem"])) if c["celulas"]]
    cat_leg = "".join(f"<span><span class='sw' style='background:var({CAT_VAR[k]})'></span>{esc(l)}</span>"
                      for k, l in CATEGORIAS)
    if ranked:
        top = ranked[:15]
        vmax = max(c["celulas"] for c in top) / n
        h.append(f"<h2>Colunas com mais suspeitas</h2><p class='sub'>As {len(top)} primeiras, pela parcela de "
                 f"linhas com célula suspeita; cores por categoria. Clique no nome para ver o detalhe.</p>"
                 f"<section class='card'><div class='cat-legend'>{cat_leg}</div><div class='rank'>")
        for c in top:
            share = c["celulas"] / n
            width = 100 * share / vmax if vmax else 0
            segs = []
            for k, l in CATEGORIAS:
                v = c["por_categoria"].get(k, 0)
                if not v:
                    continue
                tipv = f"{l} · {c['nome']}|{br_int(v)} células ({br_share(v, n)} das linhas)"
                segs.append(f"<span tabindex='0' style='flex:{v} 1 0;background:var({CAT_VAR[k]})' "
                            f"data-tip='{esc(tipv)}' aria-label='{esc(tipv.replace('|', ': '))}'></span>")
            h.append(f"<div class='rank-row'><div class='rank-name'><a href='#col-{c['ordem']}'>{esc(c['nome'])}</a>"
                     f"<span class='lt'>{esc(c['letra'])}</span></div>"
                     f"<div class='track'><div class='bar' style='width:{width:.2f}%'>{''.join(segs)}</div></div>"
                     f"<div class='rank-val'><b>{br_share(c['celulas'], n)}</b> · {br_int(c['celulas'])}</div></div>")
        tbl = "".join(f"<tr><td>{esc(c['nome'])}</td><td>{esc(c['letra'])}</td><td class='num'>{br_int(c['celulas'])}</td>"
                      f"<td class='num'>{br_share(c['celulas'], n)}</td>"
                      + "".join(f"<td class='num'>{br_int(c['por_categoria'].get(k, 0))}</td>" for k, _ in CATEGORIAS)
                      + "</tr>" for c in ranked)
        h.append("</div><details class='tv'><summary>Ver tabela (todas as colunas com suspeita)</summary><table><thead><tr>"
                 "<th>Coluna</th><th>Letra</th><th class='num'>Células</th><th class='num'>% linhas</th>"
                 + "".join(f"<th class='num'>{esc(l)}</th>" for _, l in CATEGORIAS)
                 + f"</tr></thead><tbody>{tbl}</tbody></table></details></section>")

    # cartoes por coluna
    notas_rev = rev.get("notas") or {}
    if ranked:
        h.append("<h2>Principais possíveis inconsistências</h2><p class='sub'>Uma regra por célula; "
                 "exemplos reais com a contagem. Suspeita não é erro confirmado.</p>")
        h.append("<div class='filters' role='group' aria-label='Filtrar por categoria'>"
                 "<button type='button' data-cat='todas' aria-pressed='true'>Todas</button>"
                 + "".join(f"<button type='button' data-cat='{k}' aria-pressed='false'><span class='sw' "
                           f"style='background:var({CAT_VAR[k]})'></span>{esc(l)}</button>"
                           for k, l in CATEGORIAS if s["por_categoria"].get(k))
                 + "</div><div class='cards'>")
        for c in ranked:
            cats = " ".join(k for k, _ in CATEGORIAS if c["por_categoria"].get(k))
            meter = "".join(f"<span style='width:{100 * c['por_categoria'].get(k, 0) / n:.3f}%;"
                            f"background:var({CAT_VAR[k]})'></span>" for k, _ in CATEGORIAS if c["por_categoria"].get(k))
            info = (f"{esc(TIPO_PT.get(c['tipo'], c['tipo']))} · {esc(c['perfil'])} · "
                    f"{br_share(c['preenchidos'], n)} preenchida · {br_int(c['distintos'])} distintos")
            h.append(f"<section class='card colcard' id='col-{c['ordem']}' data-cats='{cats}'><header><div>"
                     f"<h3>{esc(c['nome'])} <span class='chip'>{esc(c['letra'])}</span></h3>"
                     f"<div class='info'>{info}</div></div><div class='pct'>{br_share(c['celulas'], n)}</div></header>"
                     f"<div class='meter' role='img' aria-label='{br_share(c['celulas'], n)} das linhas com célula suspeita'>"
                     f"{meter}</div>")
            for a in c["achados"]:
                r = REGRAS[a["regra"]]
                motivos = "".join(f"<li>{esc(m)} <span class='k'>×{br_int(k)}</span></li>" for m, k in a["motivos"])
                if a["motivos_total"] > len(a["motivos"]):
                    resto = a["motivos_total"] - len(a["motivos"])
                    motivos += f"<li>+{plural(resto, 'outro motivo', 'outros motivos')}</li>"
                ex = "".join(f"<span><code>{show_value(v)}</code><span class='k'>×{br_int(k)}</span></span>"
                             for v, k in a["exemplos"])
                if a["distintos"] > len(a["exemplos"]):
                    resto = a["distintos"] - len(a["exemplos"])
                    ex += f"<span class='k'>+{plural(resto, 'valor', 'valores')}</span>"
                linhas = ", ".join(str(x) for x in a["linhas"][:5])
                h.append(f"<div class='find'><div class='h'><span class='t'><span class='sw' "
                         f"style='background:var({CAT_VAR[r['categoria']]})'></span>{esc(r['rotulo'])}</span>"
                         f"<span class='n'><b>{br_int(a['n'])}</b> · {br_share(a['n'], n)}</span></div>"
                         f"<ul class='why'>{motivos}</ul><div class='ex'>{ex}</div>"
                         f"<div class='info'>Linhas do Excel: {linhas}{'…' if a['n'] > 5 else ''}</div></div>")
            extra = []
            if notas_rev.get(c["nome"]):
                extra.append(f"<div class='note'><b>Leitura:</b> {esc(notas_rev[c['nome']])}</div>")
            if c["alertas"]:
                extra.append("<div class='note'><b>Alerta:</b> " + esc("; ".join(c["alertas"])) + "</div>")
            h.append("".join(extra) + "</section>")
        h.append("</div><button type='button' class='theme more' id='more'>Mostrar todas</button>")

    # registros mais estranhos
    if s["top_registros"]:
        h.append("<h2>Registros mais estranhos</h2><p class='sub'>As 20 linhas com mais células suspeitas "
                 "(número da linha no Excel).</p><section class='card'><table><thead><tr><th class='num'>Linha</th>"
                 "<th class='num'>Suspeitas</th><th>Células</th></tr></thead><tbody>")
        for t in s["top_registros"]:
            cells = []
            if t["duplicada_de"]:
                cells.append(f"<span class='chip'>registro repetido: igual à linha {t['duplicada_de']}</span>")
            for nome, regra, valor, motivo in t["celulas"]:
                cells.append(f"<span title='{esc(motivo)}'><b>{esc(nome)}</b> <code>{show_value(valor)}</code> "
                             f"<span class='k'>{esc(REGRAS[regra]['rotulo'].lower())}</span></span>")
            h.append(f"<tr><td class='num'>{t['linha']}</td><td class='num'>{t['n']}</td>"
                     f"<td><div class='ex'>{''.join(cells)}</div></td></tr>")
        dist = s["distribuicao"]
        h.append("</tbody></table><p class='sub' style='margin-top:10px'>Registros por número de suspeitas: "
                 + " · ".join(f"{k if k != '5' else '5+'}: {br_int(v)}" for k, v in dist.items()) + "</p></section>")

    # alertas de estrutura
    alerts = list(health["avisos"]) + [f"{c['nome']} ({c['letra']}): {a}" for c in s["colunas"] for a in c["alertas"]]
    if s["duplicadas"]:
        ign = health["linhas_duplicadas"]["colunas_desconsideradas"]
        alerts.append(f"{plural(s['duplicadas'], 'registro repetido', 'registros repetidos')} "
                      f"(comparação sem {', '.join(ign) if ign else 'nenhuma coluna'}).")
    if alerts:
        h.append("<h2>Alertas de estrutura</h2><section class='card'><ul class='alerts'>"
                 + "".join(f"<li>{esc(a)}</li>" for a in alerts) + "</ul></section>")

    if rev.get("recomendacoes"):
        h.append("<h2>Próximos passos</h2><section class='card reading'><ul>"
                 + "".join(f"<li>{esc(r)}</li>" for r in rev["recomendacoes"]) + "</ul></section>")

    # metodologia
    counts_rule = collections.Counter()
    for c in s["colunas"]:
        for a in c["achados"]:
            counts_rule[a["regra"]] += a["n"]
    rows_m = "".join(
        f"<tr><td><span class='sw' style='display:inline-block;margin-right:6px;background:var({CAT_VAR[r['categoria']]})'>"
        f"</span>{esc(r['rotulo'])}<div class='info'><code>{k}</code></div></td><td>{esc(CATEGORIA_ROTULO[r['categoria']])}</td>"
        f"<td>{esc(r['descricao'])}</td><td class='num'>{br_int(counts_rule.get(k, 0))}</td></tr>"
        for k, r in sorted(REGRAS.items(), key=lambda kv: kv[1]["prioridade"]))
    rows_m += (f"<tr><td>{esc(REGRA_LINHA['rotulo'])}<div class='info'><code>{REGRA_LINHA['codigo']}</code></div></td>"
               f"<td>{esc(CATEGORIA_ROTULO[REGRA_LINHA['categoria']])}</td><td>{esc(REGRA_LINHA['descricao'])}</td>"
               f"<td class='num'>{br_int(s['duplicadas'])} registros</td></tr>")
    h.append("<h2>Como ler este relatório</h2><section class='card'><p>As regras são heurísticas: comparam cada "
             "célula com o padrão da própria coluna. Uma célula recebe no máximo 1 regra (a de maior prioridade, "
             "na ordem da tabela). <b>Suspeita não é erro confirmado</b>: confirme com quem conhece o negócio "
             "antes de corrigir.</p><table><thead><tr><th>Regra</th><th>Categoria</th><th>O que detecta</th>"
             f"<th class='num'>Células</th></tr></thead><tbody>{rows_m}</tbody></table>")
    if s["ignorados"]:
        h.append("<h3 style='margin-top:18px'>Ignorado na revisão</h3><p class='sub'>Falsos positivos descartados "
                 "depois de olhar os valores. Não entram em nenhum número acima.</p><table><thead><tr><th>Coluna</th>"
                 "<th>Regra</th><th>Alcance</th><th>Motivo</th><th class='num'>Células</th></tr></thead><tbody>")
        for it in s["ignorados"]:
            col_, reg_ = it.get("coluna", "*"), it.get("regra", "*")
            rot = "todas" if reg_ == "*" else REGRAS.get(reg_, REGRA_LINHA)["rotulo"]
            alcance = []
            if "valor" in it:
                alcance.append("valor <code>" + show_value(it["valor"]) + "</code>")
            if "motivo_contem" in it:
                alcance.append("motivo contém “" + esc(it["motivo_contem"]) + "”")
            unit = "registros" if reg_ == REGRA_LINHA["codigo"] else ""
            h.append(f"<tr><td>{esc('todas' if col_ == '*' else col_)}</td><td>{esc(rot)}</td>"
                     f"<td>{' e '.join(alcance) or 'todas as ocorrências'}</td><td>{esc(it['motivo'])}</td>"
                     f"<td class='num'>{br_int(it['celulas'])} {unit}</td></tr>")
        h.append("</tbody></table>")
    h.append("</section>")
    h.append(f"<p class='foot'>Gerado pela skill excel-data-health a partir de <code>{esc(health['arquivo'])}</code>, "
             f"aba <b>{esc(health['aba'])}</b>. Arquivo autocontido: não carrega nada da internet. "
             f"O arquivo de origem não foi alterado.</p>")
    h.append(f"</main><script>{JS}</script></body></html>")
    return "".join(h)


def cmd_render(args) -> None:
    hp = Path(args.health)
    health = load_json(hp)
    if health.get("versao") != VERSAO:
        die(f"{hp} foi gerado por outra versao do script; rode o scan de novo.")
    rev_path = Path(args.revisao) if args.revisao else hp.with_name(hp.name.replace(".health.json", ".revisao.json"))
    rev = load_json(rev_path) if rev_path.exists() else {}
    if args.revisao and not rev_path.exists():
        die(f"revisao nao encontrada: {rev_path}")
    s = summarize(health, rev)
    out = Path(args.out) if args.out else hp.parent.parent
    out.mkdir(parents=True, exist_ok=True)
    html_path = out / f"{safe_name(health['aba'])}.health.html"
    html_path.write_text(render_html(health, s, rev), encoding="utf-8")
    print_summary(health, s, detalhe=False)
    print()
    print(f"Revisão:  {rev_path if rev else '(nenhuma)'}")
    print(f"HTML:     {html_path}")


def cmd_cruzar(args) -> None:
    """Distribuicao de outra coluna da mesma aba nas linhas marcadas por uma regra (evidencia para a revisao)."""
    health = load_json(Path(args.health))
    alvo = next((c for c in health["colunas"] if c["nome"] == args.coluna), None)
    if alvo is None:
        die(f"coluna '{args.coluna}' nao existe no health.json.")
    linhas = set()
    for a in alvo["achados"]:
        if args.regra not in ("*", a["regra"]):
            continue
        for linha, valor, mi in a["ocorrencias"]:
            if args.valor is not None and valor != args.valor:
                continue
            if args.motivo and args.motivo not in a["motivos"][mi]:
                continue
            linhas.add(linha)
    if not linhas:
        die("nenhuma ocorrencia para esse filtro (confira --regra e --valor).")
    data = read_sheet(Path(health["arquivo"]), health["aba"], health["linha_cabecalho"])
    nomes = args.com
    for nome in nomes:
        if nome not in data["header"]:
            die(f"coluna '{nome}' nao existe na aba.")
    print(f"{br_int(len(linhas))} linhas marcadas em {args.coluna} (regra {args.regra}"
          + (f", valor {json.dumps(args.valor, ensure_ascii=False)}" if args.valor is not None else "")
          + (f", motivo contém '{args.motivo}'" if args.motivo else "") + ")")
    for nome in nomes:
        i = data["header"].index(nome)
        marc, todas = collections.Counter(), collections.Counter()
        for linha, r in data["rows"]:
            k = "(vazio)" if is_empty(r[i]) else short(canon(r[i]), 40)
            todas[k] += 1
            if linha in linhas:
                marc[k] += 1
        print(f"\n{nome}: {len(marc)} valores distintos nas linhas marcadas")
        for k, c in marc.most_common(args.top):
            print(f"  {json.dumps(k, ensure_ascii=False):<44} {br_int(c):>8} marcadas "
                  f"({br_share(c, len(linhas)):>6})  | {br_share(c, todas[k]):>6} de todas as linhas com esse valor")


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(description="Saúde (health) de uma aba Excel.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("list", help="lista as abas")
    p.add_argument("xlsx")
    p.set_defaults(fn=cmd_list)
    p = sub.add_parser("scan", help="aplica as regras e grava o health.json")
    p.add_argument("xlsx")
    p.add_argument("aba")
    p.add_argument("--header-row", type=int, default=1)
    p.add_argument("--out", help="pasta de saida (padrao: health/<arquivo>)")
    p.set_defaults(fn=cmd_scan)
    p = sub.add_parser("render", help="gera o HTML a partir do health.json (+ revisao)")
    p.add_argument("health")
    p.add_argument("--revisao", help="JSON de revisao (padrao: <aba>.revisao.json ao lado do health.json)")
    p.add_argument("--out", help="pasta do HTML (padrao: a pasta acima de _work)")
    p.set_defaults(fn=cmd_render)
    p = sub.add_parser("cruzar", help="distribuicao de outras colunas nas linhas marcadas (evidencia da revisao)")
    p.add_argument("health")
    p.add_argument("--coluna", required=True, help="coluna marcada")
    p.add_argument("--regra", default="*", help="codigo da regra (padrao: todas)")
    p.add_argument("--valor", help="so as ocorrencias com este valor (como aparece no scan)")
    p.add_argument("--motivo", help="so as ocorrencias cujo motivo contem este trecho")
    p.add_argument("--com", nargs="+", required=True, help="colunas da mesma aba a cruzar")
    p.add_argument("--top", type=int, default=12)
    p.set_defaults(fn=cmd_cruzar)
    args = ap.parse_args(argv)
    if getattr(args, "header_row", 1) < 1:
        die("--header-row deve ser >= 1")
    args.fn(args)


if __name__ == "__main__":
    main()
