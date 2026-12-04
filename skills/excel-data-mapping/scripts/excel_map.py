#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
excel_map.py - mapeamento de uma aba Excel (skill excel-data-mapping).

Subcomandos:
  list    <xlsx>
      Lista as abas do arquivo com as dimensoes.
  profile <xlsx> <aba> [--header-row N] [--out DIR] [--force-mapping]
      Perfila a aba e grava <out>/_work/<aba>.profile.json. Se ainda nao existir,
      grava tambem um rascunho <out>/_work/<aba>.mapping.json com as sugestoes.
  check   <xlsx> <aba> --mapping JSON [--header-row N]
      Testa tipo, nulos, unicidade e regex de cada coluna do mapeamento contra
      todos os valores da aba e grava a conformidade no proprio JSON.
  render  <mapping.json> [--out DIR]
      Gera <aba>.md e <aba>.xlsx a partir do mapeamento verificado.

Usa somente openpyxl + biblioteca padrao. Nunca altera o arquivo de origem.
"""
from __future__ import annotations

import argparse
import collections
import datetime as dt
import difflib
import json
import math
import re
import sys
import unicodedata
from decimal import Decimal
from pathlib import Path

try:
    import openpyxl
    from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
    from openpyxl.styles import Alignment, Font, PatternFill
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

TIPOS = ("texto", "inteiro", "decimal", "data", "data_hora", "hora", "booleano")
NULO_OPCOES = ("SIM", "NAO", "CONDICIONAL")
NULL_MARKERS = {
    "null", "none", "nil", "n/a", "n.a.", "nan", "#n/a", "-", "--", "---",
    "?", "vazio", "s/i", "sem informacao", "sem informação", "undefined",
}
BOOL_WORDS = {
    "sim", "nao", "não", "yes", "no", "true", "false", "verdadeiro", "falso",
    "y", "s", "n", "ok",
}
INVISIBLE = set("\u00a0\u200b\u200c\u200d\ufeff\t")
LISTA_MAX = 50  # maximo de valores validos para uma coluna ser tratada como lista de valores
RX_SPECIAL = set(".^$*+?()[]{}|\\")

TEXT_LOOKS_LIKE = [
    ("data_iso_texto", re.compile(r"^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?$")),
    ("data_barra_texto", re.compile(r"^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$")),
    ("moeda_com_simbolo", re.compile(
        r"^(?:(?:%(iso)s)\s?|R\$\s?|US\$\s?|\$\s?|€\s?|£\s?|¥\s?)-?\d[\d.,]*$|^-?\d[\d.,]*\s?(?:%(iso)s|€|£)$"
        % {"iso": "USD|BRL|EUR|GBP|JPY|AED|CHF|CAD|AUD|CNY|MXN|ARS|CLP|COP|PEN|INR|KRW|HKD|SGD|ZAR"})),
    ("percentual_texto", re.compile(r"^[+-]?\d+(?:[.,]\d+)?\s?%$")),
    ("numero_formato_br", re.compile(r"^[+-]?\d{1,3}(?:\.\d{3})+(?:,\d+)?$|^[+-]?\d+,\d+$")),
    ("numero_milhar_virgula", re.compile(r"^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$")),
    ("numero_texto", re.compile(r"^[+-]?\d+(?:\.\d+)?$")),
]


# --------------------------------------------------------------------------- utilidades

def die(msg: str, code: int = 2) -> None:
    sys.stderr.write(f"ERRO: {msg}\n")
    sys.exit(code)


def safe_name(name: str) -> str:
    base = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode("ascii")
    base = re.sub(r"[^A-Za-z0-9._-]+", "_", base).strip("._")
    return base or "aba"


def rx_escape(text: str) -> str:
    out = []
    for c in text:
        if c in RX_SPECIAL:
            out.append("\\" + c)
        elif c == "\t":
            out.append("\\t")
        elif c == "\n":
            out.append("\\n")
        elif c == "\r":
            out.append("\\r")
        else:
            out.append(c)
    return "".join(out)


def is_empty(v) -> bool:
    return v is None or (isinstance(v, str) and v == "")


def family(v) -> str:
    """Familia do valor nativo lido pelo openpyxl."""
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
    return type(v).__name__


def is_midnight(v) -> bool:
    if isinstance(v, dt.datetime):
        return v.hour == 0 and v.minute == 0 and v.second == 0 and v.microsecond == 0
    return isinstance(v, dt.date)


def fmt_date(v) -> str:
    return f"{v.year:04d}-{v.month:02d}-{v.day:02d}"


def canon(v, tipo: str | None = None):
    """Serializacao canonica usada para aplicar as regex (ver references/mapping-format.md)."""
    if v is None:
        return None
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
        hms = f"{v.hour:02d}:{v.minute:02d}:{v.second:02d}"
        if tipo == "data_hora" or not is_midnight(v):
            return f"{fmt_date(v)} {hms}"
        return fmt_date(v)
    if isinstance(v, dt.date):
        return fmt_date(v) + (" 00:00:00" if tipo == "data_hora" else "")
    if isinstance(v, dt.time):
        return f"{v.hour:02d}:{v.minute:02d}:{v.second:02d}"
    if isinstance(v, dt.timedelta):
        return str(v)
    return str(v)


def type_ok(v, tipo: str) -> bool:
    if tipo == "texto":
        return isinstance(v, str)
    if tipo == "inteiro":
        if isinstance(v, bool):
            return False
        return isinstance(v, int) or (isinstance(v, float) and v.is_integer())
    if tipo == "decimal":
        return isinstance(v, (int, float)) and not isinstance(v, bool)
    if tipo == "data":
        return isinstance(v, (dt.datetime, dt.date)) and is_midnight(v)
    if tipo == "data_hora":
        return isinstance(v, (dt.datetime, dt.date))
    if tipo == "hora":
        return isinstance(v, dt.time)
    if tipo == "booleano":
        return isinstance(v, bool)
    return False


def short(s, limit: int = 80) -> str:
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


def save_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def default_out(xlsx: Path) -> Path:
    return Path("mapeamentos") / safe_name(xlsx.stem)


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
        ws = wb[sheet]
        it = ws.iter_rows(values_only=True)
        header = None
        for _ in range(header_row):
            header = next(it, None)
        if header is None:
            die(f"a aba '{sheet}' nao tem a linha de cabecalho {header_row}.")
        rows = []
        empty_rows = 0
        excel_row = header_row
        for r in it:
            excel_row += 1
            if r is None or all(v is None for v in r):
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
    avisos = []
    names, seen = [], collections.Counter()
    non_text_header = 0
    for i in range(width):
        raw = header[i] if i < len(header) else None
        if raw is None or str(raw).strip() == "":
            name = f"coluna_{i + 1}"
            if i < hw:
                avisos.append(f"cabecalho vazio na coluna {get_column_letter(i + 1)}; nomeada '{name}'.")
            else:
                avisos.append(f"dados alem do cabecalho na coluna {get_column_letter(i + 1)}; nomeada '{name}'.")
        else:
            if not isinstance(raw, str):
                non_text_header += 1
            name = str(raw).strip()
        seen[name] += 1
        if seen[name] > 1:
            new = f"{name}_{seen[name]}"
            avisos.append(f"nome de coluna duplicado '{name}' renomeado para '{new}'.")
            name = new
        names.append(name)
    if width and non_text_header > width / 2:
        avisos.append("a linha de cabecalho tem muitos valores nao textuais; confira --header-row.")
    if width and hw < width / 2:
        avisos.append("a linha de cabecalho esta quase vazia; confira --header-row ou se a aba e tabular.")

    padded = []
    for excel_row, r in rows:
        r = tuple(r[:width]) + (None,) * max(0, width - len(r))
        padded.append((excel_row, r))
    return {
        "sheet": sheet,
        "header": names,
        "rows": padded,
        "empty_rows": empty_rows,
        "avisos": avisos,
    }


# --------------------------------------------------------------------------- forma / regex

def tokenize(s: str):
    tokens = []
    i, n = 0, len(s)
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
            j = i + 1
            kind = "P"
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


def structure_key(tokens) -> tuple:
    key = []
    for kind, text in tokens:
        if kind == "L":
            key.append(("L", case_class(text)))
        elif kind == "P":
            key.append(("P", text))
        else:
            key.append((kind, ""))
    return tuple(key)


def quant(lo: int, hi: int) -> str:
    if lo == hi:
        return "" if lo == 1 else f"{{{lo}}}"
    return f"{{{lo},{hi}}}"


def letter_part(texts, cls: str) -> str:
    lens = [len(t) for t in texts]
    lo, hi = min(lens), max(lens)
    non_ascii = any(ord(c) > 127 for t in texts for c in t)
    if non_ascii:
        return "[A-Za-zÀ-ÖØ-öø-ÿ]" + quant(lo, hi)
    if cls == "U":
        return "[A-Z]" + quant(lo, hi)
    if cls == "l":
        return "[a-z]" + quant(lo, hi)
    if cls == "C":
        return "[A-Z]" + ("[a-z]" + quant(lo - 1, hi - 1) if hi > 1 else "")
    return "[A-Za-z]" + quant(lo, hi)


def structure_regex(members) -> str:
    """members: lista de (tokens, contagem) que compartilham a mesma estrutura."""
    key = structure_key(members[0][0])
    parts = []
    for p, (kind, sub) in enumerate(key):
        texts = [m[0][p][1] for m in members]
        if len(set(texts)) == 1:
            parts.append(rx_escape(texts[0]))
            continue
        lens = [len(t) for t in texts]
        if kind == "D":
            parts.append(r"\d" + quant(min(lens), max(lens)))
        elif kind == "S":
            if all(set(t) == {" "} for t in texts):
                parts.append(" " + quant(min(lens), max(lens)))
            else:
                parts.append(r"\s" + quant(min(lens), max(lens)))
        elif kind == "L":
            parts.append(letter_part(texts, sub))
        else:
            parts.append(rx_escape(texts[0]))
    return "".join(parts)


def build_structure_regex(counter: collections.Counter):
    """Regex candidata a partir das estruturas dominantes dos textos."""
    groups = collections.defaultdict(list)
    totals = collections.Counter()
    for value, n in counter.items():
        toks = tokenize(value)
        key = structure_key(toks)
        groups[key].append((toks, n))
        totals[key] += n
    total = sum(totals.values())
    if not total:
        return None
    chosen, cum = [], 0
    for key, n in totals.most_common():
        share = n / total
        if chosen and (cum / total >= 0.98 or share < 0.02 or len(chosen) >= 6):
            break
        chosen.append(key)
        cum += n
    if cum / total < 0.8:
        return None
    inner = [structure_regex(groups[k]) for k in chosen]
    if len(inner) == 1:
        return "^" + inner[0] + "$"
    return "^(?:" + "|".join(inner) + ")$"


def mask(s: str) -> str:
    out = []
    for c in s:
        if "0" <= c <= "9":
            out.append("9")
        elif c.isalpha():
            out.append("A" if c.isupper() else "a")
        else:
            out.append(c)
    m = "".join(out)
    return m if len(m) <= 40 else m[:40] + "…"


def norm_key(s: str) -> str:
    s = unicodedata.normalize("NFKD", s.strip().casefold())
    s = "".join(c for c in s if not unicodedata.combining(c))
    return re.sub(r"[^0-9a-z]+", "", s)


def digits_of(s: str) -> str:
    return re.sub(r"\D", "", s)


def edit_size(a: str, b: str) -> int:
    """Quantidade aproximada de caracteres alterados entre a e b."""
    sm = difflib.SequenceMatcher(None, a, b)
    return sum(max(i2 - i1, j2 - j1) for op, i1, i2, j1, j2 in sm.get_opcodes() if op != "equal")


def find_variants(counter: collections.Counter, total: int):
    """Separa os valores suspeitos de uma coluna de poucos valores.

    Retorna (lista de suspeitos, conjunto de valores suspeitos). Um valor e suspeito quando:
    - so difere de um valor mais frequente em caixa, acentos, espacos ou pontuacao;
    - e raro (<2%) e tem grafia parecida com um valor frequente (mesmos digitos);
    - e raro (<2%) e sua forma (estrutura de letras/digitos/pontuacao) cobre <1,5% da coluna;
    - e muito raro (<0,5%).
    Os suspeitos ficam fora da lista de valores validos sugerida; o Claude decide no final.
    """
    if not counter or total == 0:
        return [], set()
    ordered = counter.most_common()
    by_key = collections.defaultdict(list)
    for v, n in ordered:
        by_key[norm_key(v)].append((v, n))
    variants, flagged = [], set()
    for members in by_key.values():
        if len(members) > 1:
            canon_v = members[0][0]
            for v, n in members[1:]:
                variants.append({"valor": v, "contagem": n, "parecido_com": canon_v,
                                 "motivo": "caixa/acentos/espacos/pontuacao"})
                flagged.add(v)
    frequent = [v for v, n in ordered if n / total >= 0.05 and v not in flagged]
    if not frequent:
        frequent = [v for v, _ in ordered if v not in flagged][:10]
    shape_share = collections.Counter()
    for v, n in ordered:
        shape_share[structure_key(tokenize(v))] += n / total
    for v, n in ordered:
        share = n / total
        if v in flagged or share >= 0.02:
            continue
        best, best_ratio = None, 0.0
        for f in frequent:
            if f == v or digits_of(f) != digits_of(v):
                continue
            a, b = norm_key(v), norm_key(f)
            if edit_size(a, b) > max(2, round(0.1 * max(len(a), len(b)))):
                continue
            ratio = difflib.SequenceMatcher(None, a, b).ratio()
            if ratio > best_ratio:
                best, best_ratio = f, ratio
        if best is not None and best_ratio >= 0.8:
            motivo = f"grafia parecida ({best_ratio:.2f})"
        elif shape_share[structure_key(tokenize(v))] < 0.015:
            best, motivo = None, "raro e com forma rara (<1,5% da coluna)"
        elif share < 0.005:
            best, motivo = None, "valor raro (<0,5%)"
        else:
            continue
        variants.append({"valor": v, "contagem": n, "parecido_com": best, "motivo": motivo})
        flagged.add(v)
    return variants, flagged


def type_regex(tipo: str, numeric: dict | None) -> str | None:
    if tipo == "inteiro":
        neg = numeric and numeric.get("negativos", 0) > 0.01 * max(numeric.get("n", 1), 1)
        return r"^-?\d+$" if neg else r"^\d+$"
    if tipo == "decimal":
        neg = numeric and numeric.get("negativos", 0) > 0.01 * max(numeric.get("n", 1), 1)
        k = (numeric or {}).get("casas_decimais_p99", 2) or 0
        sign = "-?" if neg else ""
        if k == 0:
            return f"^{sign}\\d+$"
        return f"^{sign}\\d+(?:\\.\\d{{1,{k}}})?$"
    if tipo == "data":
        return r"^\d{4}-\d{2}-\d{2}$"
    if tipo == "data_hora":
        return r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$"
    if tipo == "hora":
        return r"^\d{2}:\d{2}:\d{2}$"
    if tipo == "booleano":
        return r"^(?:TRUE|FALSE)$"
    return None


def pct_of(sorted_vals, q: float):
    if not sorted_vals:
        return None
    return sorted_vals[int(q * (len(sorted_vals) - 1))]


def num_out(x):
    if x is None:
        return None
    if isinstance(x, float) and x.is_integer() and abs(x) < 1e16:
        return int(x)
    return x


# --------------------------------------------------------------------------- perfil

def profile_column(order: int, name: str, cells, n_rows: int) -> dict:
    values = [v for _, v in cells]
    kinds = collections.Counter(family(v) if v is not None else "vazio" for v in values)
    filled = [(r, v) for r, v in cells if not is_empty(v)]
    n_filled = len(filled)

    null_txt = collections.Counter()
    strs = []
    for _, v in filled:
        if isinstance(v, str):
            strs.append(v)
            if v.strip() == "" or v.strip().casefold() in NULL_MARKERS:
                null_txt[v] += 1

    fam = collections.Counter()
    for _, v in filled:
        if isinstance(v, str) and v in null_txt:
            continue
        fam[family(v)] += 1
    fam_total = sum(fam.values())
    if fam_total:
        dom, dom_n = fam.most_common(1)[0]
        conf = dom_n / fam_total
    else:
        dom, conf = "texto", 0.0

    numeric = None
    nums = [v for _, v in filled if isinstance(v, (int, float)) and not isinstance(v, bool)]
    if nums:
        s_nums = sorted(nums)
        non_int = sum(1 for v in nums if isinstance(v, float) and not v.is_integer())
        decs = collections.Counter()
        for v in nums:
            c = canon(v)
            decs[len(c.split(".", 1)[1]) if "." in c else 0] += 1
        acc, k99 = 0, 0
        for d in sorted(decs):
            acc += decs[d]
            k99 = d
            if acc >= 0.99 * len(nums):
                break
        numeric = {
            "n": len(nums),
            "min": num_out(s_nums[0]),
            "p1": num_out(pct_of(s_nums, 0.01)),
            "p50": num_out(pct_of(s_nums, 0.5)),
            "p99": num_out(pct_of(s_nums, 0.99)),
            "max": num_out(s_nums[-1]),
            "negativos": sum(1 for v in nums if v < 0),
            "zeros": sum(1 for v in nums if v == 0),
            "nao_inteiros": non_int,
            "pct_entre_0_e_1": round(sum(1 for v in nums if 0 <= v <= 1) / len(nums), 4),
            "casas_decimais_p99": k99,
            "casas_decimais": dict(sorted(decs.items())),
        }

    if dom == "numero":
        tipo = "inteiro" if numeric and numeric["nao_inteiros"] <= 0.01 * numeric["n"] else "decimal"
    elif dom == "data":
        dts = [v for _, v in filled if isinstance(v, (dt.datetime, dt.date))]
        non_mid = sum(1 for v in dts if not is_midnight(v))
        tipo = "data" if non_mid <= 0.01 * max(len(dts), 1) else "data_hora"
    elif dom in ("booleano", "hora", "texto"):
        tipo = dom
    else:
        tipo = "texto"

    datas = None
    dts = [v for _, v in filled if isinstance(v, (dt.datetime, dt.date))]
    if dts:
        s_dts = sorted(dt.datetime(v.year, v.month, v.day) if not isinstance(v, dt.datetime) else v for v in dts)
        datas = {
            "n": len(dts),
            "min": canon(s_dts[0], tipo),
            "p1": canon(pct_of(s_dts, 0.01), tipo),
            "p99": canon(pct_of(s_dts, 0.99), tipo),
            "max": canon(s_dts[-1], tipo),
            "com_hora": sum(1 for v in dts if not is_midnight(v)),
        }

    canon_vals = [(r, v, canon(v, tipo)) for r, v in filled]
    distinct_counter = collections.Counter(c for _, _, c in canon_vals)
    n_distinct = len(distinct_counter)
    unique = n_filled > 0 and n_distinct == n_filled

    fam_of_value = {}
    for _, v, c in canon_vals:
        f = family(v)
        if f != dom:
            fam_of_value[c] = f

    str_counter = collections.Counter(v for v in strs if v not in null_txt)
    variants, flagged = [], set()
    if tipo == "texto" and 0 < len(str_counter) <= 150:
        variants, flagged = find_variants(str_counter, sum(str_counter.values()))

    # Varredura de "lista de valores": texto repetitivo com poucos valores distintos
    # (descontadas as variantes sujas). Inteiros com poucos valores viram candidatos.
    lista, lista_candidata, sugeridos = False, False, []
    if tipo == "texto" and str_counter and not unique and n_filled >= 10:
        nonvar = [v for v, _ in str_counter.most_common() if v not in flagged]
        if len(nonvar) <= LISTA_MAX and len(str_counter) <= 0.5 * n_filled:
            lista, sugeridos = True, nonvar
    elif tipo == "inteiro" and not unique and n_filled >= 10 and 0 < n_distinct <= 12:
        lista_candidata = True

    looks = {}
    for v in strs:
        if v in null_txt:
            continue
        t = v.strip()
        cat = None
        for label, rx in TEXT_LOOKS_LIKE:
            if rx.match(t):
                cat = label
                break
        if cat is None and t.casefold() in BOOL_WORDS:
            cat = "booleano_texto"
        if cat:
            entry = looks.setdefault(cat, {"contagem": 0, "amostras": []})
            entry["contagem"] += 1
            if len(entry["amostras"]) < 3 and v not in entry["amostras"]:
                entry["amostras"].append(short(v))

    masks = collections.Counter()
    for v, n in str_counter.items():
        masks[mask(v)] += n
    str_total = sum(str_counter.values())

    regex_dominio = regex_estrutura = None
    if tipo == "texto" and str_counter:
        regex_estrutura = build_structure_regex(str_counter)
        dom_vals = sugeridos if lista else (
            [v for v, _ in str_counter.most_common() if v not in flagged] if len(str_counter) <= 30 else [])
        if dom_vals:
            regex_dominio = "^(?:" + "|".join(rx_escape(v) for v in dom_vals) + ")$"
        if regex_dominio and (len(dom_vals) <= 12 or regex_estrutura is None):
            regex = regex_dominio
        else:
            regex = regex_estrutura
        texto_livre = regex is None
        if regex is None:
            regex = r"^\S(?:.*\S)?$"
    else:
        regex = type_regex(tipo, numeric)
        texto_livre = False

    cobertura = None
    exemplo = None
    if regex and canon_vals:
        crx = re.compile(regex)
        ok = 0
        best_n = -1
        for _, _, c in canon_vals:
            if crx.fullmatch(c):
                ok += 1
        cobertura = round(ok / len(canon_vals), 4)
        for c, n in distinct_counter.most_common(200):
            if crx.fullmatch(c) and n > best_n:
                exemplo, best_n = c, n
                break
    if exemplo is None and canon_vals:
        exemplo = canon_vals[0][2]

    lens = sorted(len(v) for v in str_counter.elements()) if str_counter and str_total <= 200000 else []
    prof = {
        "ordem": order,
        "nome": name,
        "letra_excel": get_column_letter(order),
        "tipos_nativos": dict(kinds),
        "preenchidos": n_filled,
        "vazios": n_rows - n_filled,
        "strings_vazias": sum(1 for v in values if isinstance(v, str) and v == ""),
        "nulos_textuais": {repr(k) if k.strip() == "" else k: n for k, n in null_txt.items()},
        "tipo_sugerido": tipo,
        "confianca_tipo": round(conf, 4),
        "distintos": n_distinct,
        "unico": unique,
        "duplicados": n_filled - n_distinct,
        "espacos_nas_pontas": sum(1 for v in strs if v != v.strip() and v.strip() != ""),
        "espacos_duplos": sum(1 for v in strs if "  " in v.strip()),
        "quebras_de_linha": sum(1 for v in strs if "\n" in v or "\r" in v),
        "caracteres_invisiveis": sum(1 for v in strs if any(c in INVISIBLE for c in v)),
        "regex_candidata": regex,
        "cobertura_regex_candidata": cobertura,
        "regex_dominio": regex_dominio,
        "regex_estrutura": regex_estrutura,
        "texto_livre": texto_livre,
        "exemplo": short(exemplo) if exemplo is not None else None,
        "lista_de_valores": lista,
    }
    if lista:
        prof["valores_validos_sugeridos"] = sugeridos
    if lista_candidata:
        prof["lista_candidata_numerica"] = True
    if lens:
        prof["comprimento_texto"] = {"min": lens[0], "p50": pct_of(lens, 0.5), "max": lens[-1]}
    if n_distinct <= 100:
        vals = []
        for c, n in distinct_counter.most_common():
            entry = [short(c), n]
            if c in fam_of_value:
                entry.append(fam_of_value[c])
            vals.append(entry)
        prof["valores"] = vals
    else:
        prof["valores_top"] = [[short(c), n] for c, n in distinct_counter.most_common(10)]
        step = max(1, len(canon_vals) // 10)
        prof["amostras"] = [short(canon_vals[i][2]) for i in range(0, len(canon_vals), step)][:10]
    if masks:
        prof["mascaras_texto"] = [
            {"mascara": m, "contagem": n, "pct": round(n / str_total, 4)} for m, n in masks.most_common(8)
        ]
    if variants:
        prof["variantes"] = variants[:40]
    if looks:
        prof["texto_parece"] = looks
    if numeric:
        prof["numerico"] = numeric
    if datas:
        prof["datas"] = datas
    return prof


def nulls_by_category(columns_values, profiles, n_rows):
    """Para colunas com vazios, procura a coluna categorica que melhor explica onde estao os vazios."""
    cats = [p for p in profiles if p["tipo_sugerido"] in ("texto", "booleano") and 2 <= p["distintos"] <= 12]
    for p in profiles:
        share = p["vazios"] / n_rows if n_rows else 0
        if not (0.001 <= share <= 0.999):
            continue
        col = columns_values[p["ordem"] - 1]
        empties = [is_empty(v) for v in col]
        best = None
        for c in cats:
            if c["ordem"] == p["ordem"]:
                continue
            cvals = columns_values[c["ordem"] - 1]
            tot = collections.Counter()
            emp = collections.Counter()
            for e, cv in zip(empties, cvals):
                key = "(vazio)" if is_empty(cv) else canon(cv)
                tot[key] += 1
                if e:
                    emp[key] += 1
            # Explica os vazios se existe categoria quase sempre vazia (>=90%) e as demais quase
            # sempre preenchidas (<=10%): score = linhas coerentes com essa separacao / total.
            high = [k for k in tot if emp[k] / tot[k] >= 0.9]
            if not high:
                continue
            low = [k for k in tot if emp[k] / tot[k] <= 0.1]
            score = (sum(emp[k] for k in high) + sum(tot[k] - emp[k] for k in low)) / n_rows
            if best is None or score > best[0]:
                best = (score, c["nome"], tot, emp)
        if best and best[0] >= 0.95:
            purity, cname, tot, emp = best
            p["nulos_por_categoria"] = {
                "coluna": cname,
                "pureza": round(purity, 4),
                "por_categoria": [
                    {"valor": short(k, 40), "linhas": tot[k], "pct_vazio": round(emp[k] / tot[k], 4)}
                    for k, _ in tot.most_common(12)
                ],
            }


def draft_column(p: dict, n_rows: int) -> dict:
    tipo = p["tipo_sugerido"]
    share_empty = p["vazios"] / n_rows if n_rows else 0
    if p["vazios"] == 0:
        nulo = "NAO"
    elif p.get("nulos_por_categoria", {}).get("pureza", 0) >= 0.98:
        nulo = "CONDICIONAL"
    elif share_empty < 0.02:
        nulo = "NAO"
    else:
        nulo = "SIM"

    esperado = ""
    validos = p.get("valores_validos_sugeridos") or []
    if validos:
        esperado = "Lista de " + plural(len(validos), "valor válido", "valores válidos")
        if len(validos) <= 8:
            esperado += ": " + ", ".join(validos)
    elif tipo in ("inteiro", "decimal") and p.get("numerico"):
        n = p["numerico"]
        if n["pct_entre_0_e_1"] >= 0.99:
            esperado = "Fração entre 0 e 1"
        else:
            esperado = f"Faixa observada (p1–p99): {n['p1']} a {n['p99']}"
    elif tipo in ("data", "data_hora") and p.get("datas"):
        d = p["datas"]
        esperado = f"Entre {d['p1']} e {d['p99']} (observado, p1–p99)"
    elif tipo == "booleano":
        esperado = "TRUE ou FALSE (booleano nativo do Excel)"
    elif p.get("texto_livre"):
        esperado = "Texto livre, 1 linha, sem espaços nas pontas"
    if p["unico"]:
        esperado = ("Único por linha. " + esperado).strip()

    draft = {
        "ordem": p["ordem"],
        "nome": p["nome"],
        "tipo": tipo,
        "nulo_permitido": nulo,
        "unico": bool(p["unico"]),
        "valor_esperado": esperado,
        "regex": p["regex_candidata"],
        "exemplo": p.get("exemplo"),
        "descricao": "",
        "observacoes": "",
    }
    if validos:
        draft["valores_validos"] = list(validos)
    return draft


def print_profile_summary(prof: dict) -> None:
    print(f"Aba '{prof['aba']}': {prof['linhas']} linhas de dados, {prof['colunas_total']} colunas "
          f"(cabecalho na linha {prof['linha_cabecalho']}, {prof['linhas_vazias_ignoradas']} linhas vazias ignoradas).")
    for a in prof["avisos"]:
        print(f"AVISO: {a}")
    print()
    for p in prof["colunas"]:
        alerts = []
        other = {k: v for k, v in p["tipos_nativos"].items() if k not in ("vazio",)}
        if len(other) > 1:
            alerts.append("tipos=" + ",".join(f"{k}:{v}" for k, v in other.items()))
        for key, label in (("espacos_nas_pontas", "espacos_pontas"), ("espacos_duplos", "espacos_duplos"),
                           ("quebras_de_linha", "quebras_linha"), ("caracteres_invisiveis", "invisiveis")):
            if p.get(key):
                alerts.append(f"{label}={p[key]}")
        if p["nulos_textuais"]:
            alerts.append("nulos_txt=" + ",".join(f"{k}:{v}" for k, v in p["nulos_textuais"].items()))
        if p.get("variantes"):
            alerts.append(f"variantes={len(p['variantes'])}")
        for k, v in (p.get("texto_parece") or {}).items():
            if p["tipo_sugerido"] != "texto" or k not in ("numero_texto",):
                alerts.append(f"{k}={v['contagem']}")
        if p.get("nulos_por_categoria"):
            alerts.append(f"vazios~{p['nulos_por_categoria']['coluna']}")
        if p.get("lista_de_valores"):
            alerts.insert(0, f"LISTA({len(p['valores_validos_sugeridos'])})")
        elif p.get("lista_candidata_numerica"):
            alerts.insert(0, f"lista?({p['distintos']})")
        cov = p["cobertura_regex_candidata"]
        cov_s = "-" if cov is None else f"{cov * 100:.1f}%"
        uniq = "*" if p["unico"] else ""
        print(f"{p['ordem']:>3} {short(p['nome'], 28):<28} {p['tipo_sugerido']:<9} "
              f"{p['confianca_tipo'] * 100:5.1f}% preench={p['preenchidos']} vazios={p['vazios']} "
              f"dist={p['distintos']}{uniq} rx={short(p['regex_candidata'] or '-', 60)} ({cov_s})"
              + (" | " + " ".join(alerts) if alerts else ""))


# --------------------------------------------------------------------------- comandos

def cmd_list(args) -> None:
    path = Path(args.xlsx)
    wb = open_workbook(path)
    try:
        print(f"{path.name}: {len(wb.sheetnames)} abas")
        for ws in wb.worksheets:
            print(f"- {ws.title}  ({ws.max_row or '?'} linhas x {ws.max_column or '?'} colunas, incluindo cabecalho)")
    finally:
        wb.close()


def cmd_profile(args) -> None:
    path = Path(args.xlsx)
    data = read_sheet(path, args.aba, args.header_row)
    out = Path(args.out) if args.out else default_out(path)
    work = out / "_work"
    rows = data["rows"]
    n_rows = len(rows)
    columns_values = [[r[i] for _, r in rows] for i in range(len(data["header"]))]
    profiles = []
    for i, name in enumerate(data["header"]):
        cells = [(excel_row, r[i]) for excel_row, r in rows]
        profiles.append(profile_column(i + 1, name, cells, n_rows))
    nulls_by_category(columns_values, profiles, n_rows)

    prof = {
        "arquivo": path.as_posix(),
        "aba": data["sheet"],
        "linha_cabecalho": args.header_row,
        "linhas": n_rows,
        "linhas_vazias_ignoradas": data["empty_rows"],
        "colunas_total": len(data["header"]),
        "perfilado_em": now_iso(),
        "avisos": data["avisos"],
        "colunas": profiles,
    }
    stem = safe_name(data["sheet"])
    prof_path = work / f"{stem}.profile.json"
    save_json(prof_path, prof)

    map_path = work / f"{stem}.mapping.json"
    wrote_draft = False
    if args.force_mapping or not map_path.exists():
        draft = {
            "arquivo": path.as_posix(),
            "aba": data["sheet"],
            "linha_cabecalho": args.header_row,
            "linhas": n_rows,
            "colunas_total": len(data["header"]),
            "gerado_em": dt.date.today().isoformat(),
            "granularidade": "",
            "achados": [],
            "colunas": [draft_column(p, n_rows) for p in profiles],
        }
        save_json(map_path, draft)
        wrote_draft = True

    print_profile_summary(prof)
    print()
    print(f"Perfil:     {prof_path}")
    if wrote_draft:
        print(f"Rascunho:   {map_path}  (sugestoes automaticas; revisar todos os campos e preencher 'descricao')")
    else:
        print(f"Mapeamento: {map_path}  (ja existia; nao foi sobrescrito - use --force-mapping para recriar)")


def cmd_check(args) -> None:
    path = Path(args.xlsx)
    map_path = Path(args.mapping)
    mapping = load_json(map_path)
    header_row = args.header_row or mapping.get("linha_cabecalho", 1)
    data = read_sheet(path, args.aba, header_row)
    idx = {n: i for i, n in enumerate(data["header"])}
    rows = data["rows"]
    n_rows = len(rows)
    failures = 0
    pending = []
    names_in_map = []
    report = []

    for col in mapping.get("colunas", []):
        nome = col.get("nome")
        names_in_map.append(nome)
        missing = [f for f in ("tipo", "nulo_permitido", "valor_esperado", "regex", "descricao")
                   if not str(col.get(f) or "").strip()]
        if missing:
            pending.append(f"{nome}: {', '.join(missing)}")
        if nome not in idx:
            col["conformidade"] = {"erro": "coluna nao encontrada na aba"}
            report.append(f"{nome}: ERRO coluna nao encontrada na aba")
            failures += 1
            continue
        tipo = col.get("tipo")
        if tipo not in TIPOS:
            col["conformidade"] = {"erro": f"tipo invalido '{tipo}'; use um de {', '.join(TIPOS)}"}
            report.append(f"{nome}: ERRO tipo invalido '{tipo}'")
            failures += 1
            continue
        nulo = col.get("nulo_permitido")
        if nulo not in NULO_OPCOES:
            pending.append(f"{nome}: nulo_permitido deve ser SIM, NAO ou CONDICIONAL")
        crx = None
        rx_err = None
        if col.get("regex"):
            try:
                crx = re.compile(col["regex"])
            except re.error as exc:
                rx_err = str(exc)
        allowed = [str(x) for x in (col.get("valores_validos") or [])]
        aset = set(allowed)
        if allowed:
            dups = [a for a, k in collections.Counter(allowed).items() if k > 1]
            if dups:
                pending.append(f"{nome}: valores_validos repetidos: {', '.join(dups)}")
            if crx is not None:
                off = [a for a in allowed if not crx.fullmatch(a)]
                if off:
                    pending.append(f"{nome}: valores_validos que nao casam com a regex: {', '.join(off[:10])}")
        i = idx[nome]
        n_filled = tipo_ok_n = regex_ok_n = 0
        bad_type = collections.Counter()
        bad_rx = collections.Counter()
        out_list = collections.Counter()
        first_row = {}
        seen = collections.Counter()
        for excel_row, r in rows:
            v = r[i]
            if is_empty(v):
                continue
            n_filled += 1
            c = canon(v, tipo)
            seen[c] += 1
            fam = family(v)
            if type_ok(v, tipo):
                tipo_ok_n += 1
            else:
                bad_type[(c, fam)] += 1
                first_row.setdefault(("t", c, fam), excel_row)
            if crx is not None:
                if crx.fullmatch(c):
                    regex_ok_n += 1
                else:
                    bad_rx[(c, fam)] += 1
                    first_row.setdefault(("r", c, fam), excel_row)
            if allowed and c not in aset:
                out_list[(c, fam)] += 1
                first_row.setdefault(("l", c, fam), excel_row)
        n_empty = n_rows - n_filled
        conf = {
            "linhas": n_rows,
            "preenchidos": n_filled,
            "vazios": n_empty,
            "vazios_indevidos": n_empty if nulo == "NAO" else (0 if nulo == "SIM" else None),
            "tipo_ok": tipo_ok_n,
            "regex_ok": regex_ok_n if crx is not None else None,
            "exemplos_fora_tipo": [
                {"valor": short(c), "tipo_lido": fam, "contagem": n, "linha_excel": first_row[("t", c, fam)]}
                for (c, fam), n in bad_type.most_common(5)
            ],
            "exemplos_fora_regex": [
                {"valor": short(c), "tipo_lido": fam, "contagem": n, "linha_excel": first_row[("r", c, fam)]}
                for (c, fam), n in bad_rx.most_common(5)
            ],
        }
        if col.get("unico"):
            conf["duplicados"] = n_filled - len(seen)
        if allowed:
            conf["lista_ok"] = n_filled - sum(out_list.values())
            conf["ocorrencias_validos"] = {a: seen.get(a, 0) for a in allowed}
            conf["fora_da_lista_distintos"] = len(out_list)
            conf["fora_da_lista"] = [
                {"valor": short(c), "tipo_lido": fam, "contagem": n, "linha_excel": first_row[("l", c, fam)]}
                for (c, fam), n in out_list.most_common(15)
            ]
        if rx_err:
            conf["erro_regex"] = rx_err
        col["conformidade"] = conf

        issues = []
        if rx_err:
            issues.append(f"REGEX INVALIDA: {rx_err}")
            failures += 1
        if n_filled and tipo_ok_n < n_filled:
            issues.append(f"tipo {tipo_ok_n / n_filled * 100:.2f}% ({n_filled - tipo_ok_n} fora)")
        if crx is not None and n_filled and regex_ok_n < n_filled:
            issues.append(f"regex {regex_ok_n / n_filled * 100:.2f}% ({n_filled - regex_ok_n} fora)")
        if allowed and n_filled and conf["lista_ok"] < n_filled:
            issues.append(f"lista {conf['lista_ok'] / n_filled * 100:.2f}% "
                          f"({n_filled - conf['lista_ok']} fora, {len(out_list)} valores distintos)")
        if conf["vazios_indevidos"]:
            issues.append(f"vazios indevidos {conf['vazios_indevidos']}")
        if conf.get("duplicados"):
            issues.append(f"duplicados {conf['duplicados']}")
        if issues:
            ex = conf["exemplos_fora_regex"] or conf.get("fora_da_lista") or conf["exemplos_fora_tipo"]
            ex_s = ", ".join(f"{e['valor']!r}<{e['tipo_lido']}>x{e['contagem']}" for e in ex[:4])
            report.append(f"{nome}: " + " | ".join(issues) + (f"  ex: {ex_s}" if ex_s else ""))

    not_mapped = [n for n in data["header"] if n not in names_in_map]
    dup_names = [n for n, k in collections.Counter(names_in_map).items() if k > 1]
    mapping["verificado_em"] = now_iso()
    mapping["linhas"] = n_rows
    mapping["colunas_total"] = len(data["header"])
    save_json(map_path, mapping)

    print(f"Verificadas {len(names_in_map)} colunas mapeadas contra {n_rows} linhas da aba '{data['sheet']}'.")
    if not_mapped:
        print("AVISO: colunas da aba fora do mapeamento: " + ", ".join(not_mapped))
    if dup_names:
        print("AVISO: colunas repetidas no mapeamento: " + ", ".join(dup_names))
    if pending:
        print(f"PENDENTE ({len(pending)} colunas com campos vazios ou invalidos):")
        for p in pending:
            print(f"  - {p}")
    if report:
        print(f"Colunas com desvios ({len(report)}):")
        for line in report:
            print(f"  - {line}")
    else:
        print("Todas as colunas 100% conformes.")
    print(f"Conformidade gravada em {map_path}")
    if failures:
        sys.exit(1)


# --------------------------------------------------------------------------- render

def br_int(n) -> str:
    return f"{n:,}".replace(",", ".") if isinstance(n, int) else str(n)


def br_pct(ok, total) -> str:
    if ok is None or not total:
        return "—"
    if ok == total:
        return "100%"
    p = math.floor(ok / total * 1000) / 10
    return f"{p:.1f}".replace(".", ",") + "%"


def br_share(n, total) -> str:
    """Participacao com arredondamento normal (para distribuicoes, nao para conformidade)."""
    if n is None or not total:
        return "—"
    return f"{n / total * 100:.1f}".replace(".", ",") + "%"


def br_out(n, total) -> str:
    """% de desvio arredondada para cima: complemento exato de br_pct (100% - conformidade truncada).
    Um desvio nao nulo nunca aparece como 0,0%."""
    if n is None or not total:
        return "—"
    if n == 0:
        return "0%"
    if n == total:
        return "100%"
    tenths = -(-n * 1000 // total)
    return f"{tenths // 10},{tenths % 10}%"


def plural(n, singular, plural_) -> str:
    return f"{br_int(n)} {singular if n == 1 else plural_}"


def md_cell(text) -> str:
    if text is None:
        return ""
    s = str(text).replace("\r\n", "\n").replace("\r", "\n")
    s = s.replace("|", "\\|").replace("\n", "<br>")
    return s


def md_code(text) -> str:
    if text is None or text == "":
        return ""
    s = str(text)
    fence = "``" if "`" in s else "`"
    pad = " " if "`" in s else ""
    return md_cell(f"{fence}{pad}{s}{pad}{fence}")


TIPO_FAMILIA_PT = {"texto": "texto", "numero": "número", "booleano": "booleano", "data": "data", "hora": "hora"}


def describe_examples(examples) -> str:
    parts = []
    for e in examples:
        tag = TIPO_FAMILIA_PT.get(e.get("tipo_lido"), e.get("tipo_lido"))
        parts.append(f"{md_code(e['valor'])} ({tag}, {br_int(e['contagem'])}×, linha {e['linha_excel']})")
    return "; ".join(parts)


def render_md(mapping: dict) -> str:
    cols = mapping.get("colunas", [])
    arquivo = mapping.get("arquivo", "")
    aba = mapping.get("aba", "")
    lines = [f"# Mapeamento de dados — `{Path(arquivo).name}` › aba `{aba}`", ""]
    lines += ["| Item | Valor |", "|---|---|"]
    meta = [
        ("Arquivo", md_code(arquivo)),
        ("Aba", md_code(aba)),
        ("Linha do cabeçalho", str(mapping.get("linha_cabecalho", 1))),
        ("Linhas de dados", br_int(mapping.get("linhas", ""))),
        ("Colunas", br_int(mapping.get("colunas_total", len(cols)))),
        ("Granularidade", md_cell(mapping.get("granularidade", ""))),
        ("Gerado em", md_cell(mapping.get("gerado_em", ""))),
        ("Conformidade verificada em", md_cell(mapping.get("verificado_em", "não verificada"))),
    ]
    lines += [f"| {k} | {v} |" for k, v in meta]
    lines += [
        "",
        "> Tipos, valores esperados, regex e descrições foram **inferidos** a partir do nome das colunas e dos "
        "valores desta aba. Nenhuma outra aba ou documentação foi consultada.",
        "",
    ]
    achados = mapping.get("achados") or []
    if achados:
        lines += ["## Principais achados", ""] + [f"- {md_cell(a)}" for a in achados] + [""]
    lines += [
        "## Convenção das regex",
        "",
        "As regex (sintaxe Python `re`, aplicadas com *fullmatch*) validam a **representação textual canônica** "
        "de cada célula: inteiro `123`; decimal com ponto e sem separador de milhar `1234.5` (valor inteiro "
        "aparece sem casas, `24`); booleano `TRUE`/`FALSE`; data `AAAA-MM-DD`; data e hora `AAAA-MM-DD HH:MM:SS`; "
        "hora `HH:MM:SS`; texto exatamente como está na célula (sem remover espaços). "
        "A coluna *Conformidade* mostra a % de células preenchidas com o tipo nativo esperado, a % que casa com a "
        "regex e, nas colunas que são lista de valores, a % que está na lista de valores válidos.",
        "",
        "## Dicionário de colunas",
        "",
        "| # | Coluna | Tipo | Nulo | Valor esperado | Exemplo | Regex | Descrição | Conformidade (tipo · regex · lista) |",
        "|---|---|---|---|---|---|---|---|---|",
    ]
    list_cols = [c for c in cols if c.get("valores_validos")]
    for c in cols:
        conf = c.get("conformidade") or {}
        filled = conf.get("preenchidos")
        if conf:
            conf_s = f"{br_pct(conf.get('tipo_ok'), filled)} · {br_pct(conf.get('regex_ok'), filled)}"
            conf_s += f" · {br_pct(conf.get('lista_ok'), filled)}" if c.get("valores_validos") else " · —"
        else:
            conf_s = "não verificada"
        tipo = c.get("tipo", "")
        if c.get("unico"):
            tipo += " (único)"
        esperado = md_cell(c.get("valor_esperado", ""))
        if c.get("valores_validos"):
            esperado += (" " if esperado else "") + (
                f"[→ lista de {plural(len(c['valores_validos']), 'valor', 'valores')}](#lista-{safe_name(str(c.get('nome'))).lower()})")
        lines.append("| " + " | ".join([
            str(c.get("ordem", "")),
            md_code(c.get("nome")),
            md_cell(tipo),
            md_cell(c.get("nulo_permitido", "")),
            esperado,
            md_code(c.get("exemplo")),
            md_code(c.get("regex")),
            md_cell(c.get("descricao", "")),
            conf_s,
        ]) + " |")
    lines.append("")

    if list_cols:
        lines += [
            "## Listas de valores válidos",
            "",
            "Colunas cujo conteúdo é uma lista fechada de valores. Ocorrências e % são contadas sobre as células "
            "preenchidas; valores fora da lista aparecem logo abaixo de cada tabela.",
            "",
        ]
        for c in list_cols:
            conf = c.get("conformidade") or {}
            filled = conf.get("preenchidos") or 0
            occ = conf.get("ocorrencias_validos") or {}
            anchor = safe_name(str(c.get("nome"))).lower()
            lines.append(f'<a id="lista-{anchor}"></a>')
            lines.append("")
            lines.append(f"### {c.get('ordem')}. `{c.get('nome')}` — "
                         f"{plural(len(c['valores_validos']), 'valor válido', 'valores válidos')}")
            lines.append("")
            lines += ["| Valor válido | Ocorrências | % |", "|---|---:|---:|"]
            for v in c["valores_validos"]:
                n = occ.get(str(v))
                lines.append(f"| {md_code(v)} | {br_int(n) if n is not None else '—'} | {br_share(n, filled)} |")
            lines.append("")
            fora = conf.get("fora_da_lista") or []
            if conf and filled:
                n_out = filled - (conf.get("lista_ok") or 0)
                if n_out:
                    n_dist = conf.get("fora_da_lista_distintos", len(fora))
                    lines.append(
                        f"Fora da lista: {br_int(n_out)} {'célula' if n_out == 1 else 'células'} "
                        f"({br_out(n_out, filled)}) em {br_int(n_dist)} "
                        f"{'valor distinto' if n_dist == 1 else 'valores distintos'}. "
                        f"Mais frequentes: {describe_examples(fora[:8])}")
                else:
                    lines.append("Todas as células preenchidas estão na lista.")
                lines.append("")

    dev = []
    for c in cols:
        conf = c.get("conformidade") or {}
        filled = conf.get("preenchidos") or 0
        items = []
        if conf.get("erro"):
            items.append(f"Erro: {md_cell(conf['erro'])}")
        if conf.get("erro_regex"):
            items.append(f"Regex inválida: {md_cell(conf['erro_regex'])}")
        if filled and conf.get("tipo_ok") is not None and conf["tipo_ok"] < filled:
            n = filled - conf["tipo_ok"]
            items.append(f"Tipo diferente de `{c.get('tipo')}`: {br_int(n)} de {br_int(filled)} "
                         f"({br_out(n, filled)}). Exemplos: {describe_examples(conf.get('exemplos_fora_tipo', []))}")
        if filled and conf.get("regex_ok") is not None and conf["regex_ok"] < filled:
            n = filled - conf["regex_ok"]
            items.append(f"Fora da regex: {br_int(n)} de {br_int(filled)} ({br_out(n, filled)}). "
                         f"Exemplos: {describe_examples(conf.get('exemplos_fora_regex', []))}")
        if filled and conf.get("lista_ok") is not None and conf["lista_ok"] < filled:
            n = filled - conf["lista_ok"]
            items.append(f"Fora da lista de valores válidos: {br_int(n)} de {br_int(filled)} ({br_out(n, filled)}). "
                         f"Exemplos: {describe_examples((conf.get('fora_da_lista') or [])[:5])}")
        if conf.get("vazios_indevidos"):
            items.append(f"Vazios em coluna obrigatória: {br_int(conf['vazios_indevidos'])}")
        elif conf.get("vazios") and c.get("nulo_permitido") == "CONDICIONAL":
            items.append(f"Vazios (condicionais, não avaliados): {br_int(conf['vazios'])}")
        if conf.get("duplicados"):
            items.append(f"Valores repetidos em coluna única: {br_int(conf['duplicados'])}")
        if c.get("observacoes"):
            items.append(f"Observações: {md_cell(c['observacoes'])}")
        if items:
            dev.append((c, items))
    lines += ["## Desvios e observações por coluna", ""]
    if not dev:
        lines += ["Nenhum desvio encontrado.", ""]
    for c, items in dev:
        lines.append(f"### {c.get('ordem')}. `{c.get('nome')}`")
        lines.append("")
        lines += [f"- {it}" for it in items]
        lines.append("")
    return "\n".join(lines)


def xl_text(cell, value) -> None:
    if value is None:
        cell.value = None
        return
    if isinstance(value, str):
        value = ILLEGAL_CHARACTERS_RE.sub("", value)
    cell.value = value
    if isinstance(value, str) and value.startswith("="):
        cell.data_type = "s"


def examples_plain(examples) -> str:
    return "; ".join(f"{e['valor']!r} ({e.get('tipo_lido')}, {e['contagem']}x, linha {e['linha_excel']})"
                     for e in examples)


def render_xlsx(mapping: dict, path: Path) -> None:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Mapeamento"
    headers = ["Ordem", "Coluna", "Tipo", "Único", "Nulo permitido", "Valor esperado", "Exemplo", "Regex",
               "Descrição", "Preenchidos", "Vazios", "% tipo", "% regex", "Lista de valores", "% na lista",
               "Exemplos fora do padrão", "Observações"]
    widths = [7, 26, 11, 7, 12, 40, 22, 40, 50, 12, 9, 9, 9, 14, 10, 50, 45]
    pct_cols = (12, 13, 15)
    head_font = Font(bold=True, color="FFFFFF")
    head_fill = PatternFill("solid", fgColor="1F4E78")
    bad_fill = PatternFill("solid", fgColor="F8CBAD")
    wrap = Alignment(wrap_text=True, vertical="top")
    for j, h in enumerate(headers, 1):
        cell = ws.cell(row=1, column=j, value=h)
        cell.font = head_font
        cell.fill = head_fill
        cell.alignment = Alignment(wrap_text=True, vertical="center")
        ws.column_dimensions[get_column_letter(j)].width = widths[j - 1]
    for i, c in enumerate(mapping.get("colunas", []), 2):
        conf = c.get("conformidade") or {}
        filled = conf.get("preenchidos")
        p_tipo = (conf["tipo_ok"] / filled) if filled and conf.get("tipo_ok") is not None else None
        p_rx = (conf["regex_ok"] / filled) if filled and conf.get("regex_ok") is not None else None
        p_lista = (conf["lista_ok"] / filled) if filled and conf.get("lista_ok") is not None else None
        n_validos = len(c.get("valores_validos") or [])
        fora = (conf.get("exemplos_fora_regex") or conf.get("fora_da_lista")
                or conf.get("exemplos_fora_tipo") or [])[:5]
        row = [c.get("ordem"), c.get("nome"), c.get("tipo"), "SIM" if c.get("unico") else "NAO",
               c.get("nulo_permitido"), c.get("valor_esperado"), c.get("exemplo"), c.get("regex"),
               c.get("descricao"), filled, conf.get("vazios"), p_tipo, p_rx,
               f"{plural(n_validos, 'valor', 'valores')} (aba Valores_Validos)" if n_validos else None, p_lista,
               examples_plain(fora), c.get("observacoes")]
        for j, v in enumerate(row, 1):
            cell = ws.cell(row=i, column=j)
            xl_text(cell, v)
            cell.alignment = wrap
            if j in pct_cols and v is not None:
                cell.number_format = "0.00%"
                if v < 1:
                    cell.fill = bad_fill
            if j == 11 and conf.get("vazios_indevidos"):
                cell.fill = bad_fill
    ws.freeze_panes = "C2"
    last = len(mapping.get("colunas", [])) + 1
    ws.auto_filter.ref = f"A1:{get_column_letter(len(headers))}{max(last, 1)}"

    list_cols = [c for c in mapping.get("colunas", []) if c.get("valores_validos")]
    if list_cols:
        vs = wb.create_sheet("Valores_Validos")
        vheaders = ["Ordem", "Coluna", "Valor", "Situação", "Ocorrências", "% das preenchidas", "Tipo lido",
                    "1ª linha no Excel"]
        for j, (h, w) in enumerate(zip(vheaders, [7, 26, 40, 16, 12, 12, 11, 12]), 1):
            cell = vs.cell(row=1, column=j, value=h)
            cell.font = head_font
            cell.fill = head_fill
            vs.column_dimensions[get_column_letter(j)].width = w
        r = 2
        for c in list_cols:
            conf = c.get("conformidade") or {}
            filled = conf.get("preenchidos") or 0
            occ = conf.get("ocorrencias_validos") or {}
            entries = [(str(v), "válido", occ.get(str(v)), None, None) for v in c["valores_validos"]]
            entries += [(e["valor"], "fora da lista", e["contagem"], e.get("tipo_lido"), e.get("linha_excel"))
                        for e in (conf.get("fora_da_lista") or [])]
            for valor, situacao, n, tipo_lido, linha in entries:
                vals = [c.get("ordem"), c.get("nome"), valor, situacao, n,
                        (n / filled) if (n is not None and filled) else None, tipo_lido, linha]
                for j, v in enumerate(vals, 1):
                    cell = vs.cell(row=r, column=j)
                    xl_text(cell, v)
                    if j == 6 and v is not None:
                        cell.number_format = "0.00%"
                    if situacao != "válido":
                        cell.fill = bad_fill
                r += 1
        vs.freeze_panes = "C2"
        vs.auto_filter.ref = f"A1:H{max(r - 1, 1)}"

    rs = wb.create_sheet("Resumo")
    rs.column_dimensions["A"].width = 28
    rs.column_dimensions["B"].width = 110
    info = [
        ("Arquivo", mapping.get("arquivo")),
        ("Aba", mapping.get("aba")),
        ("Linha do cabeçalho", mapping.get("linha_cabecalho", 1)),
        ("Linhas de dados", mapping.get("linhas")),
        ("Colunas", mapping.get("colunas_total", len(mapping.get("colunas", [])))),
        ("Granularidade", mapping.get("granularidade")),
        ("Gerado em", mapping.get("gerado_em")),
        ("Conformidade verificada em", mapping.get("verificado_em", "não verificada")),
        ("Origem das descrições", "Inferidas a partir do nome das colunas e dos valores desta aba; "
                                  "nenhuma outra aba ou documentação foi consultada."),
        ("Convenção das regex", "Sintaxe Python re, aplicada com fullmatch sobre a representação canônica: "
                                "inteiro 123; decimal 1234.5 (ponto, sem milhar; valor inteiro sem casas); "
                                "booleano TRUE/FALSE; data AAAA-MM-DD; data e hora AAAA-MM-DD HH:MM:SS; "
                                "hora HH:MM:SS; texto exatamente como está na célula."),
    ]
    for k, a in enumerate(mapping.get("achados") or [], 1):
        info.append((f"Achado {k}", a))
    for i, (k, v) in enumerate(info, 1):
        ka = rs.cell(row=i, column=1, value=k)
        ka.font = Font(bold=True)
        ka.alignment = wrap
        vb = rs.cell(row=i, column=2)
        xl_text(vb, v)
        vb.alignment = wrap
    path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(path)


def cmd_render(args) -> None:
    map_path = Path(args.mapping)
    mapping = load_json(map_path)
    if args.out:
        out = Path(args.out)
    elif map_path.parent.name == "_work":
        out = map_path.parent.parent
    else:
        out = map_path.parent
    cols = mapping.get("colunas", [])
    if not any(c.get("conformidade") for c in cols):
        print("AVISO: o mapeamento ainda nao foi verificado (rode 'check' antes); a conformidade ficara em branco.")
    empty_desc = [c.get("nome") for c in cols if not str(c.get("descricao") or "").strip()]
    if empty_desc:
        print(f"AVISO: {len(empty_desc)} colunas sem descricao: " + ", ".join(empty_desc[:15])
              + ("..." if len(empty_desc) > 15 else ""))
    stem = safe_name(mapping.get("aba", map_path.stem.replace(".mapping", "")))
    md_path = out / f"{stem}.md"
    xlsx_path = out / f"{stem}.xlsx"
    out.mkdir(parents=True, exist_ok=True)
    md_path.write_text(render_md(mapping), encoding="utf-8")
    render_xlsx(mapping, xlsx_path)
    print(f"Markdown: {md_path}")
    print(f"Excel:    {xlsx_path}")


# --------------------------------------------------------------------------- main

def main(argv=None) -> None:
    ap = argparse.ArgumentParser(description="Mapeamento de uma aba Excel (skill excel-data-mapping).")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("list", help="lista as abas do arquivo")
    p.add_argument("xlsx")
    p.set_defaults(func=cmd_list)

    p = sub.add_parser("profile", help="perfila uma aba e gera o rascunho do mapeamento")
    p.add_argument("xlsx")
    p.add_argument("aba")
    p.add_argument("--header-row", type=int, default=1)
    p.add_argument("--out", help="pasta de saida (padrao: mapeamentos/<arquivo>)")
    p.add_argument("--force-mapping", action="store_true", help="recria o rascunho mesmo que o mapeamento exista")
    p.set_defaults(func=cmd_profile)

    p = sub.add_parser("check", help="verifica o mapeamento contra todos os valores da aba")
    p.add_argument("xlsx")
    p.add_argument("aba")
    p.add_argument("--mapping", required=True)
    p.add_argument("--header-row", type=int, default=None)
    p.set_defaults(func=cmd_check)

    p = sub.add_parser("render", help="gera o .md e o .xlsx a partir do mapeamento")
    p.add_argument("mapping")
    p.add_argument("--out", help="pasta de saida (padrao: pasta acima de _work)")
    p.set_defaults(func=cmd_render)

    args = ap.parse_args(argv)
    if getattr(args, "header_row", None) is not None and args.header_row < 1:
        die("--header-row deve ser >= 1")
    args.func(args)


if __name__ == "__main__":
    main()
