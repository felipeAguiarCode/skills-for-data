#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
excel_clean.py - de-paras para arrumar os dados de uma aba Excel (skill excel-data-cleaning).

Subcomandos:
  list     <xlsx>
      Lista as abas do arquivo com as dimensoes.
  sugerir  <xlsx> <aba> [--header-row N] [--out DIR] [--mapeamento JSON]
      Le a aba, infere o tipo e o dominio de cada coluna e sugere um de-para (valor original ->
      valor corrigido) para cada valor que parece sujo, com tipo de correcao, confianca e motivo.
      Tambem sugere valores recuperados de outra coluna da mesma linha, colunas trocadas e linhas
      repetidas, e lista as pendencias sem correcao automatica.
      Grava <out>/_work/<aba>.depara.json.
  cruzar   <depara.json> --coluna C [--id ID | --de V | --correcao T | --pendencia TRECHO]
           [--com C1 [C2 ...]] [--par COLUNA]
      Distribuicao de outras colunas da mesma aba nas linhas de um de-para ou de uma pendencia
      (evidencia para a revisao). --par acha, para cada linha, outra linha com o mesmo valor em
      COLUNA e mostra em que colunas as duas diferem (reimportacao, copia com texto sujo).
  aplicar  <depara.json> [--revisao JSON] [--out DIR]
      Junta as sugestoes com a revisao do Claude (<aba>.revisao.json ao lado do depara.json),
      aplica os de-paras aprovados numa copia da aba e gera:
        <out>/<aba>.depara.md      todos os de-paras, pendencias e antes x depois
        <out>/<aba>.tratado.xlsx   Resumo + aba tratada + De_Para + Pendencias + Alteracoes
                                   (+ Linhas_Removidas)

Usa somente openpyxl + biblioteca padrao. Nunca altera o arquivo de origem.
"""
from __future__ import annotations

import argparse
import collections
import datetime as dt
import difflib
import hashlib
import json
import math
import re
import sys
import unicodedata
from decimal import Decimal, InvalidOperation
from pathlib import Path

try:
    import openpyxl
    from openpyxl.cell import WriteOnlyCell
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

VERSAO = 1

# --------------------------------------------------------------------------- catalogo de correcoes

CORRECOES = {
    "espacos": ("Espaços e invisíveis",
                "Remove espaços nas pontas, espaços duplos, tabulações, quebras de linha raras e caracteres "
                "invisíveis (NBSP, largura zero)."),
    "nulo_textual": ("Nulo escrito como texto",
                     "NULL, N/A, '-', 'nao informado', só espaços e erros de fórmula viram célula vazia."),
    "encoding": ("Acentuação corrompida", "Desfaz texto UTF-8 lido como Latin-1 (JosÃ© → José)."),
    "caixa_acento": ("Caixa, acento ou pontuação",
                     "Variante de um valor válido que só muda em maiúsculas, acentos, espaços ou pontuação."),
    "sinonimo": ("Sinônimo ou tradução",
                 "Nome, sigla ou símbolo equivalente a um valor válido da coluna (Brasil → BR, US$ → USD, "
                 "miles → MI)."),
    "grafia_parecida": ("Erro de digitação",
                        "Valor raro quase igual a um valor válido frequente (O no lugar de 0, letra a mais)."),
    "prefixo_extra": ("Palavra a mais",
                      "Valor válido com uma ou duas palavras a mais na frente (Ferrari 360 Spider → 360 Spider)."),
    "caixa_nome": ("Maiúsculas em nome",
                   "Nome todo em maiúsculas ou minúsculas numa coluna em que os nomes vêm com iniciais "
                   "maiúsculas."),
    "caixa_codigo": ("Maiúsculas em código", "Código em minúsculas numa coluna de códigos em maiúsculas."),
    "email": ("E-mail", "[at] → @, minúsculas e mais de um e-mail na mesma célula."),
    "numero_texto": ("Número gravado como texto",
                     "1.234,56 · 1,234.56 · USD 1,234.56 · 15% viram número."),
    "data_texto": ("Data gravada como texto",
                   "31/08/2024 · 2024-08-31 · número serial do Excel viram data."),
    "booleano_texto": ("Booleano gravado como texto", "sim/yes/1 → VERDADEIRO; não/no/0 → FALSO."),
    "sinal_invertido": ("Sinal invertido",
                        "Negativo numa coluna positiva cujo valor absoluto é válido (-12 → 12)."),
    "escala": ("Escala ×100", "Valor 100 vezes maior (ou menor) que um valor válido da lista (5 → 0,05)."),
    "sentinela": ("Código de preenchimento", "Sentinela (999, 00000, ZZ, -1, 1900-01-01) vira célula vazia."),
    "outra_coluna": ("Recuperado de outra coluna",
                     "Valor ruim ou vazio preenchido a partir de outra coluna da mesma linha que o determina "
                     "(concessionaria_nome → concessionaria_id)."),
    "valor_unico": ("Único valor válido",
                    "Valor fora da lista numa coluna que tem um único valor válido (Lamborghini numa base só de "
                    "Ferrari). Confiança baixa: precisa de evidência na revisão."),
    "fora_do_dominio": ("Fora da lista",
                        "Valor que não pertence à lista de valores da coluna e não tem correção automática."),
    "tipo_invalido": ("Não converte",
                      "Valor que não converte para o tipo da coluna (data inexistente, texto numa coluna "
                      "numérica)."),
    "manual": ("De-para da revisão", "De-para incluído pelo Claude na revisão, com evidência."),
    "colunas_trocadas": ("Colunas trocadas", "Duas colunas com os valores invertidos na mesma linha."),
    "linha_duplicada": ("Linha repetida",
                        "Linha igual a uma anterior em todas as colunas, exceto identificadores técnicos."),
}
ORDEM_CORRECAO = {k: i for i, k in enumerate(CORRECOES)}
ACAO_ROTULO = {"corrigir": "corrigir", "anular": "esvaziar", "revisar": "revisar"}
CONF_ORDEM = {"alta": 0, "media": 1, "baixa": 2, "revisão": 3}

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
MOJIBAKE_RX = re.compile("[\u00c3\u00c2][\u0080-\u00bf\u2018-\u201e\u2020-\u2022\u2026\u2030\u2039\u203a"
                         "\u20ac\u2122\u0152\u0153\u0160\u0161\u0178\u017d\u017e\u0192\u02c6\u02dc]"
                         "|\u00e2\u20ac|\ufffd")
NUM_SENTINELS = {-1, -9, -99, -999, -9999, 999, 9999, 99999, 999999, 9999999}
DATE_SENTINELS = {(1899, 12, 30), (1899, 12, 31), (1900, 1, 1), (1970, 1, 1),
                  (2099, 12, 31), (2999, 12, 31), (9999, 12, 31)}
INVISIVEIS_REMOVER = "\u200b\u200c\u200d\u2060\ufeff"
EMAIL_RX = re.compile(r"^[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$")
AT_RX = re.compile(r"\[at\]|\(at\)|\{at\}|<at>", re.I)
KEY_NAME_RX = re.compile(
    r"(?:^|[_\W])(?:id|cod|codigo|código|chave|key|uuid|guid|vin|chassi|placa|cpf|cnpj|matricula|"
    r"matrícula|protocolo|nf|nota)(?:$|[_\W])|_id$|^id_", re.I)
WORDS_RX = re.compile(r"[^\W\d_]+(?:[ '\-.]+[^\W\d_]+)*\.?")
NOME_RX = re.compile(r"[^\W_]+(?:[ '\-.]+[^\W_]+)*\.?")
BOOL_TRUE = {"sim", "s", "yes", "y", "true", "verdadeiro", "v", "t", "1"}
BOOL_FALSE = {"nao", "não", "n", "no", "false", "falso", "f", "0"}
PARTICULAS = {"da", "das", "de", "do", "dos", "e", "di", "del", "della", "van", "von", "der", "la", "le", "du"}
MOEDAS_ISO = ("USD|BRL|EUR|GBP|JPY|AED|CHF|CAD|AUD|CNY|MXN|ARS|CLP|COP|PEN|INR|KRW|HKD|SGD|ZAR|UYU")
MOEDA_RX = re.compile(
    r"^(?:(?P<c1>%s|R\$|US\$|U\$|C\$|A\$|\$|€|£|¥)\s*(?P<n1>[-+(]?\s*[\d.,\s]*\d\)?)"
    r"|(?P<n2>[-+(]?\s*[\d.,\s]*\d\)?)\s*(?P<c2>%s|€|£))$" % (MOEDAS_ISO, MOEDAS_ISO), re.I)
ISO_DATA_RX = re.compile(r"^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?$")
DMY_RX = re.compile(r"^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$")
HORA_RX = re.compile(r"^(\d{1,2}):(\d{2})(?::(\d{2}))?$")

# Grupos de equivalencia: o primeiro termo e o "nome" do grupo. Usados so em colunas de lista, e so quando
# a coluna ja tem um valor do mesmo grupo (nunca introduz um valor novo).
SINONIMOS = [
    ("BR", "BRA", "Brasil", "Brazil"),
    ("US", "USA", "EUA", "Estados Unidos", "United States", "United States of America",
     "Estados Unidos da America"),
    ("GB", "GBR", "UK", "Reino Unido", "United Kingdom", "Inglaterra", "England", "Great Britain", "Gra-Bretanha"),
    ("JP", "JPN", "Japao", "Japan", "Japon"),
    ("AE", "ARE", "UAE", "EAU", "Emirados Arabes Unidos", "Emirados Arabes", "United Arab Emirates", "Emirates"),
    ("IT", "ITA", "Italia", "Italy"),
    ("DE", "DEU", "Alemanha", "Germany", "Deutschland", "Alemania"),
    ("FR", "FRA", "Franca", "France", "Francia"),
    ("ES", "ESP", "Espanha", "Spain", "Espana"),
    ("PT", "PRT", "Portugal"),
    ("AR", "ARG", "Argentina"),
    ("MX", "MEX", "Mexico"),
    ("CA", "CAN", "Canada"),
    ("CN", "CHN", "China"),
    ("IN", "IND", "India"),
    ("CH", "CHE", "Suica", "Switzerland", "Suiza", "Schweiz"),
    ("NL", "NLD", "Holanda", "Paises Baixos", "Netherlands", "Holland"),
    ("BE", "BEL", "Belgica", "Belgium"),
    ("CL", "CHL", "Chile"),
    ("CO", "COL", "Colombia"),
    ("PE", "PER", "Peru"),
    ("UY", "URY", "Uruguai", "Uruguay"),
    ("PY", "PRY", "Paraguai", "Paraguay"),
    ("AU", "AUS", "Australia"),
    ("KR", "KOR", "Coreia do Sul", "South Korea", "Korea"),
    ("ZA", "ZAF", "Africa do Sul", "South Africa"),
    ("IE", "IRL", "Irlanda", "Ireland"),
    ("SE", "SWE", "Suecia", "Sweden"),
    ("DK", "DNK", "Dinamarca", "Denmark"),
    ("AT", "AUT", "Austria"),
    ("SG", "SGP", "Singapura", "Singapore"),
    ("HK", "HKG", "Hong Kong"),
    ("SA", "SAU", "Arabia Saudita", "Saudi Arabia"),
    ("USD", "US$", "U$", "$", "Dolar", "Dolares", "Dollar", "Dollars", "US Dollar", "Dolar americano"),
    ("BRL", "R$", "Real", "Reais", "Real brasileiro"),
    ("EUR", "€", "Euro", "Euros"),
    ("GBP", "£", "Libra", "Libras", "Pound", "Pounds", "Libra esterlina", "Sterling"),
    ("JPY", "¥", "Iene", "Ienes", "Yen", "Yens"),
    ("AED", "Dirham", "Dirhams", "Dirham dos Emirados"),
    ("CHF", "Franco suico", "Swiss franc"),
    ("CAD", "C$", "Dolar canadense", "Canadian dollar"),
    ("AUD", "A$", "Dolar australiano", "Australian dollar"),
    ("CNY", "RMB", "Yuan", "Renminbi"),
    ("MXN", "Peso mexicano"),
    ("ARS", "Peso argentino"),
    ("INR", "Rupia", "Rupee"),
    ("KM", "Kms", "Quilometro", "Quilometros", "Kilometro", "Kilometros", "Kilometer", "Kilometers",
     "Kilometre", "Kilometres"),
    ("MI", "Mile", "Miles", "Milha", "Milhas"),
    ("KG", "Quilo", "Quilos", "Quilograma", "Quilogramas", "Kilogram", "Kilograms", "Kilo", "Kilos"),
    ("SIM", "S", "Yes", "Y", "True", "Verdadeiro"),
    ("NAO", "N", "No", "False", "Falso"),
]

# --------------------------------------------------------------------------- utilidades


def die(msg: str, code: int = 2) -> None:
    sys.stderr.write(f"ERRO: {msg}\n")
    sys.exit(code)


def aviso(msg: str) -> None:
    print(f"AVISO: {msg}")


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
    if isinstance(v, Decimal):
        if v == v.to_integral_value():
            return str(int(v))
        return format(v.normalize(), "f")
    if isinstance(v, dt.datetime):
        d = f"{v.year:04d}-{v.month:02d}-{v.day:02d}"
        return d if is_midnight(v) else f"{d} {v.hour:02d}:{v.minute:02d}:{v.second:02d}"
    if isinstance(v, dt.date):
        return f"{v.year:04d}-{v.month:02d}-{v.day:02d}"
    if isinstance(v, dt.time):
        return f"{v.hour:02d}:{v.minute:02d}:{v.second:02d}"
    return str(v)


def key_of(v) -> tuple:
    return ("vazio", "") if is_empty(v) else (family(v), canon(v))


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


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def default_out(xlsx: Path) -> Path:
    return Path("tratamento") / safe_name(xlsx.stem)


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


def norm_key(s: str) -> str:
    s = unicodedata.normalize("NFKD", s.strip().casefold())
    s = "".join(c for c in s if not unicodedata.combining(c))
    return re.sub(r"[^0-9a-z]+", "", s)


def digits_of(s: str) -> str:
    return re.sub(r"\D", "", s)


def edit_size(a: str, b: str) -> int:
    sm = difflib.SequenceMatcher(None, a, b)
    return sum(max(i2 - i1, j2 - j1) for op, i1, i2, j1, j2 in sm.get_opcodes() if op != "equal")


VISIVEL = {"\t": "⇥", "\n": "↵", "\r": "↵", "\u00a0": "⍽", "\u200b": "∅", "\u200c": "∅", "\u200d": "∅",
           "\u2060": "∅", "\ufeff": "∅"}


def visivel(v) -> str:
    """Texto com espacos nas pontas e caracteres invisiveis a mostra (· ⇥ ↵ ⍽ ∅)."""
    if not isinstance(v, str):
        return canon(v)
    if v.strip(" ") == "":
        return "·" * len(v)
    lead = len(v) - len(v.lstrip(" "))
    trail = len(v) - len(v.rstrip(" "))
    core = v[lead:len(v) - trail]
    return "·" * lead + "".join(VISIVEL.get(ch, ch) for ch in core) + "·" * trail


def is_key_column(nome: str, ratio: float) -> bool:
    return ratio >= 0.99 or (ratio >= 0.9 and bool(KEY_NAME_RX.search(nome)))


def rare_values(counter: collections.Counter):
    """Valores raros numa coluna de poucos valores. Retorna {valor: motivo}."""
    total = sum(counter.values())
    pool = list(counter.items())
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
            out[v] = (f"valor isolado ({br_share(n, total)}) numa coluna dominada por "
                      f"{plural(len(main), 'valor', 'valores')} ≥ 5%")
        elif s < 0.005 and n < 0.2 * median:
            out[v] = f"valor raro ({br_int(n)} ocorrências; típico ≈ {br_int(round(median))})"
    return out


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


def shape(s: str) -> tuple:
    key = []
    for kind, text in tokenize(s):
        if kind == "L":
            key.append("LU" if text.isupper() else ("Ll" if text.islower() else "LM"))
        elif kind == "P":
            key.append(text)
        else:
            key.append(kind)
    return tuple(key)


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


# --------------------------------------------------------------------------- limpeza e conversoes


_CP1252 = {}
for _b in range(0x80, 0x100):
    try:
        _CP1252[bytes([_b]).decode("cp1252")] = _b
    except UnicodeDecodeError:
        _CP1252[chr(_b)] = _b
_CONT = "[" + "".join(re.escape(ch) for ch, b in _CP1252.items() if 0x80 <= b <= 0xBF) + "]"
MOJI_SEQ_RX = re.compile(f"[Â-ß]{_CONT}|[à-ï]{_CONT}{{2}}|[ð-ô]{_CONT}{{3}}")


def _desfaz(m) -> str:
    seg = m.group(0)
    try:
        return bytes(_CP1252.get(ch, ord(ch)) for ch in seg).decode("utf-8")
    except (UnicodeDecodeError, ValueError):
        return seg


def fix_mojibake(s: str) -> str:
    """Desfaz UTF-8 lido como cp1252/Latin-1 trecho a trecho (funciona mesmo com acentos corretos no texto)."""
    if not MOJIBAKE_RX.search(s):
        return s
    cur = s
    for _ in range(2):
        novo = MOJI_SEQ_RX.sub(_desfaz, cur)
        if novo == cur:
            break
        cur = novo
        if not MOJIBAKE_RX.search(cur):
            break
    return cur


def clean_spaces(s: str, keep_newlines: bool) -> str:
    t = s.translate({ord(ch): None for ch in INVISIVEIS_REMOVER})
    t = t.replace("\u00a0", " ").replace("\t", " ").replace("\r\n", "\n").replace("\r", "\n")
    if keep_newlines:
        lines = [re.sub(r" {2,}", " ", ln).strip() for ln in t.split("\n")]
        return "\n".join(lines).strip("\n ")
    return re.sub(r"\s+", " ", t).strip()


def describe_spaces(s: str, keep_newlines: bool) -> str:
    partes = []
    if s != s.strip(" \t\n\r\u00a0"):
        partes.append("espaços nas pontas")
    if any(ch in s for ch in INVISIVEIS_REMOVER) or "\u00a0" in s:
        partes.append("caractere invisível (NBSP ou largura zero)")
    if "\t" in s:
        partes.append("tabulação")
    if not keep_newlines and ("\n" in s.strip() or "\r" in s.strip()):
        partes.append("quebra de linha")
    if "  " in s.strip():
        partes.append("espaços duplos")
    return " + ".join(partes) or "espaços"


def grupos_sinonimo(t: str) -> set:
    out = set()
    for k in (norm_key(t), t.strip().casefold()):
        if k:
            out |= SIN_INDEX.get(k, set())
    return out


SIN_INDEX = collections.defaultdict(set)
for _gi, _grupo in enumerate(SINONIMOS):
    for _alias in _grupo:
        for _k in (norm_key(_alias), _alias.strip().casefold()):
            if _k:
                SIN_INDEX[_k].add(_gi)


def chave_confusao(t: str) -> str:
    """norm_key com O/0 e I/l/1 trocados quando encostados em digitos."""
    k = norm_key(t)
    prev = None
    while prev != k:
        prev = k
        k = re.sub(r"(?<=\d)o|o(?=\d)", "0", k)
        k = re.sub(r"(?<=\d)[il]|[il](?=\d)", "1", k)
    return k


def parse_numero(t: str):
    """Texto -> (Decimal, forma, alternativa_ou_None, moeda, percentual) ou None."""
    s = t.strip().replace("\u00a0", " ")
    moeda = None
    m = MOEDA_RX.match(s)
    if m:
        moeda = (m.group("c1") or m.group("c2")).upper()
        s = (m.group("n1") or m.group("n2")).strip()
    pct = False
    if s.endswith("%"):
        pct = True
        s = s[:-1].strip()
    neg = False
    if s.startswith("(") and s.endswith(")"):
        neg, s = True, s[1:-1].strip()
    if s[:1] in "+-":
        neg = neg or s[0] == "-"
        s = s[1:].strip()
    s = s.replace(" ", "")
    if not s or not re.fullmatch(r"[\d.,]+", s) or not s[0].isdigit():
        return None
    alt = None
    if re.fullmatch(r"\d+", s):
        val, forma = s, "simples"
    elif re.fullmatch(r"\d+\.\d+", s):
        val, forma = s, "simples"
        if re.fullmatch(r"\d{1,3}\.\d{3}", s):
            alt = s.replace(".", "")
    elif re.fullmatch(r"\d+,\d+", s):
        val, forma = s.replace(",", "."), "br"
        if re.fullmatch(r"\d{1,3},\d{3}", s):
            alt = s.replace(",", "")
    elif re.fullmatch(r"\d{1,3}(?:\.\d{3})+(?:,\d+)?", s):
        val, forma = s.replace(".", "").replace(",", "."), "br"
    elif re.fullmatch(r"\d{1,3}(?:,\d{3})+(?:\.\d+)?", s):
        val, forma = s.replace(",", ""), "us"
    else:
        return None
    try:
        d = Decimal(val)
        a = Decimal(alt) if alt is not None else None
    except InvalidOperation:
        return None
    if neg:
        d = -d
        a = -a if a is not None else None
    return d, forma, a, moeda, pct


def numero_formatado(t: str) -> bool:
    """Texto que so pode ser numero (com milhar, virgula decimal, moeda ou %), nao um codigo so de digitos."""
    p = parse_numero(t)
    return bool(p) and (p[1] in ("br", "us") or p[3] is not None or p[4])


def data_partes(t: str):
    m = ISO_DATA_RX.match(t)
    if m:
        y, mo, d, hh, mi, ss = m.groups()
        return ("iso", int(y), int(mo), int(d), hh, mi, ss)
    m = DMY_RX.match(t)
    if m:
        a, b, y, hh, mi, ss = m.groups()
        yy = int(y)
        if len(y) == 2:
            yy += 2000 if yy <= (dt.date.today().year % 100) + 10 else 1900
        return ("dmy", int(a), int(b), yy, hh, mi, ss)
    return None


def montar_data(p, ordem: str, tipo: str):
    """Partes -> date/datetime. Levanta ValueError para data inexistente."""
    kind = p[0]
    if kind == "iso":
        _, y, mo, d, hh, mi, ss = p
    else:
        _, a, b, y, hh, mi, ss = p
        d, mo = (a, b) if ordem == "dmy" else (b, a)
    if hh is not None:
        val = dt.datetime(y, mo, d, int(hh), int(mi), int(ss or 0))
        return val if tipo == "data_hora" else (val if (val.hour or val.minute or val.second) else val.date())
    base = dt.date(y, mo, d)
    return dt.datetime(y, mo, d) if tipo == "data_hora" else base


def num_value(x, tipo: str):
    """Decimal/float -> int (se a coluna e inteira e o valor e inteiro) ou float."""
    d = x if isinstance(x, Decimal) else Decimal(repr(float(x)))
    if d == d.to_integral_value() and (tipo == "inteiro" or abs(d) < Decimal("1e15")):
        if tipo == "inteiro":
            return int(d)
    return float(d)


def canon_num(x) -> str:
    return canon(round(float(x), 10))


def tipo_de(v) -> str:
    if v is None:
        return "vazio"
    if isinstance(v, bool):
        return "booleano"
    if isinstance(v, int):
        return "inteiro"
    if isinstance(v, float):
        return "decimal"
    if isinstance(v, dt.datetime):
        return "data_hora"
    if isinstance(v, dt.date):
        return "data"
    if isinstance(v, dt.time):
        return "hora"
    return "texto"


def valor_tipado(s, tipo: str):
    """Valor canonico (string do JSON) -> valor Python do tipo indicado."""
    if s is None or tipo in (None, "vazio"):
        return None
    if tipo == "texto":
        return str(s)
    if tipo == "inteiro":
        return int(Decimal(str(s)))
    if tipo == "decimal":
        return float(Decimal(str(s)))
    if tipo == "booleano":
        k = str(s).strip().casefold()
        if k in ("true", "verdadeiro", "1", "sim"):
            return True
        if k in ("false", "falso", "0", "nao", "não"):
            return False
        raise ValueError(f"booleano invalido: {s}")
    if tipo == "data":
        return dt.date.fromisoformat(str(s)[:10])
    if tipo == "data_hora":
        t = str(s)
        return dt.datetime.fromisoformat(t if len(t) > 10 else t + " 00:00:00")
    if tipo == "hora":
        return dt.time.fromisoformat(str(s))
    raise ValueError(f"tipo desconhecido: {tipo}")


def tipo_ok(v, tipo: str) -> bool:
    if is_empty(v):
        return False
    if tipo == "texto":
        return isinstance(v, str)
    if tipo == "inteiro":
        return isinstance(v, (int, float)) and not isinstance(v, bool) and float(v).is_integer()
    if tipo == "decimal":
        return isinstance(v, (int, float)) and not isinstance(v, bool)
    if tipo in ("data", "data_hora"):
        return isinstance(v, (dt.datetime, dt.date))
    if tipo == "booleano":
        return isinstance(v, bool)
    if tipo == "hora":
        return isinstance(v, dt.time)
    return True


def titulo_nome(t: str) -> str:
    partes = re.split(r"([ \-'])", t.lower())
    out, primeira = [], True
    for p in partes:
        if p in (" ", "-", "'") or p == "":
            out.append(p)
            continue
        if not primeira and p in PARTICULAS:
            out.append(p)
        else:
            out.append(p[:1].upper() + p[1:])
        primeira = False
    return "".join(out)


def e_nome_titulo(t: str) -> bool:
    for w in re.split(r"[ \-']+", t):
        if not w:
            continue
        if w in PARTICULAS:
            continue
        if not (w[:1].isupper() and w[1:] == w[1:].lower()):
            return False
    return True


def consertar_email(t: str):
    s, passos = t.strip(), []
    s2 = re.sub(r"\s*(?:\[at\]|\(at\)|\{at\}|<at>)\s*", "@", s, flags=re.I)
    if s2 != s:
        passos.append("[at] trocado por @")
        s = s2
    s2 = re.sub(r"\s*(?:\[dot\]|\(dot\)|\{dot\})\s*", ".", s, flags=re.I)
    if s2 != s:
        passos.append("[dot] trocado por ponto")
        s = s2
    s2 = re.sub(r"^mailto:", "", s, flags=re.I)
    if s2 != s:
        passos.append("prefixo mailto: removido")
        s = s2
    parts = [p.strip(".") for p in re.split(r"[;,\s]+", s) if p.strip(".")]
    validos = [p for p in parts if EMAIL_RX.fullmatch(p)]
    if not validos:
        return None
    if len(parts) > 1:
        passos.append(f"{len(parts)} e-mails na célula; mantido o primeiro válido")
    return validos[0], passos


# --------------------------------------------------------------------------- perfil das colunas


class Col:
    def __init__(self, idx: int, nome: str):
        self.idx, self.ordem, self.nome = idx, idx + 1, nome
        self.letra = get_column_letter(idx + 1)
        self.tipo, self.perfil = "texto", "texto livre"
        self.preenchidos = self.vazios = self.distintos = 0
        self.tipo_ok = 0
        self.dic = None
        self.notas = []
        self.keep_newlines = False
        # lista
        self.dominio, self.dominio_set, self.dominio_contagem = [], set(), collections.Counter()
        self.mapa_lista, self.fora, self.sentinelas = {}, {}, {}
        self.dominio_dado = False
        # texto
        self.nomes_titulo = False
        self.email_minusculo = False
        self.formas, self.forma_exemplo = None, None
        self.emails_raros = False
        # numero
        self.faixa = None
        self.faixa_pos = None
        self.positiva = False
        self.zero_raro = False
        self.fences = None
        self.fracao = False
        # data
        self.ordem_data, self.ordem_confirmada = "dmy", False
        self.obrigatoria = False

    def resumo(self) -> dict:
        d = {"ordem": self.ordem, "nome": self.nome, "letra": self.letra, "tipo": self.tipo, "perfil": self.perfil,
             "preenchidos": self.preenchidos, "vazios": self.vazios, "distintos": self.distintos,
             "tipo_ok": self.tipo_ok, "notas": self.notas}
        if self.perfil == "lista" and self.dominio:
            d["dominio"] = [{"valor": v, "ocorrencias": self.dominio_contagem.get(v, 0)}
                            for v in sorted(self.dominio, key=lambda x: -self.dominio_contagem.get(x, 0))][:80]
            d["dominio_total"] = len(self.dominio)
            d["dominio_do_dicionario"] = self.dominio_dado
        return d


def limpar_texto(col: Col, s: str):
    fixes, t = [], s
    f = fix_mojibake(t)
    if f != t:
        fixes.append("encoding")
        t = f
    u = clean_spaces(t, col.keep_newlines)
    if u != t:
        fixes.append("espacos")
        t = u
    return t, fixes


def nulo_texto(t: str) -> bool:
    k = t.strip().casefold()
    return k == "" or k in NULL_MARKERS or k in EXCEL_ERRORS


def inferir_tipo(rest) -> str:
    if not rest:
        return "texto"
    fam = collections.Counter(family(v) for v in rest)
    dom = fam.most_common(1)[0][0]
    total = len(rest)
    texts = collections.Counter(v.strip() for v in rest if isinstance(v, str))
    if dom == "texto":
        n_num = sum(c for t, c in texts.items() if numero_formatado(t))
        n_dat = sum(c for t, c in texts.items() if data_partes(t) is not None)
        n_bool = sum(c for t, c in texts.items() if t.casefold() in BOOL_TRUE | BOOL_FALSE)
        if n_num and fam["numero"] + n_num >= 0.8 * total:
            dom = "numero"
        elif n_dat and fam["data"] + n_dat >= 0.8 * total:
            dom = "data"
        elif fam["booleano"] and fam["booleano"] + n_bool >= 0.8 * total:
            dom = "booleano"
    if dom == "numero":
        nums = [float(v) for v in rest if family(v) == "numero"]
        for t, c in texts.items():
            p = parse_numero(t)
            if p:
                nums.extend([float(p[0])] * c)
        non_int = sum(1 for x in nums if not float(x).is_integer())
        return "inteiro" if non_int <= 0.01 * max(1, len(nums)) else "decimal"
    if dom == "data":
        dts = [v for v in rest if family(v) == "data"]
        non_mid = sum(1 for v in dts if not is_midnight(v))
        return "data" if non_mid <= 0.01 * max(1, len(dts)) else "data_hora"
    if dom in ("booleano", "hora"):
        return dom
    return "texto"


def sentinela_texto(t: str, count: int, total: int, distinct: int):
    tf = t.casefold()
    if tf in SENTINEL_WORDS:
        return f"texto de preenchimento '{t}'"
    if SENTINEL_RX.fullmatch(t) and count < 0.05 * total:
        return "código sentinela (só 9)"
    if ZERO_RX.fullmatch(t) and count < 0.05 * total and distinct > 2:
        return "código sentinela (só 0)"
    return None


def perfilar(col: Col, valores, n_rows: int) -> None:
    filled = [v for v in valores if not is_empty(v)]
    col.preenchidos, col.vazios = len(filled), n_rows - len(filled)
    col.distintos = len({key_of(v) for v in filled})
    rest = [v for v in filled if not (isinstance(v, str) and nulo_texto(v))]
    dic = col.dic or {}
    col.tipo = dic.get("tipo") or inferir_tipo(rest)
    if col.tipo not in ("texto", "inteiro", "decimal", "data", "data_hora", "booleano", "hora"):
        col.tipo = inferir_tipo(rest)
    col.tipo_ok = sum(1 for v in filled if tipo_ok(v, col.tipo))
    nulo = (dic.get("nulo_permitido") or "").upper()
    col.obrigatoria = nulo == "NAO" or (not nulo and n_rows >= 20 and col.vazios > 0
                                        and col.preenchidos >= 0.98 * n_rows)
    if col.obrigatoria and col.vazios and not nulo:
        col.notas.append(f"preenchida em {br_share(col.preenchidos, n_rows)} das linhas: vazio parece falha")
    if not rest:
        col.perfil = "vazia" if not filled else "só nulos"
        return
    if col.tipo == "texto":
        perfilar_texto(col, [v for v in rest if isinstance(v, str)], dic)
    elif col.tipo in ("inteiro", "decimal"):
        perfilar_numero(col, rest, dic)
    elif col.tipo in ("data", "data_hora"):
        perfilar_data(col, rest)
    else:
        col.perfil = col.tipo


def perfilar_texto(col: Col, strs, dic: dict) -> None:
    n = len(strs)
    if not n:
        return
    col.keep_newlines = sum(1 for s in strs if "\n" in s.strip()) > 0.05 * n
    cleaned = collections.Counter()
    for s in strs:
        cleaned[limpar_texto(col, s)[0]] += 1
    cleaned.pop("", None)
    for t in [t for t in cleaned if nulo_texto(t)]:
        cleaned.pop(t)
    distinct = len(cleaned)
    raw_ratio = len(set(strs)) / n
    emails = sum(c for t, c in cleaned.items() if EMAIL_RX.fullmatch(t) or AT_RX.search(t)
                 or (t.count("@") >= 1 and " " not in t))
    validos = dic.get("valores_validos")
    if validos:
        col.perfil = "lista"
    elif distinct == 1 and n >= 2:
        col.perfil = "constante"
    elif dic.get("unico") or is_key_column(col.nome, raw_ratio):
        col.perfil = "chave"
    elif emails >= 0.8 * n:
        col.perfil = "e-mail"
    elif n >= 20 and distinct <= 200 and distinct <= 0.5 * n:
        col.perfil = "lista"
    if col.perfil == "lista":
        construir_lista(col, cleaned, [canon(v) if not isinstance(v, str) else v for v in validos] if validos else None)
        return
    col.emails_raros = emails < 0.05 * n
    if col.perfil == "e-mail":
        ok = [t for t in cleaned if EMAIL_RX.fullmatch(t)]
        low = sum(cleaned[t] for t in ok if t == t.lower())
        col.email_minusculo = bool(ok) and low >= 0.95 * sum(cleaned[t] for t in ok)
        return
    # forma dominante (codigos e chaves)
    shapes, example = collections.Counter(), {}
    for t, c in cleaned.items():
        k = shape(t)
        shapes[k] += c
        example.setdefault(k, t)
    total = sum(shapes.values())
    chosen, cum = [], 0
    for k, c in shapes.most_common():
        if chosen and (cum / total >= 0.97 or c / total < 0.03 or len(chosen) >= 6):
            break
        chosen.append(k)
        cum += c
    if chosen:
        top = chosen[0]
        code_like = any(tok == "D" or (len(tok) == 1 and not tok.isalnum() and not tok.isspace()) for tok in top)
        if cum / total >= 0.9 and code_like:
            col.formas, col.forma_exemplo = set(chosen), example[top]
            if col.perfil == "texto livre":
                col.perfil = "código"
    if col.perfil == "texto livre":
        alpha = [(t, c) for t, c in cleaned.items() if WORDS_RX.fullmatch(t)]
        n_alpha = sum(c for _, c in alpha)
        tit = sum(c for t, c in alpha if e_nome_titulo(t))
        col.nomes_titulo = n_alpha >= 0.8 * sum(cleaned.values()) and tit >= 0.85 * max(1, n_alpha)
        if col.nomes_titulo:
            col.notas.append(f"nomes com iniciais maiúsculas em {br_share(tit, n_alpha)} dos valores")


def casar_lista(t: str, c: int, dom, cnt, dado: bool, total: int):
    """Procura o valor valido equivalente a t. Retorna (alvo, correcao, confianca, motivo) ou None."""
    nk = norm_key(t)
    for d in dom:
        if nk and norm_key(d) == nk:
            return d, "caixa_acento", "alta", f"mesmo valor que '{short(d, 40)}' (muda só caixa, acento ou pontuação)"

    def freq_ok(d, fator):
        return dado or cnt.get(d, 0) >= fator * c

    gs = grupos_sinonimo(t)
    if gs:
        hits = [d for d in dom if grupos_sinonimo(d) & gs and freq_ok(d, 3)]
        if len(hits) == 1:
            return hits[0], "sinonimo", "alta", f"'{short(t, 30)}' equivale a '{short(hits[0], 30)}'"
    pw = t.split()
    best = None
    for d in dom:
        dw = d.split()
        extra = len(pw) - len(dw)
        if 1 <= extra <= 2 and [norm_key(w) for w in pw[extra:]] == [norm_key(w) for w in dw] and freq_ok(d, 3):
            if best is None or len(dw) > len(best.split()):
                best = d
    if best is not None:
        prefixo = " ".join(pw[: len(pw) - len(best.split())])
        return best, "prefixo_extra", "media", f"'{short(prefixo, 25)}' a mais antes de '{short(best, 30)}'"
    if not dado and total and c / total >= 0.02:
        return None
    k = chave_confusao(t)
    cands = []
    for d in dom:
        if not freq_ok(d, 5):
            continue
        kd = chave_confusao(d)
        if not k or not kd:
            continue
        if k == kd:
            cands.append((1.0, d))
            continue
        if digits_of(k) != digits_of(kd):
            continue
        if edit_size(k, kd) > max(2, round(0.1 * max(len(k), len(kd)))):
            continue
        r = difflib.SequenceMatcher(None, k, kd).ratio()
        if r >= 0.8:
            cands.append((r, d))
    cands.sort(key=lambda x: (-x[0], x[1]))
    if cands and (len(cands) == 1 or cands[0][0] - cands[1][0] >= 0.05):
        d = cands[0][1]
        detalhe = "O no lugar de 0 ou I no lugar de 1" if chave_confusao(t) != norm_key(t) else "letras trocadas ou a mais"
        return d, "grafia_parecida", "media", f"quase igual a '{short(d, 30)}' ({detalhe})"
    return None


def construir_lista(col: Col, cnt: collections.Counter, validos) -> None:
    total = sum(cnt.values())
    distinct = len(cnt)
    col.sentinelas = {}
    for t, c in cnt.items():
        m = sentinela_texto(t, c, total, distinct)
        if m and (validos is None or t not in validos):
            col.sentinelas[t] = m
    dado = validos is not None
    col.dominio_dado = dado
    dom = list(dict.fromkeys(validos)) if dado else []
    dom_set = set(dom)
    mapa, fora = {}, {}
    for t, c in sorted(cnt.items(), key=lambda kv: (-kv[1], kv[0])):
        if t in col.sentinelas or t in dom_set:
            continue
        if not dado and not dom:
            dom.append(t)
            dom_set.add(t)
            continue
        m = casar_lista(t, c, dom, cnt, dado, total)
        if m:
            mapa[t] = m
        elif dado:
            fora[t] = "fora da lista de valores válidos do dicionário"
        else:
            dom.append(t)
            dom_set.add(t)
    agg = collections.Counter()
    for t, c in cnt.items():
        if t in dom_set:
            agg[t] += c
        elif t in mapa:
            agg[mapa[t][0]] += c
    if not dado:
        for t, m in rare_values(agg).items():
            fora[t] = m
            dom.remove(t)
            dom_set.discard(t)
        for t, m in list(mapa.items()):
            if m[0] in fora:
                del mapa[t]
                fora[t] = f"variante de '{short(m[0], 30)}', que também parece fora da lista"
    col.dominio, col.dominio_set, col.mapa_lista, col.fora = dom, dom_set, mapa, fora
    col.dominio_contagem = collections.Counter({d: agg.get(d, 0) for d in dom})


def perfilar_numero(col: Col, rest, dic: dict) -> None:
    nums = [(v, float(v)) for v in rest if family(v) == "numero"]
    if not nums:
        return
    n = len(nums)
    counter = collections.Counter(canon(v) for v, _ in nums)
    distinct = len(counter)
    validos = dic.get("valores_validos")
    ratio = distinct / n
    if validos:
        col.perfil = "lista"
        col.dominio_dado = True
        col.dominio = [canon_num(Decimal(str(v))) if not isinstance(v, str) else canon_num(Decimal(v))
                       for v in validos]
    elif distinct == 1 and n >= 2:
        col.perfil = "constante"
    elif col.tipo == "inteiro" and (dic.get("unico") or is_key_column(col.nome, ratio)):
        col.perfil = "chave"
    elif distinct <= 12 and n >= 20:
        col.perfil = "lista"
        rare = rare_values(counter)
        col.fora = rare
        col.dominio = [k for k, _ in counter.most_common() if k not in rare]
    else:
        col.perfil = "número"
    if col.perfil == "lista":
        col.dominio_set = set(col.dominio)
        col.dominio_contagem = collections.Counter({d: counter.get(d, 0) for d in col.dominio})
        return
    base = sorted(x for v, x in nums if not (x in NUM_SENTINELS and counter[canon(v)] < 0.01 * n))
    col.faixa = (quantile(base, 0.01), quantile(base, 0.99))
    neg = sum(1 for x in base if x < 0)
    zero = sum(1 for x in base if x == 0)
    pos = [x for x in base if x > 0]
    col.positiva = len(pos) >= 0.95 * max(1, len(base) - zero) and neg <= 0.02 * len(base)
    col.zero_raro = col.positiva and 0 < zero <= 0.02 * len(base) and len(pos) >= 0.95 * len(base)
    if pos:
        col.faixa_pos = (quantile(pos, 0.01), quantile(pos, 0.99))
    col.fracao = bool(base) and quantile(base, 0.99) <= 1.5
    if col.perfil == "número" and len(base) >= 30:
        log = len(pos) >= 30 and len(pos) >= 0.95 * (len(pos) + neg)
        col.log_escala = log
        f = cercas(sorted(math.log10(x) for x in pos) if log else base)
        if f:
            col.fences = (10 ** f[0], 10 ** f[1]) if log else f
            col.notas.append(f"faixa usual: {br_num(col.fences[0])} a {br_num(col.fences[1])}")


def cercas(xs):
    """(limite_inferior, limite_superior) com cercas de 3*IQR; None se IQR = 0."""
    vals = sorted(xs)
    if len(vals) < 4:
        return None
    q1, q3 = quantile(vals, 0.25), quantile(vals, 0.75)
    iqr = q3 - q1
    if iqr <= 0:
        return None
    return q1 - 3 * iqr, q3 + 3 * iqr


ESCALA_RX = re.compile(r"(?:^|_)(?:moeda|currency|unidade|unit|uom)(?:_|$)", re.I)


def faixas_por_grupo(cols, trab, moeda_col=None) -> None:
    """Se uma coluna de categoria (moeda, unidade...) explica a escala de uma coluna numerica, a faixa usual
    passa a ser calculada dentro de cada grupo dessa categoria (evita marcar todos os valores em iene).
    Colunas de escala (moeda, unidade) ganham quando explicam 30% ou mais da variancia; senao, vale a categoria
    que mais reduz os valores fora da faixa."""
    n = len(trab)
    cats = [c for c in cols if c.tipo in ("texto", "booleano") and 2 <= c.distintos <= 30 and c.preenchidos >= 0.9 * n]
    escala = {c.idx for c in cats if ESCALA_RX.search(c.nome) or (moeda_col is not None and c.idx == moeda_col.idx)}
    cat_keys = {}
    for c in cats:
        if moeda_col is not None and c.idx == moeda_col.idx:
            cat_keys[c.idx] = ["(vazio)" if is_empty(r[c.idx]) else (iso_moeda(str(r[c.idx])) or canon(r[c.idx]).strip())
                               for r in trab]
        else:
            cat_keys[c.idx] = ["(vazio)" if is_empty(r[c.idx]) else canon(r[c.idx]).strip() for r in trab]
    for col in cols:
        if col.perfil != "número" or not col.fences:
            continue
        log = getattr(col, "log_escala", False)
        sample = []
        for k, r in enumerate(trab):
            v = r[col.idx]
            if family(v) != "numero":
                continue
            x = float(v)
            if log:
                if x > 0:
                    sample.append((k, math.log10(x)))
            else:
                sample.append((k, x))
        if len(sample) < 30:
            continue
        glob = cercas([x for _, x in sample])
        if glob is None:
            continue
        glob_out = sum(1 for _, x in sample if x < glob[0] or x > glob[1])
        media = sum(x for _, x in sample) / len(sample)
        ss_tot = sum((x - media) ** 2 for _, x in sample)
        best, best_eta = None, None
        for cat in cats:
            keys = cat_keys[cat.idx]
            groups = collections.defaultdict(list)
            for k, x in sample:
                groups[keys[k]].append(x)
            big = {g: xs for g, xs in groups.items() if len(xs) >= 30}
            if len(big) < 2 or sum(len(xs) for xs in big.values()) < 0.9 * len(sample):
                continue
            limits = {g: cercas(xs) for g, xs in big.items()}
            out = sum(1 for g, xs in big.items() if limits[g] for x in xs if x < limits[g][0] or x > limits[g][1])
            # eta^2: parte da variancia explicada pela categoria (ex.: a moeda muda a escala do valor)
            ss_in = 0.0
            for xs in groups.values():
                m = sum(xs) / len(xs)
                ss_in += sum((x - m) ** 2 for x in xs)
            eta2 = 1 - ss_in / ss_tot if ss_tot > 0 else 0.0
            if best is None or out < best[0]:
                best = (out, cat, limits)
            if cat.idx in escala and eta2 >= 0.3 and (best_eta is None or eta2 > best_eta[0]):
                best_eta = (eta2, cat, limits)
        if best_eta:
            best = (0, best_eta[1], best_eta[2])
        if best and (best_eta or best[0] <= 0.5 * glob_out):
            _, cat, limits = best
            back = (lambda x: 10 ** x) if log else (lambda x: x)
            col.faixa_grupo = (cat.idx, cat.nome, {g: (back(f[0]), back(f[1])) for g, f in limits.items() if f},
                               moeda_col is not None and cat.idx == moeda_col.idx)
            col.notas[:] = [nt for nt in col.notas if not nt.startswith("faixa usual")]
            col.notas.append(f"faixa usual calculada por {cat.nome} ({len(limits)} grupos; grupos com menos de 30 "
                             f"valores não são avaliados)")


def _dia(v):
    return v.date() if isinstance(v, dt.datetime) else v


def confirmar_ordem_datas(cols, trab) -> None:
    """Datas em texto ambiguas (dia e mes <= 12): escolhe dd/mm ou mm/dd pela ordem com as outras colunas de data
    da mesma linha (ex.: data_pedido <= data_venda em 98% ou mais das linhas)."""
    dcols = [c for c in cols if c.tipo in ("data", "data_hora")]
    for c in dcols:
        if c.ordem_confirmada:
            continue
        amb = []
        for k, row in enumerate(trab):
            v = row[c.idx]
            if isinstance(v, str):
                p = data_partes(clean_spaces(v, False))
                if p and p[0] == "dmy" and p[1] <= 12 and p[2] <= 12 and p[1] != p[2]:
                    amb.append((k, p))
        if not amb:
            continue
        rels = []
        for o in dcols:
            if o is c:
                continue
            n = le = ge = 0
            for row in trab:
                x, y = row[c.idx], row[o.idx]
                if family(x) == "data" and family(y) == "data":
                    xd, yd = _dia(x), _dia(y)
                    n += 1
                    le += xd <= yd
                    ge += xd >= yd
            if n >= 30 and le / n >= 0.98 and ge / n < 0.98:
                rels.append((o, "<=", le / n))
            elif n >= 30 and ge / n >= 0.98 and le / n < 0.98:
                rels.append((o, ">=", ge / n))
        if not rels:
            continue
        votos = collections.Counter()
        for k, p in amb:
            ok = {}
            for ordem in ("dmy", "mdy"):
                try:
                    d = _dia(montar_data(p, ordem, "data"))
                except ValueError:
                    ok[ordem] = False
                    continue
                bom = True
                for o, op, _ in rels:
                    y = trab[k][o.idx]
                    if family(y) != "data":
                        continue
                    yd = _dia(y)
                    if (op == "<=" and d > yd) or (op == ">=" and d < yd):
                        bom = False
                        break
                ok[ordem] = bom
            if ok.get("dmy") and not ok.get("mdy"):
                votos["dmy"] += 1
            elif ok.get("mdy") and not ok.get("dmy"):
                votos["mdy"] += 1
        dec = votos["dmy"] + votos["mdy"]
        if dec >= 5:
            win = max(votos, key=votos.get)
            if votos[win] >= 0.9 * dec:
                fmt = "dd/mm" if win == "dmy" else "mm/dd"
                refs = ", ".join(f"{c.nome} {op} {o.nome}" for o, op, _ in rels)
                c.ordem_data, c.ordem_confirmada = win, True
                c.ordem_fonte = (f"lida como {fmt}: em {votos[win]} de {dec} casos decisivos só essa leitura respeita "
                                 f"{refs}")
                c.notas.append(f"datas em texto {c.ordem_fonte}")


def perfilar_data(col: Col, rest) -> None:
    col.perfil = "data" if col.tipo == "data" else "data e hora"
    a_maior = b_maior = 0
    for v in rest:
        if isinstance(v, str):
            p = data_partes(v.strip())
            if p and p[0] == "dmy":
                a_maior += p[1] > 12
                b_maior += p[2] > 12
    if b_maior and not a_maior:
        col.ordem_data, col.ordem_confirmada = "mdy", True
        col.notas.append("datas em texto no formato mm/dd/aaaa")
    elif a_maior and not b_maior:
        col.ordem_data, col.ordem_confirmada = "dmy", True
    elif a_maior and b_maior:
        col.notas.append("datas em texto com dd/mm e mm/dd misturados")


# --------------------------------------------------------------------------- decisao por valor


def corrigir(para, correcao, confianca, motivo):
    return {"acao": "corrigir", "para": para, "correcao": correcao, "confianca": confianca, "motivo": motivo}


def anular(correcao, confianca, motivo):
    return {"acao": "anular", "para": None, "correcao": correcao, "confianca": confianca, "motivo": motivo}


def revisar(correcao, motivo):
    return {"acao": "revisar", "para": None, "correcao": correcao, "confianca": "baixa", "motivo": motivo}


def so_limpeza(col: Col, s: str, t: str, fixes):
    if not fixes:
        return None
    partes = []
    if "encoding" in fixes:
        partes.append("acentuação corrompida (encoding)")
    if "espacos" in fixes:
        partes.append(describe_spaces(s, col.keep_newlines))
    return corrigir(t, "encoding" if "encoding" in fixes else "espacos", "alta", " + ".join(partes))


def com_limpeza(regra: dict, col: Col, s: str, fixes) -> dict:
    extra = []
    if "encoding" in fixes:
        extra.append("acentuação corrompida")
    if "espacos" in fixes:
        extra.append(describe_spaces(s, col.keep_newlines))
    if extra:
        regra["motivo"] = " + ".join(extra) + "; " + regra["motivo"]
    return regra


def decidir_texto(col: Col, s: str, count: int):
    t, fixes = limpar_texto(col, s)
    if nulo_texto(t):
        k = t.strip()
        if not k:
            return anular("nulo_textual", "alta", "só espaços ou caracteres invisíveis"), None
        if k.casefold() in EXCEL_ERRORS:
            return anular("nulo_textual", "alta", f"erro de fórmula {k}"), None
        return anular("nulo_textual", "alta", f"'{short(k, 20)}' no lugar de vazio"), None
    if MOJIBAKE_RX.search(t):
        return so_limpeza(col, s, t, [f for f in fixes if f != "encoding"]), "acentuação corrompida sem correção automática"
    if col.perfil == "lista":
        if t in col.sentinelas:
            return anular("sentinela", "media", col.sentinelas[t]), None
        if t in col.dominio_set:
            return so_limpeza(col, s, t, fixes), None
        if t in col.mapa_lista:
            alvo, corr, conf, motivo = col.mapa_lista[t]
            return com_limpeza(corrigir(alvo, corr, conf, motivo), col, s, fixes), None
        if t in col.fora:
            return revisar("fora_do_dominio", col.fora[t]), None
        return so_limpeza(col, s, t, fixes), None
    sent = sentinela_texto(t, count, max(1, col.preenchidos), col.distintos)
    if sent:
        return anular("sentinela", "media", sent), None
    if col.perfil == "chave" and count >= 10 and col.distintos >= 0.9 * col.preenchidos:
        return anular("sentinela", "media", f"o mesmo valor em {br_int(count)} linhas numa coluna de chave em que "
                                            f"quase todo valor é único: provável valor padrão"), None
    if col.perfil == "e-mail":
        if EMAIL_RX.fullmatch(t):
            if col.email_minusculo and t != t.lower():
                return com_limpeza(corrigir(t.lower(), "email", "alta", "e-mail em minúsculas"), col, s, fixes), None
            return so_limpeza(col, s, t, fixes), None
        r = consertar_email(t)
        if r is None:
            return so_limpeza(col, s, t, fixes), "não parece um e-mail"
        novo, passos = r
        if col.email_minusculo:
            novo = novo.lower()
        conf = "media" if any("e-mails na célula" in p for p in passos) else "alta"
        return com_limpeza(corrigir(novo, "email", conf, "; ".join(passos) or "e-mail reescrito"), col, s, fixes), None
    if col.perfil == "texto livre":
        if col.emails_raros and EMAIL_RX.fullmatch(t):
            return so_limpeza(col, s, t, fixes), "e-mail numa coluna que não é de e-mail"
        if col.nomes_titulo and NOME_RX.fullmatch(t) and re.search(r"[^\W\d_]{2}", t) \
                and (t == t.upper() or t == t.lower()):
            novo = titulo_nome(t)
            if novo != t:
                caixa = "maiúsculas" if t == t.upper() else "minúsculas"
                return com_limpeza(corrigir(novo, "caixa_nome", "media", f"nome todo em {caixa}"), col, s, fixes), None
    if col.perfil in ("código", "chave") and col.formas:
        if shape(t) not in col.formas:
            up = t.upper()
            if up != t and shape(up) in col.formas:
                return com_limpeza(corrigir(up, "caixa_codigo", "alta", "código em minúsculas"), col, s, fixes), None
            return so_limpeza(col, s, t, fixes), f"fora do padrão da coluna (ex. do padrão: {short(col.forma_exemplo, 30)})"
    return so_limpeza(col, s, t, fixes), None


def decidir_numero(col: Col, v, count: int):
    fam = family(v)
    if fam == "numero":
        x = float(v)
        cv = canon(v)
        if col.perfil == "lista":
            if cv in col.dominio_set:
                return None, None
            if x < 0 and canon_num(-x) in col.dominio_set:
                return corrigir(num_value(-x, col.tipo), "sinal_invertido", "media",
                                f"negativo; {canon_num(-x)} é um valor válido da lista"), None
            for novo, como in ((x / 100, "100 vezes maior"), (x * 100, "100 vezes menor")):
                if canon_num(novo) in col.dominio_set:
                    return corrigir(num_value(novo, col.tipo), "escala", "media",
                                    f"{como} que o valor válido {canon_num(novo)} (percentual × fração)"), None
            if x in NUM_SENTINELS:
                return anular("sentinela", "media", f"número sentinela ({cv})"), None
            motivo = col.fora.get(cv) or "fora da lista de valores válidos"
            return revisar("fora_do_dominio", motivo), None
        if col.tipo == "inteiro" and isinstance(v, float) and not v.is_integer():
            return None, "decimal numa coluna de inteiros"
        if x in NUM_SENTINELS and count < 0.01 * max(1, col.preenchidos) and col.faixa \
                and not (col.faixa[0] <= x <= col.faixa[1]):
            return anular("sentinela", "media", f"número sentinela ({cv})"), None
        if col.perfil in ("chave", "constante"):
            return None, None
        if x < 0 and col.positiva:
            if col.faixa_pos and col.faixa_pos[0] <= -x <= col.faixa_pos[1]:
                return corrigir(num_value(-x, col.tipo), "sinal_invertido", "media",
                                "negativo numa coluna quase sem negativos; o valor absoluto está na faixa usual"), None
            return None, "negativo numa coluna quase sem negativos"
        if x == 0 and col.zero_raro:
            return None, "zero numa coluna positiva"
        return None, None  # extremos sao avaliados celula a celula (faixa por grupo), em sugerir_coluna
    if fam == "texto":
        t, fixes = limpar_texto(col, v)
        if nulo_texto(t):
            return anular("nulo_textual", "alta", f"'{short(t.strip(), 20) or 'só espaços'}' no lugar de vazio"), None
        if t.casefold() in SENTINEL_WORDS or SENTINEL_RX.fullmatch(t):
            return anular("sentinela", "media", f"texto de preenchimento '{short(t, 20)}'"), None
        p = parse_numero(t)
        if p:
            d, forma, alt, moeda, pct = p
            conf, partes = "alta", []
            if alt is not None and col.faixa:
                lo, hi = col.faixa
                ok_d, ok_a = lo <= float(d) <= hi, lo <= float(alt) <= hi
                if ok_a and not ok_d:
                    d = alt
                    forma = "us" if forma == "br" else "br"
                elif ok_a == ok_d:
                    conf = "media"
                    partes.append("separador ambíguo (milhar ou decimal); escolhida a leitura mais comum")
            rotulo = {"simples": "número gravado como texto", "br": "número em formato brasileiro (texto)",
                      "us": "número com milhar em vírgula (texto)"}[forma]
            partes.insert(0, rotulo)
            if moeda:
                partes.append(f"símbolo de moeda {moeda} removido")
                conf = "media"
            if pct:
                if col.fracao or not col.faixa:
                    d = d / 100
                    partes.append("percentual convertido para fração")
                else:
                    partes.append("sinal de % removido")
                conf = "media"
            novo = num_value(d, col.tipo)
            if col.perfil == "lista" and canon_num(novo) not in col.dominio_set:
                partes.append("valor convertido fora da lista")
                conf = "baixa"
            dec = corrigir(novo, "numero_texto", conf, "; ".join(partes))
            if moeda:
                dec["_moeda"] = moeda
            return dec, None
        if data_partes(t):
            return revisar("tipo_invalido", "data numa coluna numérica"), None
        return revisar("tipo_invalido", "texto que não converte para número"), None
    if fam == "booleano":
        return revisar("tipo_invalido", "booleano numa coluna numérica"), None
    if fam == "data":
        return revisar("tipo_invalido", "data numa coluna numérica"), None
    return None, None


def decidir_data(col: Col, v, count: int):
    fam = family(v)
    hoje = dt.date.today()
    if fam == "data":
        if (v.year, v.month, v.day) in DATE_SENTINELS and count < 0.01 * max(1, col.preenchidos):
            return anular("sentinela", "media", f"data sentinela ({canon(v)[:10]})"), None
        if v.year < 1900 or v.year > hoje.year + 5:
            return None, f"ano {v.year} implausível"
        return None, None
    if fam == "texto":
        t, fixes = limpar_texto(col, v)
        if nulo_texto(t):
            return anular("nulo_textual", "alta", f"'{short(t.strip(), 20) or 'só espaços'}' no lugar de vazio"), None
        p = data_partes(t)
        if p:
            try:
                novo = montar_data(p, col.ordem_data, col.tipo)
            except ValueError:
                return revisar("tipo_invalido", "data inexistente gravada como texto"), None
            if p[0] == "iso":
                return corrigir(novo, "data_texto", "alta", "data gravada como texto (AAAA-MM-DD)"), None
            a, b = p[1], p[2]
            fmt = "dd/mm/aaaa" if col.ordem_data == "dmy" else "mm/dd/aaaa"
            if a > 12 or b > 12 or a == b:
                return corrigir(novo, "data_texto", "alta", f"data gravada como texto ({fmt})"), None
            if col.ordem_confirmada:
                return corrigir(novo, "data_texto", "alta", f"data gravada como texto ({fmt}"
                                + (f"; {col.ordem_fonte}" if getattr(col, "ordem_fonte", "") else "") + ")"), None
            return corrigir(novo, "data_texto", "media",
                            f"data gravada como texto; dia e mês ≤ 12, assumido {fmt}"), None
        return revisar("tipo_invalido", "texto que não converte para data"), None
    if fam == "numero":
        x = float(v)
        if 20000 <= x <= 80000:
            base = dt.datetime(1899, 12, 30) + dt.timedelta(days=x)
            novo = base if col.tipo == "data_hora" else base.date()
            return corrigir(novo, "data_texto", "media", "número serial de data do Excel"), None
        return revisar("tipo_invalido", "número numa coluna de datas"), None
    return revisar("tipo_invalido", f"{fam} numa coluna de datas"), None


def decidir_booleano(col: Col, v, count: int):
    fam = family(v)
    if fam == "booleano":
        return None, None
    if fam == "texto":
        t, _ = limpar_texto(col, v)
        k = t.casefold()
        if nulo_texto(t):
            return anular("nulo_textual", "alta", f"'{short(t.strip(), 20) or 'só espaços'}' no lugar de vazio"), None
        if k in BOOL_TRUE:
            return corrigir(True, "booleano_texto", "alta", f"'{t}' = VERDADEIRO"), None
        if k in BOOL_FALSE:
            return corrigir(False, "booleano_texto", "alta", f"'{t}' = FALSO"), None
        return revisar("tipo_invalido", "texto que não é sim/não"), None
    if fam == "numero" and float(v) in (0.0, 1.0):
        return corrigir(bool(float(v)), "booleano_texto", "alta", f"{canon(v)} numa coluna booleana"), None
    return revisar("tipo_invalido", f"{fam} numa coluna booleana"), None


def decidir_hora(col: Col, v, count: int):
    if family(v) == "texto":
        t, _ = limpar_texto(col, v)
        if nulo_texto(t):
            return anular("nulo_textual", "alta", "nulo escrito como texto"), None
        m = HORA_RX.match(t)
        if m:
            try:
                novo = dt.time(int(m.group(1)), int(m.group(2)), int(m.group(3) or 0))
            except ValueError:
                return revisar("tipo_invalido", "hora inexistente"), None
            return corrigir(novo, "data_texto", "alta", "hora gravada como texto"), None
        return revisar("tipo_invalido", "texto que não converte para hora"), None
    return None, None


def decidir(col: Col, v, count: int):
    if col.tipo == "texto":
        if isinstance(v, str):
            return decidir_texto(col, v, count)
        return None, None
    if col.tipo in ("inteiro", "decimal"):
        return decidir_numero(col, v, count)
    if col.tipo in ("data", "data_hora"):
        return decidir_data(col, v, count)
    if col.tipo == "booleano":
        return decidir_booleano(col, v, count)
    if col.tipo == "hora":
        return decidir_hora(col, v, count)
    return None, None


# --------------------------------------------------------------------------- sugerir


ISO_MOEDAS = set(MOEDAS_ISO.split("|"))


def iso_moeda(t) -> str | None:
    if not isinstance(t, str):
        return None
    t = t.strip()
    if t.upper() in ISO_MOEDAS:
        return t.upper()
    for gi in sorted(grupos_sinonimo(t)):
        if SINONIMOS[gi][0] in ISO_MOEDAS:
            return SINONIMOS[gi][0]
    return None


def coluna_moeda(cols):
    """Coluna de lista cujos valores sao codigos ou simbolos de moeda (ex.: moeda = USD, BRL, EUR)."""
    for c in cols:
        if c.perfil == "lista" and c.tipo == "texto" and c.dominio:
            isos = [iso_moeda(d) for d in c.dominio]
            if sum(1 for x in isos if x) >= max(2, 0.8 * len(c.dominio)):
                return c
    return None


def conferir_moeda(col: Col, regras, trab, pos, moeda_col) -> None:
    """Valor com moeda no texto (USD 1,234.56): confere com a coluna de moeda da mesma linha."""
    for r in regras:
        m = r.pop("_moeda", None)
        if not m or moeda_col is None or moeda_col.idx == col.idx:
            continue
        iso = iso_moeda(m)
        da_linha = collections.Counter()
        for l in r["linhas"]:
            v = trab[pos[l]][moeda_col.idx]
            t = clean_spaces(v, False) if isinstance(v, str) else canon(v)
            t = moeda_col.mapa_lista.get(t, (t,))[0]
            da_linha[iso_moeda(t) or t or "(vazio)"] += 1
        if iso and set(da_linha) == {iso}:
            r["confianca"] = "alta"
            r["motivo"] += f"; a moeda do texto bate com {moeda_col.nome} da linha ({iso})"
        else:
            r["confianca"], r["aplicar"] = "baixa", False
            r["motivo"] += (f"; moeda do texto ({iso or m}) diferente de {moeda_col.nome} da linha ("
                            + ", ".join(da_linha) + ")")


def regra_valor(col: Col, key, linhas, dec) -> dict:
    para = dec["para"]
    acao = dec["acao"]
    extra = {"_moeda": dec["_moeda"]} if dec.get("_moeda") else {}
    return {**extra,
        "id": None, "coluna": col.nome, "ordem": col.ordem, "correcao": dec["correcao"], "acao": acao,
        "de": key[1], "de_tipo": key[0],
        "para": canon(para) if acao == "corrigir" else None,
        "para_tipo": tipo_de(para) if acao == "corrigir" else ("vazio" if acao == "anular" else None),
        "confianca": dec["confianca"],
        "aplicar": acao != "revisar" and dec["confianca"] != "baixa",
        "motivo": dec["motivo"], "ocorrencias": len(linhas), "linhas": linhas,
    }


def sugerir_coluna(col: Col, trab, linhas, n_rows: int, pos=None, moeda_col=None):
    grupos = {}
    for k, row in enumerate(trab):
        v = row[col.idx]
        if is_empty(v):
            continue
        key = key_of(v)
        g = grupos.get(key)
        if g is None:
            grupos[key] = g = [v, []]
        g[1].append(linhas[k])
    regras, pend = [], collections.defaultdict(list)
    rx = None
    dic = col.dic or {}
    if dic.get("regex") and col.perfil != "lista":
        try:
            rx = re.compile(dic["regex"])
        except re.error:
            col.notas.append("regex do dicionário inválida; não verificada")
    for key, (v, ls) in grupos.items():
        dec, pmot = decidir(col, v, len(ls))
        if dec:
            regras.append(regra_valor(col, key, ls, dec))
        if pmot:
            pend[pmot].extend([l, visivel(v)] for l in ls)
            continue
        if rx is not None:
            final = dec["para"] if dec and dec["acao"] == "corrigir" else (None if dec else v)
            if final is not None and not rx.fullmatch(canon(final)):
                pend["fora da regex do dicionário"].extend([l, visivel(v)] for l in ls)
    conferir_moeda(col, regras, trab, pos or {l: k for k, l in enumerate(linhas)}, moeda_col)
    if col.perfil == "número" and col.fences:
        com_regra = {(r["de_tipo"], r["de"]) for r in regras}
        grp = getattr(col, "faixa_grupo", None)
        for k, row in enumerate(trab):
            v = row[col.idx]
            if family(v) != "numero" or key_of(v) in com_regra:
                continue
            x = float(v)
            if x == 0 or (x < 0 and (col.positiva or getattr(col, "log_escala", False))):
                continue
            if grp:
                vg = row[grp[0]]
                g = "(vazio)" if is_empty(vg) else ((grp[3] and iso_moeda(str(vg))) or canon(vg).strip())
                f = grp[2].get(g)
                if not f:
                    continue
                lo, hi = f
                sufixo = f" para {grp[1]} = {short(g, 15)}"
            else:
                lo, hi = col.fences
                sufixo = ""
            if x > hi:
                pend[f"acima da faixa usual{sufixo} (> {br_num(hi)})"].append([linhas[k], canon(v)])
            elif x < lo:
                pend[f"abaixo da faixa usual{sufixo} (< {br_num(lo)})"].append([linhas[k], canon(v)])
    if col.obrigatoria and col.vazios:
        motivo =("vazio numa coluna que o dicionário marca como obrigatória" if (dic.get("nulo_permitido") or "").upper() == "NAO"
                  else f"vazio numa coluna preenchida em {br_share(col.preenchidos, n_rows)} das linhas")
        for k, row in enumerate(trab):
            if is_empty(row[col.idx]):
                pend[motivo].append([linhas[k], ""])
    if col.perfil == "chave":
        anuladas = {(r["de_tipo"], r["de"]) for r in regras if r["acao"] != "corrigir"}
        para = {(r["de_tipo"], r["de"]): r["para"] for r in regras if r["acao"] == "corrigir"}
        primeira = {}
        for k, row in enumerate(trab):
            v = row[col.idx]
            if is_empty(v):
                continue
            key = key_of(v)
            if key in anuladas:
                continue
            val = para.get(key, key[1])
            if val in primeira:
                pend["chave repetida"].append([linhas[k], visivel(v), primeira[val]])
            else:
                primeira[val] = linhas[k]
    pendencias = []
    for motivo, occ in pend.items():
        if motivo == "chave repetida":
            primeiras = collections.Counter(o[2] for o in occ)
            motivo_txt = f"chave repetida ({br_int(len(primeiras))} valores usados em mais de uma linha)"
            occ = [[o[0], o[1] + f"  (1ª na linha {o[2]})"] for o in occ]
        else:
            motivo_txt = motivo
        pendencias.append({"coluna": col.nome, "ordem": col.ordem, "motivo": motivo_txt,
                           "ocorrencias": sorted(occ, key=lambda o: o[0])})
    return regras, pendencias


def classe(v):
    if is_empty(v):
        return None
    if not isinstance(v, str):
        return family(v)
    t = v.strip()
    if not t:
        return None
    if "@" in t or AT_RX.search(t):
        return "email"
    if WORDS_RX.fullmatch(t):
        return "palavras"
    has_d = any(ch.isdigit() for ch in t)
    has_l = any(ch.isalpha() for ch in t)
    if has_d and has_l:
        return "codigo"
    if has_d:
        return "digitos"
    return "outro"


CLASSE_ROTULO = {"email": "e-mail", "palavras": "texto/nome", "codigo": "código", "digitos": "números",
                 "outro": "outro"}


def aceitador(c: Col, trab):
    """Funcao texto_limpo -> bool: o valor tem a cara da coluna? None se a coluna nao entra na deteccao."""
    if c.tipo != "texto" or c.perfil in ("vazia", "só nulos", "constante"):
        return None, ""
    if c.perfil == "lista":
        ok = c.dominio_set | set(c.mapa_lista)
        return (lambda t: t in ok), "um valor da lista"
    if c.perfil == "e-mail":
        return (lambda t: bool(EMAIL_RX.fullmatch(t) or AT_RX.search(t))), "e-mail"
    if c.formas:
        formas = c.formas
        return (lambda t: shape(t) in formas), f"código como {short(c.forma_exemplo, 20)}"
    cnt = collections.Counter(classe(r[c.idx]) for r in trab)
    cnt.pop(None, None)
    tot = sum(cnt.values())
    if tot < 20:
        return None, ""
    fits = {k for k, v in cnt.items() if v >= 0.05 * tot}
    if sum(cnt[k] for k in fits) < 0.95 * tot:
        return None, ""
    dom = cnt.most_common(1)[0][0]
    return (lambda t: classe(t) in fits), CLASSE_ROTULO.get(dom, dom)


def detectar_trocas(cols, trab, linhas):
    """Linhas em que duas colunas de texto trazem, cada uma, um valor com a cara da outra."""
    cand, estranhos = {}, {}
    for c in cols:
        fn, rot = aceitador(c, trab)
        if fn is None:
            continue
        cache, marcadas = {}, set()
        for k, row in enumerate(trab):
            v = row[c.idx]
            if not isinstance(v, str) or v == "":
                continue
            r = cache.get(v)
            if r is None:
                t = clean_spaces(v, False)
                r = not (nulo_texto(t) or t.casefold() in SENTINEL_WORDS or SENTINEL_RX.fullmatch(t)
                         or ZERO_RX.fullmatch(t) or fn(t))
                cache[v] = r
            if r:
                marcadas.add(k)
        if marcadas and len(marcadas) <= 0.2 * max(1, c.preenchidos):
            cand[c.idx] = (c, fn, rot)
            estranhos[c.idx] = marcadas
    conta = collections.Counter(k for s in estranhos.values() for k in s)
    pares = collections.defaultdict(list)
    for k, m in sorted(conta.items()):
        if m < 2:
            continue
        cs = [cand[i] for i in estranhos if k in estranhos[i]]
        feito = False
        for i in range(len(cs)):
            for j in range(i + 1, len(cs)):
                (a, fa, _), (b, fb, _) = cs[i], cs[j]
                va, vb = clean_spaces(trab[k][a.idx], False), clean_spaces(trab[k][b.idx], False)
                if fa(vb) and fb(va):
                    pares[(a.idx, b.idx)].append(k)
                    feito = True
                    break
            if feito:
                break
    regras = []
    for (ia, ib), ks in sorted(pares.items(), key=lambda kv: -len(kv[1])):
        if len(ks) < 3:
            continue
        (a, _, rot_a), (b, _, rot_b) = cand[ia], cand[ib]
        regras.append({
            "id": None, "correcao": "colunas_trocadas", "acao": "trocar", "colunas": [a.nome, b.nome],
            "ocorrencias": len(ks), "linhas": [linhas[k] for k in ks], "confianca": "alta", "aplicar": True,
            "motivo": (f"na mesma linha, {a.nome} traz {rot_b} e {b.nome} traz {rot_a}, e nenhum dos dois tem a "
                       f"cara da própria coluna: os valores parecem invertidos"),
            "exemplos": [[linhas[k], visivel(trab[k][ia]), visivel(trab[k][ib])] for k in ks[:5]],
            "_idx": ks,
        })
    return regras


def linhas_repetidas(cols, rows):
    n = len(rows)
    tecnicas = [c.idx for c in cols if c.preenchidos == n and c.distintos == n and KEY_NAME_RX.search(c.nome)]
    keep = [c.idx for c in cols if c.idx not in set(tecnicas)]
    if not keep:
        return [], []
    seen, out = {}, []
    for linha, r in rows:
        key = tuple(canon(r[i]) for i in keep)
        if key in seen:
            out.append([linha, seen[key]])
        else:
            seen[key] = linha
    return out, [cols[i].nome for i in tecnicas]


def recuperar(cols, trab, linhas, regras):
    """De-paras condicionais: valor ruim (sentinela, fora da lista, nao converte) ou vazio indevido
    preenchido a partir de outra coluna da mesma linha que o determina."""
    n = len(trab)
    by_col = collections.defaultdict(dict)
    for r in regras:
        by_col[r["coluna"]][(r["de_tipo"], r["de"])] = r
    codes, ruins, valores = {}, {}, {}
    for c in cols:
        rmap = by_col.get(c.nome, {})
        enc, arr, bad, vals = {"": 0}, [], set(), []
        for k, row in enumerate(trab):
            v = row[c.idx]
            if is_empty(v):
                s = ""
                if c.obrigatoria:
                    bad.add(k)
            else:
                key = key_of(v)
                r = rmap.get(key)
                if r is None:
                    s = key[1]
                elif r["acao"] == "corrigir" and r["aplicar"]:
                    s = r["para"]
                else:
                    s = ""
                    if r["acao"] in ("anular", "revisar"):
                        bad.add(k)
            arr.append(enc.setdefault(s, len(enc)))
            vals.append(s)
        codes[c.idx], ruins[c.idx], valores[c.idx] = arr, bad, vals
        c._ncodes = len(enc) - 1
    alvos = [c for c in cols if ruins[c.idx] and (c.tipo == "texto" or c.perfil == "lista")
             and c.perfil not in ("vazia", "só nulos")]
    fontes = [c for c in cols if (c.tipo in ("texto", "booleano") or c.perfil == "lista")
              and 2 <= c._ncodes <= 0.5 * n and c.perfil not in ("vazia", "só nulos", "constante")]
    novas = []
    for a in alvos:
        bad = ruins[a.idx]
        acod = codes[a.idx]
        good = [k for k in range(n) if acod[k] != 0 and k not in bad]
        if len(good) < 30:
            continue
        dist = collections.Counter(valores[a.idx][k] for k in good)
        top, top_n = dist.most_common(1)[0]
        base_rule = {}
        for r in regras:
            if r["coluna"] == a.nome:
                base_rule[(r["de_tipo"], r["de"])] = r
        if top_n >= 0.995 * len(good):
            # coluna com um unico valor valido: o de-para "revisar" ganha uma sugestao de confianca baixa,
            # que so e aplicada se a revisao trouxer evidencia
            for r in base_rule.values():
                if r["acao"] == "revisar":
                    r.update({"correcao": "valor_unico", "acao": "corrigir", "para": top,
                              "para_tipo": a.tipo if a.tipo != "texto" else "texto", "confianca": "baixa",
                              "aplicar": False,
                              "motivo": r["motivo"] + f"; a coluna tem um único valor válido ('{short(top, 30)}' em "
                                                      f"{br_share(top_n, len(good))} das demais linhas)"})
            continue
        best = None
        good_set = set(good)
        for b in fontes:
            if b.idx == a.idx:
                continue
            bcod = codes[b.idx]
            pares = collections.Counter((bcod[k], acod[k]) for k in good if bcod[k] != 0 and k not in ruins[b.idx])
            if not pares:
                continue
            tot_b, best_b = collections.Counter(), {}
            for (bc, ac), m in pares.items():
                tot_b[bc] += m
                if m > best_b.get(bc, (0, 0))[0]:
                    best_b[bc] = (m, ac)
            sup = {bc: t for bc, t in tot_b.items() if t >= 3}
            soma = sum(sup.values())
            if not soma or soma < 0.5 * len(good):
                continue
            pureza = sum(best_b[bc][0] for bc in sup) / soma
            if pureza < 0.98:
                continue
            det = {bc: best_b[bc][1] for bc in sup if best_b[bc][0] >= 0.95 * sup[bc]}
            rec = [k for k in bad if bcod[k] in det and k not in ruins[b.idx]]
            if not rec:
                continue
            cand = (len(rec), pureza, -b._ncodes, b, det, rec, min(sup[bc] for bc in det))
            if best is None or cand[:3] > best[:3]:
                best = cand
        if best is None:
            continue
        _, pureza, _, b, det, rec, sup_min = best
        inv_a = {}
        for k in good:
            inv_a.setdefault(acod[k], valores[a.idx][k])
        grupos = collections.defaultdict(list)
        for k in rec:
            para = inv_a[det[codes[b.idx][k]]]
            grupos[(key_of(trab[k][a.idx]), para)].append(k)
        conf = "alta" if pureza >= 0.999 and sup_min >= 10 else "media"
        for (key, para), ks in grupos.items():
            conds = sorted({valores[b.idx][k] for k in ks})
            base = base_rule.get(key)
            if base is not None:
                base["recuperadas"] = base.get("recuperadas", 0) + len(ks)
            if key[0] == "vazio":
                origem = "vazio numa coluna quase sempre preenchida"
            else:
                origem = base["motivo"] if base else "valor ruim"
            para_v = para
            if a.tipo in ("inteiro", "decimal"):
                para_v = canon_num(Decimal(para))
            novas.append({
                "id": None, "coluna": a.nome, "ordem": a.ordem, "correcao": "outra_coluna", "acao": "corrigir",
                "de": key[1], "de_tipo": key[0], "para": para_v,
                "para_tipo": a.tipo if a.tipo != "texto" else "texto", "confianca": conf, "aplicar": True,
                "condicao": {"coluna": b.nome, "valores": conds},
                "motivo": (f"{origem}; recuperado por {b.nome}: nas linhas sem problema, cada valor de {b.nome} "
                           f"corresponde a um único {a.nome} ({br_share(round(pureza * 10000), 10000)} das linhas)"),
                "ocorrencias": len(ks), "linhas": [linhas[k] for k in ks],
            })
    return novas


def numerar(regras, linha_regras):
    regras.sort(key=lambda r: (r["ordem"], ORDEM_CORRECAO.get(r["correcao"], 99), -r["ocorrencias"],
                               r["de_tipo"], r["de"]))
    for i, r in enumerate(regras, 1):
        r["id"] = f"DP-{i:04d}"
    tc = ld = 0
    for r in linha_regras:
        if r["correcao"] == "colunas_trocadas":
            tc += 1
            r["id"] = f"TC-{tc:02d}"
        else:
            ld += 1
            r["id"] = f"LD-{ld:02d}"


def carregar_dicionario(path: str) -> dict:
    data = load_json(Path(path))
    out = {}
    for c in data.get("colunas", []) or []:
        if c.get("nome"):
            out[c["nome"]] = c
    if not out:
        die(f"o dicionario {path} nao tem 'colunas' (formato do excel-data-mapping).")
    return out


def dump_depara(path: Path, dp: dict) -> None:
    """JSON legivel: uma regra/pendencia por linha."""
    path.parent.mkdir(parents=True, exist_ok=True)
    listas = ("colunas", "regras", "regras_linha", "pendencias")
    head = {k: v for k, v in dp.items() if k not in listas}
    partes = ["{"]
    items = [f" {json.dumps(k, ensure_ascii=False)}: {json.dumps(v, ensure_ascii=False)}" for k, v in head.items()]
    for k in listas:
        corpo = ",\n".join("  " + json.dumps(x, ensure_ascii=False) for x in dp.get(k, []))
        items.append(f" {json.dumps(k)}: [\n{corpo}\n ]" if corpo else f" {json.dumps(k)}: []")
    partes.append(",\n".join(items))
    partes.append("}")
    path.write_text("\n".join(partes) + "\n", encoding="utf-8")


def cmd_sugerir(args) -> None:
    path = Path(args.xlsx)
    data = read_sheet(path, args.aba, args.header_row)
    header, rows = data["header"], data["rows"]
    n = len(rows)
    if not n:
        die(f"a aba '{data['sheet']}' nao tem linhas de dados abaixo do cabecalho {args.header_row}.")
    dic = carregar_dicionario(args.mapeamento) if args.mapeamento else {}
    linhas = [er for er, _ in rows]
    trab = [list(r) for _, r in rows]
    cols = []
    for i, nome in enumerate(header):
        c = Col(i, nome)
        c.dic = dic.get(nome)
        perfilar(c, [r[i] for r in trab], n)
        cols.append(c)
    trocas = detectar_trocas(cols, trab, linhas)
    by_nome = {c.nome: c for c in cols}
    for t in trocas:
        ia, ib = by_nome[t["colunas"][0]].idx, by_nome[t["colunas"][1]].idx
        for k in t.pop("_idx"):
            trab[k][ia], trab[k][ib] = trab[k][ib], trab[k][ia]
    moeda_col = coluna_moeda(cols)
    faixas_por_grupo(cols, trab, moeda_col)
    confirmar_ordem_datas(cols, trab)
    pos = {l: k for k, l in enumerate(linhas)}
    regras, pendencias = [], []
    for c in cols:
        rr, pp = sugerir_coluna(c, trab, linhas, n, pos, moeda_col)
        regras.extend(rr)
        pendencias.extend(pp)
    regras.extend(recuperar(cols, trab, linhas, regras))
    dups, tecnicas = linhas_repetidas(cols, rows)
    linha_regras = list(trocas)
    if dups:
        linha_regras.append({
            "id": None, "correcao": "linha_duplicada", "acao": "remover_linha", "ocorrencias": len(dups),
            "pares": dups, "colunas_desconsideradas": tecnicas, "confianca": "media", "aplicar": False,
            "motivo": ("linha igual a uma anterior em todas as colunas"
                       + (f", exceto {', '.join(tecnicas)}" if tecnicas else "")
                       + "; não é removida sem decisão da revisão"),
        })
    numerar(regras, linha_regras)
    dp = {
        "versao": VERSAO,
        "arquivo": path.as_posix(),
        "arquivo_sha256": sha256_of(path),
        "aba": data["sheet"],
        "linha_cabecalho": args.header_row,
        "linhas": n,
        "primeira_linha": rows[0][0],
        "ultima_linha": rows[-1][0],
        "colunas_total": len(cols),
        "dicionario": Path(args.mapeamento).as_posix() if args.mapeamento else None,
        "gerado_em": now_iso(),
        "avisos": data["avisos"],
        "colunas": [c.resumo() for c in cols],
        "regras": regras,
        "regras_linha": linha_regras,
        "pendencias": sorted(pendencias, key=lambda p: (p["ordem"], -len(p["ocorrencias"]))),
    }
    out = Path(args.out) if args.out else default_out(path)
    dp_path = out / "_work" / f"{safe_name(data['sheet'])}.depara.json"
    dump_depara(dp_path, dp)
    imprimir_sugestao(dp)
    print()
    print(f"Sugestões: {dp_path}")


def imprimir_sugestao(dp: dict) -> None:
    regras, pend = dp["regras"], dp["pendencias"]
    n = dp["linhas"]
    por_conf = collections.Counter("sem sugestão" if r["acao"] == "revisar" else r["confianca"] for r in regras)
    celulas = sum(r["ocorrencias"] for r in regras if r["acao"] != "revisar")
    cols = {r["coluna"] for r in regras}
    print(f"Aba '{dp['aba']}': {br_int(n)} linhas x {dp['colunas_total']} colunas "
          f"(linhas {dp['primeira_linha']}–{dp['ultima_linha']} do Excel).")
    if dp.get("dicionario"):
        print(f"Dicionário usado: {dp['dicionario']}")
    print(f"De-paras sugeridos: {br_int(len(regras))} em {len(cols)} colunas | "
          f"alta {br_int(por_conf['alta'])} | média {br_int(por_conf['media'])} | baixa {br_int(por_conf['baixa'])} | "
          f"sem sugestão (revisar) {br_int(por_conf['sem sugestão'])}")
    print(f"Células com correção sugerida: {br_int(celulas)}")
    por_corr = collections.defaultdict(lambda: [0, 0])
    for r in regras:
        por_corr[r["correcao"]][0] += 1
        por_corr[r["correcao"]][1] += r["ocorrencias"]
    print("Por correção: " + " | ".join(f"{k} {br_int(v[0])}/{br_int(v[1])} cél."
                                        for k, v in sorted(por_corr.items(), key=lambda kv: ORDEM_CORRECAO.get(kv[0], 99))))
    for r in dp["regras_linha"]:
        if r["correcao"] == "colunas_trocadas":
            print(f"{r['id']} colunas trocadas {r['colunas'][0]} ↔ {r['colunas'][1]}: {br_int(r['ocorrencias'])} linhas "
                  f"(aplicar={r['aplicar']}) | ex.: " + "; ".join(f"L{e[0]} {short(e[1], 25)!r} ↔ {short(e[2], 25)!r}"
                                                                  for e in r["exemplos"][:2]))
        else:
            print(f"{r['id']} linhas repetidas: {br_int(r['ocorrencias'])} (aplicar={r['aplicar']}; "
                  f"desconsideradas: {', '.join(r['colunas_desconsideradas']) or 'nenhuma'})")
    n_pend = sum(len(p["ocorrencias"]) for p in pend)
    print(f"Pendências sem correção automática: {br_int(n_pend)} células em {len({p['coluna'] for p in pend})} colunas")
    print()
    by_col = collections.defaultdict(list)
    for r in regras:
        by_col[r["ordem"]].append(r)
    pend_col = collections.defaultdict(list)
    for p in pend:
        pend_col[p["ordem"]].append(p)
    for c in dp["colunas"]:
        rr, pp = by_col.get(c["ordem"], []), pend_col.get(c["ordem"], [])
        if not rr and not pp:
            continue
        cel = sum(r["ocorrencias"] for r in rr)
        print(f"{c['ordem']:>3} {c['nome']:<26} {c['tipo']:<9} {c['perfil']:<12} "
              f"{plural(len(rr), 'de-para', 'de-paras')}, {plural(cel, 'célula', 'células')}"
              + (f" | dom. {c['dominio_total']}" if c.get("dominio_total") else ""))
        grupos = collections.defaultdict(list)
        for r in rr:
            grupos[(r["correcao"], r["acao"])].append(r)
        for (corr, acao), lst in sorted(grupos.items(), key=lambda kv: -sum(r["ocorrencias"] for r in kv[1])):
            lst.sort(key=lambda r: -r["ocorrencias"])
            ex = ", ".join(f"{short(visivel(r['de']), 22)!r}→" + (repr(short(r['para'], 18)) if r["acao"] == "corrigir"
                                                                    else ("∅" if r["acao"] == "anular" else "?"))
                           + f"×{r['ocorrencias']}" + ("" if r["aplicar"] else "(não)")
                           for r in lst[:4])
            rec = sum(r.get("recuperadas", 0) for r in lst)
            print(f"      - {corr} [{ACAO_ROTULO.get(acao, acao)}] {len(lst)}/{sum(r['ocorrencias'] for r in lst)}"
                  + (f" ({rec} recuperadas de outra coluna)" if rec else "") + f" | {ex}"
                  + (f" | ex. motivo: {short(lst[0]['motivo'], 110)}" if corr in ("outra_coluna", "valor_unico", "fora_do_dominio") else ""))
        for p in pp:
            ex = ", ".join(repr(short(o[1], 22)) for o in p["ocorrencias"][:3])
            print(f"      · pendência: {p['motivo']} ×{len(p['ocorrencias'])} | ex: {ex}")
        for nota in c.get("notas", []):
            print(f"      · nota: {nota}")


# --------------------------------------------------------------------------- cruzar


def cruzar_par(data, linhas, par) -> None:
    """Para cada linha do filtro, acha outra linha (fora do filtro) com o mesmo valor em `par` e compara as duas."""
    header = data["header"]
    jp = header.index(par)
    por_val = collections.defaultdict(list)
    for linha, r in data["rows"]:
        if linha not in linhas and not is_empty(r[jp]):
            por_val[canon(r[jp])].append((linha, r))
    com_par, iguais = 0, 0
    difs, so_forma, ex = collections.Counter(), collections.Counter(), {}
    for linha, r in data["rows"]:
        if linha not in linhas or is_empty(r[jp]) or not por_val.get(canon(r[jp])):
            continue
        com_par += 1
        l2, r2 = por_val[canon(r[jp])][0]
        n_dif = 0
        for j, nome in enumerate(header):
            a, b = r[j], r2[j]
            if a == b or (is_empty(a) and is_empty(b)):
                continue
            n_dif += 1
            difs[nome] += 1
            if isinstance(a, str) and isinstance(b, str) and norm_key(a) == norm_key(b):
                so_forma[nome] += 1
            ex.setdefault(nome, (linha, a, l2, b))
        iguais += n_dif == 0
    print(f"\npar por {par}: {br_int(com_par)} de {br_int(len(linhas))} linhas têm outra linha, fora do filtro, com o "
          f"mesmo {par} ({br_int(iguais)} idênticas em todas as colunas)")
    if not difs:
        return
    print(f"colunas em que a linha difere do par ({len(difs)} de {len(header)}):")
    for nome, c in difs.most_common():
        l1, a, l2, b = ex[nome]
        fa = visivel(a) if isinstance(a, str) else canon(a)
        fb = visivel(b) if isinstance(b, str) else canon(b)
        forma = f" | só caixa/acento/espaço: {br_int(so_forma[nome])}" if so_forma[nome] else ""
        print(f"  {nome:<28} {br_int(c):>8}{forma} | ex.: L{l1} {json.dumps(short(fa, 40), ensure_ascii=False)}"
              f" × L{l2} {json.dumps(short(fb, 40), ensure_ascii=False)}")


def cmd_cruzar(args) -> None:
    dp = load_json(Path(args.depara))
    linhas = set()
    rotulo = ""
    if args.id:
        alvo = [r for r in dp["regras"] + dp["regras_linha"] if r["id"] == args.id]
        if not alvo:
            die(f"de-para {args.id} nao existe.")
        r = alvo[0]
        linhas = set(r.get("linhas") or [p[0] for p in r.get("pares", [])])
        rotulo = f"{args.id} ({r['correcao']})"
    elif args.pendencia:
        for p in dp["pendencias"]:
            if p["coluna"] == args.coluna and args.pendencia in p["motivo"]:
                linhas.update(o[0] for o in p["ocorrencias"])
        rotulo = f"pendência '{args.pendencia}' em {args.coluna}"
    else:
        if not args.coluna:
            die("informe --coluna (ou --id).")
        for r in dp["regras"]:
            if r["coluna"] != args.coluna:
                continue
            if args.de is not None and r["de"] != args.de:
                continue
            if args.correcao and r["correcao"] != args.correcao:
                continue
            linhas.update(r["linhas"])
        rotulo = f"{args.coluna}" + (f" de={json.dumps(args.de, ensure_ascii=False)}" if args.de is not None else "") \
                 + (f" correção={args.correcao}" if args.correcao else "")
    if not linhas:
        die("nenhuma linha para esse filtro (confira --coluna, --de, --correcao ou --id).")
    if not args.com and not args.par:
        die("informe --com (colunas a cruzar) e/ou --par (coluna para achar a linha equivalente).")
    data = read_sheet(Path(dp["arquivo"]), dp["aba"], dp["linha_cabecalho"])
    for nome in args.com + ([args.par] if args.par else []):
        if nome not in data["header"]:
            die(f"coluna '{nome}' nao existe na aba.")
    print(f"{br_int(len(linhas))} linhas: {rotulo}")
    if args.par:
        cruzar_par(data, linhas, args.par)
    for nome in args.com:
        i = data["header"].index(nome)
        marc, todas = collections.Counter(), collections.Counter()
        for linha, r in data["rows"]:
            k = "(vazio)" if is_empty(r[i]) else short(visivel(r[i]) if isinstance(r[i], str) else canon(r[i]), 40)
            todas[k] += 1
            if linha in linhas:
                marc[k] += 1
        print(f"\n{nome}: {len(marc)} valores distintos nessas linhas")
        for k, c in marc.most_common(args.top):
            print(f"  {json.dumps(k, ensure_ascii=False):<44} {br_int(c):>8} ({br_share(c, len(linhas)):>6})"
                  f"  | {br_share(c, todas[k]):>6} de todas as linhas com esse valor")


# --------------------------------------------------------------------------- aplicar


def casa_decisao(d: dict, r: dict) -> bool:
    if d.get("id"):
        return r["id"] == d["id"]
    if d.get("coluna") != r["coluna"]:
        return False
    if "de" in d:
        de = d["de"] if isinstance(d["de"], str) else canon(d["de"])
        if r["de"] != de:
            return False
    if d.get("correcao") and r["correcao"] != d["correcao"]:
        return False
    return "de" in d or bool(d.get("correcao"))


def aplicar_revisao(dp: dict, rev: dict):
    regras, linha_regras = dp["regras"], dp["regras_linha"]
    tipos = {c["nome"]: c["tipo"] for c in dp["colunas"]}
    ordens = {c["nome"]: c["ordem"] for c in dp["colunas"]}
    for r in regras + linha_regras:
        r["origem"], r["decisao"], r["aplicar_sugerido"] = "sugestão", None, r["aplicar"]
    avisos, manuais = [], []
    for i, d in enumerate(rev.get("decisoes", []) or [], 1):
        motivo = d.get("motivo")
        if not motivo:
            avisos.append(f"decisão {i} sem 'motivo' (toda decisão precisa da evidência)")
        tipo = d.get("tipo")
        if tipo == "remover_linhas":
            if d.get("coluna") not in tipos or not d.get("pendencia_contem"):
                avisos.append(f"decisão {i} (remover_linhas) precisa de 'coluna' existente e 'pendencia_contem'")
                continue
            dp.setdefault("remocoes", []).append({"coluna": d["coluna"], "pendencia_contem": str(d["pendencia_contem"]),
                                                  "aplicar": bool(d.get("aplicar", True)), "motivo": motivo or ""})
            continue
        if tipo in ("colunas_trocadas", "linha_duplicada") or str(d.get("id", "")).startswith(("TC-", "LD-")):
            alvo = [r for r in linha_regras if (d.get("id") and r["id"] == d["id"])
                    or (not d.get("id") and r["correcao"] == tipo
                        and (not d.get("colunas") or set(d["colunas"]) == set(r.get("colunas", []))))]
            if not alvo:
                avisos.append(f"decisão {i} ({tipo or d.get('id')}) não corresponde a nenhuma correção entre linhas")
            for r in alvo:
                r["aplicar"], r["decisao"], r["origem"] = bool(d.get("aplicar", True)), motivo, "revisão"
            continue
        alvo = [r for r in regras if casa_decisao(d, r)]
        if not alvo and not d.get("id") and d.get("coluna") and "de" in d and "para" in d:
            if d["coluna"] not in tipos:
                avisos.append(f"decisão {i}: coluna '{d['coluna']}' não existe")
                continue
            r = {"id": f"MN-{len(manuais) + 1:02d}", "coluna": d["coluna"], "ordem": ordens[d["coluna"]],
                 "correcao": "manual", "acao": "corrigir", "de": d["de"] if isinstance(d["de"], str) else canon(d["de"]),
                 "de_tipo": "*", "para": None, "para_tipo": None, "confianca": "revisão", "aplicar": True,
                 "motivo": motivo or "", "ocorrencias": 0, "linhas": [], "origem": "revisão", "decisao": motivo,
                 "aplicar_sugerido": None}
            alvo = [r]
            manuais.append(r)
        if not alvo:
            avisos.append(f"decisão {i} não corresponde a nenhum de-para (confira coluna, de, correcao ou id)")
            continue
        for r in alvo:
            if "para" in d:
                para = d["para"]
                ptipo = d.get("para_tipo") or ("vazio" if para is None else tipos.get(r["coluna"], "texto"))
                try:
                    tip = valor_tipado(para if para is None or isinstance(para, str) else canon(para), ptipo)
                except (ValueError, InvalidOperation) as exc:
                    die(f"decisão {i}: 'para' {para!r} não converte para {ptipo} ({exc}). Use 'para_tipo'.")
                r["para"] = canon(tip) if tip is not None else None
                r["para_tipo"] = tipo_de(tip)
                r["acao"] = "anular" if tip is None else "corrigir"
            r["aplicar"] = bool(d.get("aplicar", True)) and not d.get("legitimo")
            r["legitimo"] = bool(d.get("legitimo"))
            if r["aplicar"] and r["acao"] == "revisar":
                avisos.append(f"decisão {i}: {r['id']} não tem sugestão; informe 'para' (ou null para esvaziar)")
                r["aplicar"] = False
            r["decisao"], r["origem"] = motivo, "revisão"
    regras.extend(manuais)
    return avisos


def cmd_aplicar(args) -> None:
    dp_path = Path(args.depara)
    dp = load_json(dp_path)
    if args.revisao:
        rev_path = Path(args.revisao)
    else:
        rev_path = dp_path.with_name(dp_path.name.replace(".depara.json", ".revisao.json"))
    rev = load_json(rev_path) if rev_path.exists() else {}
    avisos = aplicar_revisao(dp, rev)
    src = Path(dp["arquivo"])
    if not src.exists():
        die(f"arquivo de origem nao encontrado: {src} (rode o aplicar da mesma pasta do sugerir).")
    if sha256_of(src) != dp.get("arquivo_sha256"):
        die("o arquivo de origem mudou depois do 'sugerir'. Rode o 'sugerir' de novo.")
    data = read_sheet(src, dp["aba"], dp["linha_cabecalho"])
    header = data["header"]
    if header != [c["nome"] for c in dp["colunas"]]:
        die("as colunas da aba mudaram depois do 'sugerir'. Rode o 'sugerir' de novo.")
    rows = data["rows"]
    linhas = [er for er, _ in rows]
    pos = {l: k for k, l in enumerate(linhas)}
    orig = [r for _, r in rows]
    trab = [list(r) for r in orig]
    idx = {nome: i for i, nome in enumerate(header)}
    tipos = {c["nome"]: c["tipo"] for c in dp["colunas"]}
    mudancas = {}   # (k, j) -> {"depois", "correcoes", "ids"}
    pendentes = {}  # (k, j) -> (motivo, origem)
    legitimas = {}  # (k, j) -> id do de-para que a revisao manteve como legitimo

    def mudar(k, j, novo, correcao, rid):
        m = mudancas.setdefault((k, j), {"depois": None, "correcoes": [], "ids": []})
        m["depois"] = novo
        m["correcoes"].append(correcao)
        m["ids"].append(rid)
        trab[k][j] = novo

    # 1. colunas trocadas
    for r in dp["regras_linha"]:
        if r["correcao"] != "colunas_trocadas":
            continue
        a, b = idx[r["colunas"][0]], idx[r["colunas"][1]]
        r["celulas"] = 0
        for l in r["linhas"]:
            k = pos.get(l)
            if k is None:
                continue
            if r["aplicar"]:
                va, vb = trab[k][a], trab[k][b]
                mudar(k, a, vb, "colunas_trocadas", r["id"])
                mudar(k, b, va, "colunas_trocadas", r["id"])
                r["celulas"] += 2
            else:
                pendentes[(k, a)] = (f"parece trocado com {r['colunas'][1]} (troca não aplicada)", r["id"])
                pendentes[(k, b)] = (f"parece trocado com {r['colunas'][0]} (troca não aplicada)", r["id"])
    # 2. de-paras incondicionais
    incond = collections.defaultdict(dict)
    manual = collections.defaultdict(dict)
    cond = collections.defaultdict(list)
    for r in dp["regras"]:
        r["celulas"] = 0
        if r.get("condicao"):
            cond[r["coluna"]].append(r)
        elif r["de_tipo"] == "*":
            manual[r["coluna"]][r["de"]] = r
        else:
            incond[r["coluna"]][(r["de_tipo"], r["de"])] = r
    pass1 = {}
    for nome, j in idx.items():
        rmap, mmap = incond.get(nome, {}), manual.get(nome, {})
        if not rmap and not mmap:
            continue
        for k in range(len(trab)):
            v = trab[k][j]
            if is_empty(v):
                continue
            key = key_of(v)
            r = mmap.get(key[1]) or rmap.get(key)
            if r is None:
                continue
            if r["correcao"] == "manual":
                r["ocorrencias"] += 1
                r["linhas"].append(linhas[k])
            if r["aplicar"] and r["acao"] in ("corrigir", "anular"):
                novo = valor_tipado(r["para"], r["para_tipo"]) if r["acao"] == "corrigir" else None
                pass1[(k, j)] = (v, novo, r)
            elif r.get("legitimo"):
                legitimas[(k, j)] = r["id"]
            else:
                pendentes[(k, j)] = (f"de-para não aplicado: {r['motivo']}", r["id"])
    for (k, j), (_, novo, r) in pass1.items():
        mudar(k, j, novo, r["correcao"], r["id"])
        r["celulas"] += 1
    # 3. de-paras condicionais (recuperados de outra coluna), com os valores ja corrigidos da coluna-fonte
    for nome, lst in cond.items():
        j = idx[nome]
        tab = {}
        for r in lst:
            jb = idx[r["condicao"]["coluna"]]
            for cv in r["condicao"]["valores"]:
                tab[((r["de_tipo"], r["de"]), jb, cv)] = r
        fontes = {idx[r["condicao"]["coluna"]] for r in lst}
        for k in range(len(trab)):
            key = key_of(orig[k][j]) if (k, j) not in mudancas or "colunas_trocadas" not in mudancas[(k, j)]["correcoes"] \
                else key_of(mudancas[(k, j)]["depois"])
            if (k, j) in pass1:
                key = key_of(pass1[(k, j)][0])
            for jb in fontes:
                vb = trab[k][jb]
                r = tab.get((key, jb, "" if is_empty(vb) else canon(vb)))
                if r is None:
                    continue
                if r["aplicar"]:
                    novo = valor_tipado(r["para"], r["para_tipo"])
                    if (k, j) in pass1:
                        pass1[(k, j)][2]["celulas"] -= 1
                        m = mudancas[(k, j)]
                        m["correcoes"].pop()
                        m["ids"].pop()
                    mudar(k, j, novo, r["correcao"], r["id"])
                    r["celulas"] += 1
                    pendentes.pop((k, j), None)
                    legitimas.pop((k, j), None)
                break
    # 4. pendencias do sugerir (menos as descartadas na revisao, com evidencia)
    descartes = rev.get("pendencias_ignoradas", []) or []
    for d in descartes:
        d["_celulas"] = 0
        if not d.get("motivo"):
            avisos.append(f"pendência ignorada em {d.get('coluna')} sem 'motivo' (toda decisão precisa da evidência)")
    def descarte_de(coluna, motivo):
        return next((d for d in descartes if d.get("coluna") == coluna
                     and str(d.get("motivo_contem", "")) in motivo), None)

    chaves_rep = []  # recalculadas no fim, sobre os valores tratados e sem as linhas removidas
    for p in dp["pendencias"]:
        if p["motivo"].startswith("chave repetida"):
            chaves_rep.append(p["coluna"])
            continue
        j = idx[p["coluna"]]
        desc = descarte_de(p["coluna"], p["motivo"])
        for o in p["ocorrencias"]:
            k = pos.get(o[0])
            if k is None or (k, j) in mudancas or (k, j) in legitimas:
                continue
            if desc is not None:
                desc["_celulas"] += 1
                continue
            pendentes.setdefault((k, j), (p["motivo"], "pendência"))
    # 5. linhas removidas: repetidas (LD) e as que a revisao mandou remover, com evidencia
    removidas = {}  # linha -> (igual a linha, motivo)
    for r in dp["regras_linha"]:
        if r["correcao"] == "linha_duplicada" and r["aplicar"]:
            for linha, igual in r["pares"]:
                removidas[linha] = (igual, f"{r['id']}: cópia exata de outra linha")
    for d in dp.get("remocoes", []):
        d["_linhas"] = 0
        if not d["aplicar"]:
            continue
        for p in dp["pendencias"]:
            if p["coluna"] != d["coluna"] or d["pendencia_contem"] not in p["motivo"]:
                continue
            for o in p["ocorrencias"]:
                if o[0] in pos and o[0] not in removidas:
                    removidas[o[0]] = ("", f"revisão: {d['motivo']}")
                    d["_linhas"] += 1
        if not d["_linhas"]:
            avisos.append(f"remover_linhas em {d['coluna']} ('{d['pendencia_contem']}') não cobre nenhuma linha: "
                          f"confira coluna e pendencia_contem")
    # 6. chaves repetidas, recalculadas depois das correcoes e remocoes
    for nome in dict.fromkeys(chaves_rep):
        j = idx[nome]
        vistos, reps = {}, []
        for k in range(len(trab)):
            v = trab[k][j]
            if linhas[k] in removidas or is_empty(v):
                continue
            c = canon(v)
            if c in vistos:
                reps.append(k)
            else:
                vistos[c] = k
        if not reps:
            continue
        n_val = len({canon(trab[k][j]) for k in reps})
        motivo = f"chave repetida ({plural(n_val, 'valor usado', 'valores usados')} em mais de uma linha)"
        desc = descarte_de(nome, motivo)
        for k in reps:
            if (k, j) in legitimas:
                continue
            if desc is not None:
                desc["_celulas"] += 1
                continue
            pendentes.setdefault((k, j), (motivo, "pendência"))
    for d in descartes:
        if not d["_celulas"]:
            avisos.append(f"pendência ignorada em {d.get('coluna')} ('{d.get('motivo_contem', '')}') não cobre nenhuma "
                          f"célula: confira coluna e motivo_contem")
    stats = calcular_stats(dp, header, orig, trab, linhas, mudancas, pendentes, removidas, tipos)
    for r in dp["regras"]:
        r["celulas_legitimas"] = 0
    por_id = {r["id"]: r for r in dp["regras"]}
    for (k, j), rid in legitimas.items():
        if linhas[k] not in removidas:
            por_id[rid]["celulas_legitimas"] += 1
    stats["pend_final"] = [
        (linhas[k], header[j], visivel(orig[k][j]) if isinstance(orig[k][j], str) else canon(orig[k][j]), motivo, origem)
        for (k, j), (motivo, origem) in sorted(pendentes.items(), key=lambda kv: (kv[0][1], kv[0][0]))
        if (k, j) not in mudancas and linhas[k] not in removidas]
    out = Path(args.out) if args.out else dp_path.parent.parent
    out.mkdir(parents=True, exist_ok=True)
    nome = safe_name(dp["aba"])
    xlsx_path = out / f"{nome}.tratado.xlsx"
    md_path = out / f"{nome}.depara.md"
    if xlsx_path.resolve() == src.resolve():
        die("o arquivo tratado nao pode sobrescrever o arquivo de origem.")
    escrever_xlsx(xlsx_path, dp, rev, header, orig, trab, linhas, mudancas, pendentes, removidas, stats)
    md_path.write_text(render_md(dp, rev, stats, xlsx_path.name, avisos), encoding="utf-8")
    imprimir_aplicacao(dp, stats, avisos, rev_path if rev else None, md_path, xlsx_path)


def calcular_stats(dp, header, orig, trab, linhas, mudancas, pendentes, removidas, tipos):
    vivos = [k for k in range(len(trab)) if linhas[k] not in removidas]
    vivos_set = set(vivos)
    por_col = []
    for j, nome in enumerate(header):
        tipo = tipos[nome]
        antes_p = sum(1 for r in orig if not is_empty(r[j]))
        antes_ok = sum(1 for r in orig if tipo_ok(r[j], tipo))
        depois_p = sum(1 for k in vivos if not is_empty(trab[k][j]))
        depois_ok = sum(1 for k in vivos if tipo_ok(trab[k][j], tipo))
        alt = sum(1 for (k, jj) in mudancas if jj == j and k in vivos_set)
        pen = sum(1 for (k, jj) in pendentes if jj == j and k in vivos_set and (k, jj) not in mudancas)
        por_col.append({"ordem": j + 1, "nome": nome, "tipo": tipo, "antes_preenchidas": antes_p,
                        "antes_tipo_ok": antes_ok, "depois_preenchidas": depois_p, "depois_tipo_ok": depois_ok,
                        "alteradas": alt, "pendentes": pen})
    alteradas = sum(1 for (k, _) in mudancas if k in vivos_set)
    linhas_alt = len({k for (k, _) in mudancas if k in vivos_set})
    pend = sum(1 for (k, j) in pendentes if k in vivos_set and (k, j) not in mudancas)
    preench = sum(c["antes_preenchidas"] for c in por_col)
    regras = dp["regras"]
    return {
        "por_col": por_col, "alteradas": alteradas, "linhas_alteradas": linhas_alt, "pendentes": pend,
        "linhas_pendentes": len({k for (k, j) in pendentes if k in vivos_set and (k, j) not in mudancas}),
        "removidas": len(removidas), "linhas_finais": len(vivos), "preenchidas": preench,
        "regras": len(regras), "aplicadas": sum(1 for r in regras if r["aplicar"] and r["acao"] != "revisar"),
        "legitimas": sum(1 for r in regras if r.get("legitimo")),
        "recuperadas": sum(1 for r in regras if r["acao"] == "revisar" and not r.get("legitimo")
                           and r.get("recuperadas", 0) >= r["ocorrencias"]),
        "sem_sugestao": sum(1 for r in regras if r["acao"] == "revisar" and not r.get("legitimo")
                            and r.get("recuperadas", 0) < r["ocorrencias"]),
        "nao_aplicadas": sum(1 for r in regras if not r["aplicar"] and r["acao"] != "revisar" and not r.get("legitimo")),
        "colunas_alteradas": sum(1 for c in por_col if c["alteradas"]),
        "colunas_pendentes": sum(1 for c in por_col if c["pendentes"]),
    }


def imprimir_aplicacao(dp, stats, avisos, rev_path, md_path, xlsx_path):
    for a in avisos:
        aviso(a)
    s = stats
    print(f"De-paras: {br_int(s['regras'])} | aplicados {br_int(s['aplicadas'])} | resolvidos por outra coluna "
          f"{br_int(s['recuperadas'])} | mantidos (legítimos) {br_int(s['legitimas'])} | não aplicados "
          f"{br_int(s['nao_aplicadas'])} | sem sugestão {br_int(s['sem_sugestao'])}")
    print(f"Células corrigidas: {br_int(s['alteradas'])} de {br_int(s['preenchidas'])} preenchidas "
          f"({br_share(s['alteradas'], s['preenchidas'])}) em {s['colunas_alteradas']} colunas e "
          f"{br_int(s['linhas_alteradas'])} linhas")
    print(f"Pendências (ficaram como estão, em amarelo): {br_int(s['pendentes'])} células em "
          f"{s['colunas_pendentes']} colunas e {br_int(s['linhas_pendentes'])} linhas")
    print(f"Linhas removidas: {br_int(s['removidas'])} | linhas na aba tratada: {br_int(s['linhas_finais'])}")
    for r in dp["regras_linha"]:
        print(f"  {r['id']} {r['correcao']}: aplicar={r['aplicar']}" + (f" ({r.get('celulas', 0)} células)"
                                                                         if r["correcao"] == "colunas_trocadas" else ""))
    melhores = sorted(s["por_col"], key=lambda c: -c["alteradas"])[:8]
    print("Colunas com mais correções: " + " | ".join(
        f"{c['nome']} {br_int(c['alteradas'])}" for c in melhores if c["alteradas"]))
    tipo_ruim = [c for c in s["por_col"] if c["depois_preenchidas"] and c["depois_tipo_ok"] < c["depois_preenchidas"]]
    if tipo_ruim:
        print("Ainda fora do tipo esperado: " + " | ".join(
            f"{c['nome']} {br_int(c['depois_preenchidas'] - c['depois_tipo_ok'])}" for c in tipo_ruim))
    nao_usadas = [r for r in dp["regras"] if r["origem"] == "revisão" and r["correcao"] == "manual" and not r["ocorrencias"]]
    for r in nao_usadas:
        aviso(f"de-para manual {r['id']} ({r['coluna']} = {r['de']!r}) não encontrou nenhuma célula")
    if rev_path:
        print(f"Revisão:  {rev_path}")
    print(f"Markdown: {md_path}")
    print(f"Excel:    {xlsx_path}")


# --------------------------------------------------------------------------- Excel tratado

FILL_ALT = PatternFill("solid", start_color="C6EFCE", end_color="C6EFCE")
FILL_PEN = PatternFill("solid", start_color="FFEB9C", end_color="FFEB9C")
FILL_HEAD = PatternFill("solid", start_color="D9E1F2", end_color="D9E1F2")
FONT_HEAD = Font(bold=True)
FONT_TIT = Font(bold=True, size=14)


def xl(ws, v, fill=None, font=None, wrap=False, fmt=None):
    if isinstance(v, str):
        v = ILLEGAL_CHARACTERS_RE.sub("", v)
        if len(v) > 32767:
            v = v[:32767]
    needs = fill is not None or font is not None or wrap or fmt or (isinstance(v, str) and v.startswith("="))
    if not needs:
        return v
    c = WriteOnlyCell(ws, value=v)
    if isinstance(v, str) and v.startswith("="):
        c.data_type = "s"
    if fill is not None:
        c.fill = fill
    if font is not None:
        c.font = font
    if wrap:
        c.alignment = Alignment(wrap_text=True, vertical="top")
    if fmt:
        c.number_format = fmt
    return c


def tabela(ws, cab, linhas_tab, larguras):
    for i, w in enumerate(larguras, 1):
        ws.column_dimensions[get_column_letter(i)].width = w
    ws.freeze_panes = "A2"
    ws.append([xl(ws, h, FILL_HEAD, FONT_HEAD) for h in cab])
    for row in linhas_tab:
        ws.append([xl(ws, v) for v in row])
    if linhas_tab:
        ws.auto_filter.ref = f"A1:{get_column_letter(len(cab))}{len(linhas_tab) + 1}"


def para_saida(v, tipo):
    """Valor gravado na aba tratada: datas sem horario viram date (formato AAAA-MM-DD)."""
    if tipo == "data" and isinstance(v, dt.datetime) and is_midnight(v):
        return v.date()
    return v


def escrever_xlsx(path, dp, rev, header, orig, trab, linhas, mudancas, pendentes, removidas, stats):
    wb = openpyxl.Workbook(write_only=True)
    tipos = {c["nome"]: c["tipo"] for c in dp["colunas"]}
    nome_aba = dp["aba"] if dp["aba"] not in ("Resumo", "De_Para", "Pendencias", "Alteracoes", "Linhas_Removidas") \
        else (dp["aba"] + "_tratada")[:31]
    s = stats
    # Resumo
    ws = wb.create_sheet("Resumo")
    ws.column_dimensions["A"].width = 34
    for col_l, w in zip("BCDEFG", (24, 14, 14, 16, 16, 18)):
        ws.column_dimensions[col_l].width = w
    ws.append([xl(ws, f"De-para e dados tratados · {dp['aba']}", font=FONT_TIT)])
    ws.append([])
    meta = [
        ("Arquivo de origem (não alterado)", dp["arquivo"]),
        ("Aba", dp["aba"]),
        ("Linhas · colunas", f"{br_int(dp['linhas'])} · {dp['colunas_total']}"),
        ("Gerado em", now_iso()),
        ("De-paras sugeridos", s["regras"]),
        ("De-paras aplicados", s["aplicadas"]),
        ("De-paras resolvidos por outra coluna", s["recuperadas"]),
        ("De-paras mantidos (valor legítimo)", s["legitimas"]),
        ("De-paras não aplicados", s["nao_aplicadas"]),
        ("De-paras sem sugestão (pendentes)", s["sem_sugestao"]),
        ("Células corrigidas", s["alteradas"]),
        ("Linhas com alguma correção", s["linhas_alteradas"]),
        ("Células pendentes", s["pendentes"]),
        ("Linhas removidas", s["removidas"]),
        ("Linhas na aba tratada", s["linhas_finais"]),
    ]
    for k, v in meta:
        ws.append([xl(ws, k, font=FONT_HEAD), xl(ws, v)])
    ws.append([])
    ws.append([xl(ws, "Cores na aba tratada", font=FONT_HEAD)])
    ws.append([xl(ws, "Célula corrigida por um de-para", fill=FILL_ALT), "detalhe na aba Alteracoes"])
    ws.append([xl(ws, "Pendência: ficou como estava", fill=FILL_PEN), "motivo na aba Pendencias"])
    if rev.get("resumo"):
        ws.append([])
        ws.append([xl(ws, "Resumo da revisão", font=FONT_HEAD)])
        ws.append([xl(ws, rev["resumo"], wrap=True)])
    for titulo, chave in (("Principais achados", "achados"), ("Recomendações", "recomendacoes")):
        if rev.get(chave):
            ws.append([])
            ws.append([xl(ws, titulo, font=FONT_HEAD)])
            for a in rev[chave]:
                ws.append([xl(ws, "• " + a, wrap=True)])
    ws.append([])
    ws.append([xl(ws, h, FILL_HEAD, FONT_HEAD) for h in
               ("Coluna", "Tipo", "Corrigidas", "Pendentes", "No tipo: antes", "No tipo: depois", "Preenchidas depois")])
    for c in s["por_col"]:
        ws.append([c["nome"], c["tipo"], c["alteradas"], c["pendentes"],
                   xl(ws, c["antes_tipo_ok"] / c["antes_preenchidas"] if c["antes_preenchidas"] else None, fmt="0.0%"),
                   xl(ws, c["depois_tipo_ok"] / c["depois_preenchidas"] if c["depois_preenchidas"] else None, fmt="0.0%"),
                   c["depois_preenchidas"]])
    # aba tratada
    ws = wb.create_sheet(nome_aba)
    larg = []
    for j, h in enumerate(header):
        amostra = [len(canon(trab[k][j])) for k in range(min(200, len(trab)))]
        larg.append(max(10, min(40, max([len(h)] + amostra) + 2)))
    for j, w in enumerate(larg, 1):
        ws.column_dimensions[get_column_letter(j)].width = w
    ws.freeze_panes = "A2"
    ws.append([xl(ws, h, FILL_HEAD, FONT_HEAD) for h in header])
    tipo_col = [tipos[h] for h in header]
    n_out = 0
    for k, row in enumerate(trab):
        if linhas[k] in removidas:
            continue
        out = []
        for j, v in enumerate(row):
            v = para_saida(v, tipo_col[j])
            if (k, j) in mudancas:
                out.append(xl(ws, v, FILL_ALT))
            elif (k, j) in pendentes:
                out.append(xl(ws, v, FILL_PEN))
            else:
                out.append(xl(ws, v))
        ws.append(out)
        n_out += 1
    ws.auto_filter.ref = f"A1:{get_column_letter(len(header))}{n_out + 1}"
    # De_Para
    ws = wb.create_sheet("De_Para")
    cab = ("ID", "Coluna", "Correção", "Ação", "De (como está)", "De (visível)", "Tipo original", "Condição",
           "Para", "Tipo novo", "Ocorrências", "Células alteradas", "Confiança", "Aplicado", "Origem", "Motivo",
           "Decisão da revisão", "Linhas (até 10)")
    linhas_tab = []
    for r in sorted(dp["regras"], key=lambda r: (r["ordem"], r["id"])):
        cnd = r.get("condicao")
        cond_txt = f"{cnd['coluna']} ∈ {{{', '.join(cnd['valores'][:20])}}}" + (" …" if len(cnd["valores"]) > 20 else "") \
            if cnd else ""
        linhas_tab.append([
            r["id"], r["coluna"], CORRECOES.get(r["correcao"], (r["correcao"],))[0], ACAO_ROTULO.get(r["acao"], r["acao"]),
            r["de"], visivel(r["de"]), r["de_tipo"] if r["de_tipo"] != "*" else "qualquer", cond_txt,
            "" if r["para"] is None else r["para"], r.get("para_tipo") or "", r["ocorrencias"], r.get("celulas", 0),
            r["confianca"], "SIM" if (r["aplicar"] and r["acao"] != "revisar")
            else ("NAO (legítimo)" if r.get("legitimo") else "NAO"), r["origem"], r["motivo"],
            r.get("decisao") or "", ", ".join(str(x) for x in r["linhas"][:10]),
        ])
    for r in dp["regras_linha"]:
        if r["correcao"] == "colunas_trocadas":
            linhas_tab.append([r["id"], " ↔ ".join(r["colunas"]), CORRECOES["colunas_trocadas"][0], "trocar", "", "", "",
                               "", "", "", r["ocorrencias"], r.get("celulas", 0), r["confianca"],
                               "SIM" if r["aplicar"] else "NAO", r["origem"], r["motivo"], r.get("decisao") or "",
                               ", ".join(str(x) for x in r["linhas"][:10])])
        else:
            linhas_tab.append([r["id"], "(linha inteira)", CORRECOES["linha_duplicada"][0], "remover linha", "", "", "",
                               "", "", "", r["ocorrencias"], 0, r["confianca"], "SIM" if r["aplicar"] else "NAO",
                               r["origem"], r["motivo"], r.get("decisao") or "",
                               ", ".join(f"{a}={b}" for a, b in r["pares"][:10])])
    tabela(ws, cab, linhas_tab, (9, 24, 22, 10, 26, 26, 10, 30, 26, 10, 11, 11, 10, 9, 10, 60, 50, 30))
    # Pendencias
    ws = wb.create_sheet("Pendencias")
    linhas_tab = []
    for (k, j), (motivo, origem) in sorted(pendentes.items(), key=lambda kv: (kv[0][1], linhas[kv[0][0]])):
        if (k, j) in mudancas or linhas[k] in removidas:
            continue
        linhas_tab.append([linhas[k], header[j], get_column_letter(j + 1), visivel(orig[k][j]) if isinstance(orig[k][j], str)
                           else para_saida(orig[k][j], tipo_col[j]), motivo, origem])
    tabela(ws, ("Linha (origem)", "Coluna", "Letra", "Valor", "Motivo", "Origem"), linhas_tab, (14, 26, 7, 32, 70, 12))
    # Alteracoes
    ws = wb.create_sheet("Alteracoes")
    nova = {}
    n = 1
    for k in range(len(trab)):
        if linhas[k] in removidas:
            continue
        n += 1
        nova[k] = n
    linhas_tab = []
    for (k, j), m in sorted(mudancas.items(), key=lambda kv: (linhas[kv[0][0]], kv[0][1])):
        if linhas[k] in removidas:
            continue
        antes = orig[k][j]
        linhas_tab.append([linhas[k], nova[k], header[j], get_column_letter(j + 1),
                           visivel(antes) if isinstance(antes, str) else para_saida(antes, tipo_col[j]),
                           "" if m["depois"] is None else para_saida(m["depois"], tipo_col[j]),
                           " + ".join(dict.fromkeys(m["correcoes"])), ", ".join(dict.fromkeys(m["ids"]))])
    tabela(ws, ("Linha (origem)", "Linha (tratada)", "Coluna", "Letra", "Antes", "Depois", "Correção", "De-para"),
           linhas_tab, (14, 14, 26, 7, 32, 32, 26, 16))
    if removidas:
        ws = wb.create_sheet("Linhas_Removidas")
        linhas_tab = []
        for k in range(len(trab)):
            if linhas[k] in removidas:
                igual, motivo = removidas[linhas[k]]
                linhas_tab.append([linhas[k], igual, motivo] + [para_saida(v, tipo_col[j]) for j, v in enumerate(orig[k])])
        tabela(ws, ["Linha (origem)", "Igual à linha", "Por que saiu"] + header, linhas_tab, [14, 14, 40] + larg)
    wb.save(path)


# --------------------------------------------------------------------------- Markdown


def frase(s: str) -> str:
    """Primeira letra maiuscula e sem ponto final (quem chama poe a pontuacao)."""
    s = (s or "").strip().rstrip(".")
    return s[:1].upper() + s[1:]


def md_esc(s: str) -> str:
    return str(s).replace("|", "\\|").replace("\n", " ")


def md_code(v) -> str:
    s = visivel(v) if isinstance(v, str) else canon(v)
    s = s.replace("|", "\\|")
    if "`" in s:
        return f"`` {s} ``"
    return f"`{s}`" if s else "`(vazio)`"


def md_para(r) -> str:
    if r["acao"] == "revisar":
        return "—"
    if r["para"] is None:
        return "*(vazio)*"
    return md_code(r["para"])


def md_de(r) -> str:
    de = "*(vazio)*" if r["de_tipo"] == "vazio" else md_code(r["de"])
    cnd = r.get("condicao")
    if cnd:
        vals = ", ".join(md_code(v) for v in cnd["valores"][:3]) + (f" +{len(cnd['valores']) - 3}" if len(cnd["valores"]) > 3 else "")
        de += f" quando `{cnd['coluna']}` = {vals}"
    return de


def md_aplicado(r) -> str:
    if r["acao"] == "revisar":
        return "revisar"
    txt = "sim" if r["aplicar"] else "não"
    if r.get("origem") == "revisão" and r.get("aplicar_sugerido") is not None and r["aplicar_sugerido"] != r["aplicar"]:
        txt += " (revisão)"
    elif r.get("origem") == "revisão":
        txt += " ✓"
    return txt


def render_md(dp: dict, rev: dict, s: dict, xlsx_name: str, avisos) -> str:
    regras = dp["regras"]
    cols = {c["nome"]: c for c in dp["colunas"]}
    L = []
    aba = dp["aba"]
    L.append(f"# De-para · {aba}")
    L.append("")
    L.append(f"De-paras sugeridos para arrumar os dados da aba `{aba}`. Cada de-para troca um valor original por "
             f"um valor corrigido (ou esvazia a célula), com o motivo e a confiança. O Excel "
             f"[`{xlsx_name}`]({xlsx_name}) traz a aba já tratada, a lista completa de de-paras, as pendências e o "
             f"log de cada célula alterada. O arquivo de origem não foi alterado.")
    L.append("")
    L.append("| | |")
    L.append("|---|---|")
    L.append(f"| Arquivo de origem | `{dp['arquivo']}` |")
    L.append(f"| Aba | `{aba}` (cabeçalho na linha {dp['linha_cabecalho']}) |")
    L.append(f"| Linhas · colunas | {br_int(dp['linhas'])} · {dp['colunas_total']} |")
    if dp.get("dicionario"):
        L.append(f"| Dicionário usado | `{dp['dicionario']}` |")
    L.append(f"| Sugerido em · aplicado em | {dp['gerado_em']} · {now_iso()} |")
    L.append(f"| Excel tratado | `{xlsx_name}` |")
    L.append("")
    L.append("## Resumo")
    L.append("")
    if rev.get("resumo"):
        L.append(rev["resumo"])
        L.append("")
    partes = [plural(s["aplicadas"], "aplicado", "aplicados")]
    for chave, sing, plur in (("recuperadas", "resolvido por outra coluna", "resolvidos por outra coluna"),
                              ("legitimas", "mantido como legítimo", "mantidos como legítimos"),
                              ("nao_aplicadas", "não aplicado", "não aplicados"),
                              ("sem_sugestao", "sem sugestão automática", "sem sugestão automática")):
        if s[chave]:
            partes.append(plural(s[chave], sing, plur))
    lista_txt = partes[0] if len(partes) == 1 else ", ".join(partes[:-1]) + " e " + partes[-1]
    L.append(f"- **{plural(s['regras'], 'de-para', 'de-paras')}**: {lista_txt}.")
    L.append(f"- **{br_int(s['alteradas'])} células corrigidas** ({br_share(s['alteradas'], s['preenchidas'])} das "
             f"preenchidas) em {s['colunas_alteradas']} colunas e {br_int(s['linhas_alteradas'])} linhas.")
    L.append(f"- **{br_int(s['pendentes'])} células pendentes** em {s['colunas_pendentes']} colunas: ficaram como "
             f"estavam e estão em amarelo no Excel.")
    n_desc = sum(d.get("_celulas", 0) for d in rev.get("pendencias_ignoradas", []) or []) \
        + sum(r.get("celulas_legitimas", 0) for r in regras)
    if n_desc:
        L.append(f"- **{br_int(n_desc)} suspeitas descartadas** na revisão por serem legítimas (ver *Pendências*).")
    for r in dp["regras_linha"]:
        if r["correcao"] == "colunas_trocadas":
            L.append(f"- **Colunas trocadas** `{r['colunas'][0]}` ↔ `{r['colunas'][1]}` em {br_int(r['ocorrencias'])} "
                     f"linhas: {'destrocadas' if r['aplicar'] else 'não destrocadas (pendência)'}.")
        else:
            L.append(f"- **{br_int(r['ocorrencias'])} linhas repetidas**: "
                     + (f"removidas da aba tratada (estão em `Linhas_Removidas`)." if r["aplicar"]
                        else "mantidas na aba tratada (a remoção não foi aprovada)."))
    for d in dp.get("remocoes", []):
        if d["aplicar"] and d.get("_linhas"):
            L.append(f"- **{plural(d['_linhas'], 'linha removida', 'linhas removidas')} pela revisão**: pendência "
                     f"*{md_esc(d['pendencia_contem'])}* em `{d['coluna']}` (estão em `Linhas_Removidas`).")
    L.append(f"- **{br_int(s['linhas_finais'])} linhas na aba tratada** (de {br_int(dp['linhas'])}).")
    L.append("")
    if rev.get("achados"):
        L.append("## Principais achados")
        L.append("")
        for a in rev["achados"]:
            L.append(f"- {a}")
        L.append("")
    if avisos:
        L.append("> **Avisos da revisão:** " + " · ".join(md_esc(a) for a in avisos))
        L.append("")
    # por correcao
    L.append("## De-paras por tipo de correção")
    L.append("")
    L.append("| Correção | O que faz | De-paras | Aplicados | Células corrigidas |")
    L.append("|---|---|---:|---:|---:|")
    por = collections.defaultdict(lambda: [0, 0, 0])
    for r in regras:
        por[r["correcao"]][0] += 1
        por[r["correcao"]][1] += 1 if (r["aplicar"] and r["acao"] != "revisar") else 0
        por[r["correcao"]][2] += r.get("celulas", 0)
    for corr, (q, a, cel) in sorted(por.items(), key=lambda kv: ORDEM_CORRECAO.get(kv[0], 99)):
        rot, desc = CORRECOES.get(corr, (corr, ""))
        L.append(f"| {rot} | {md_esc(desc)} | {br_int(q)} | {br_int(a)} | {br_int(cel)} |")
    L.append("")
    L.append("Confiança: **alta** = correção determinística (mesmo valor escrito de outro jeito); **média** = "
             "inferida dos dados (ex.: erro de digitação, sentinela, valor recuperado de outra coluna); **baixa** = "
             "palpite que só vale com evidência. Por padrão, só alta e média são aplicadas; a revisão pode mudar "
             "cada uma, sempre com motivo.")
    L.append("")
    # entre linhas
    if dp["regras_linha"]:
        L.append("## Correções entre colunas e linhas")
        L.append("")
        for r in dp["regras_linha"]:
            if r["correcao"] == "colunas_trocadas":
                L.append(f"### {r['id']} · `{r['colunas'][0]}` ↔ `{r['colunas'][1]}`")
                L.append("")
                L.append(f"{frase(md_esc(r['motivo']))}. **{br_int(r['ocorrencias'])} linhas**, "
                         f"{'aplicado' if r['aplicar'] else 'não aplicado'}"
                         + (f". Revisão: {frase(md_esc(r['decisao']))}" if r.get("decisao") else "") + ".")
                L.append("")
                L.append(f"| Linha | {r['colunas'][0]} (antes) | {r['colunas'][1]} (antes) |")
                L.append("|---:|---|---|")
                for e in r["exemplos"]:
                    L.append(f"| {e[0]} | {md_code(e[1])} | {md_code(e[2])} |")
                L.append("")
            else:
                L.append(f"### {r['id']} · Linhas repetidas")
                L.append("")
                L.append(f"{frase(md_esc(r['motivo']))}. **{br_int(r['ocorrencias'])} linhas** "
                         f"({'removidas' if r['aplicar'] else 'mantidas'})"
                         + (f". Revisão: {frase(md_esc(r['decisao']))}" if r.get("decisao") else "") + ". Exemplos (linha = "
                         "igual à linha): " + ", ".join(f"{a} = {b}" for a, b in r["pares"][:8]) + ".")
                L.append("")
    remocoes = [d for d in dp.get("remocoes", []) if d["aplicar"] and d.get("_linhas")]
    if remocoes:
        if not dp["regras_linha"]:
            L.append("## Correções entre colunas e linhas")
            L.append("")
        for d in remocoes:
            L.append(f"### Linhas removidas pela revisão · `{d['coluna']}`")
            L.append("")
            L.append(f"**{br_int(d['_linhas'])} linhas** com a pendência *{md_esc(d['pendencia_contem'])}* em "
                     f"`{d['coluna']}` saíram da aba tratada (estão em `Linhas_Removidas`). Revisão: "
                     f"{frase(md_esc(d['motivo']))}.")
            L.append("")
    # por coluna
    L.append("## De-paras por coluna")
    L.append("")
    L.append(f"Colunas em ordem da aba. Até {LIMITE_MD} de-paras por tipo de correção em cada coluna, os de mais "
             f"ocorrências primeiro; a lista completa está na aba `De_Para` do Excel. Na coluna *De*, `·` marca um "
             f"espaço nas pontas, `⍽` um NBSP, `∅` um caractere de largura zero, `⇥` uma tabulação e `↵` uma "
             f"quebra de linha.")
    L.append("")
    by_col = collections.defaultdict(list)
    for r in regras:
        by_col[r["coluna"]].append(r)
    for nome, c in cols.items():
        rr = by_col.get(nome)
        if not rr:
            continue
        cel = sum(r.get("celulas", 0) for r in rr)
        L.append(f"### {c['ordem']} · `{nome}`")
        L.append("")
        info = f"Tipo `{c['tipo']}`, perfil {c['perfil']}. {plural(len(rr), 'de-para', 'de-paras')}, " \
               f"{plural(cel, 'célula corrigida', 'células corrigidas')}."
        if c.get("dominio"):
            vals = ", ".join(f"`{md_esc(d['valor'])}`" for d in c["dominio"][:15])
            resto = c["dominio_total"] - min(15, len(c["dominio"]))
            origem = "do dicionário" if c.get("dominio_do_dicionario") else "inferidos"
            info += f" Valores válidos ({origem}, {c['dominio_total']}): {vals}" + (f" e mais {resto}" if resto > 0 else "") + "."
        L.append(info)
        L.append("")
        L.append("| ID | De | Para | Correção | Ocorr. | Confiança | Aplicado | Motivo |")
        L.append("|---|---|---|---|---:|---|---|---|")
        grupos = collections.defaultdict(list)
        for r in rr:
            grupos[r["correcao"]].append(r)
        omitidos = []
        for corr in sorted(grupos, key=lambda k: ORDEM_CORRECAO.get(k, 99)):
            lst = sorted(grupos[corr], key=lambda r: (-r["ocorrencias"], r["id"]))
            for r in lst[:LIMITE_MD]:
                motivo = r["motivo"] + (f" — revisão: {r['decisao']}" if r.get("decisao") else "")
                L.append(f"| {r['id']} | {md_de(r)} | {md_para(r)} | {CORRECOES.get(corr, (corr,))[0]} | "
                         f"{br_int(r['ocorrencias'])} | {r['confianca']} | {md_aplicado(r)} | {md_esc(short(motivo, 220))} |")
            if len(lst) > LIMITE_MD:
                resto = lst[LIMITE_MD:]
                omitidos.append(f"{plural(len(resto), 'de-para', 'de-paras')} de *{CORRECOES.get(corr, (corr,))[0].lower()}* "
                                f"({plural(sum(r['ocorrencias'] for r in resto), 'ocorrência', 'ocorrências')})")
        L.append("")
        if omitidos:
            L.append("Mais " + "; ".join(omitidos) + " na aba `De_Para`.")
            L.append("")
    # pendencias (estado final: sem celulas corrigidas, descartadas ou de linhas removidas)
    pend_final = s.get("pend_final", [])
    por_regra = collections.Counter(p[4] for p in pend_final)
    pend_por = collections.defaultdict(lambda: collections.defaultdict(list))
    for linha, coluna, valor, motivo, origem in pend_final:
        if origem == "pendência":
            pend_por[coluna][motivo].append((linha, valor))
    nao_aplic = [r for r in regras + dp["regras_linha"] if por_regra.get(r["id"])]
    L.append("## Pendências")
    L.append("")
    L.append("Células que ficaram como estavam, marcadas em amarelo na aba tratada. Valem para a próxima rodada de "
             "revisão ou para uma decisão de negócio. Lista completa na aba `Pendencias`.")
    L.append("")
    if nao_aplic:
        L.append("### De-paras não aplicados")
        L.append("")
        L.append("| ID | Coluna | De | Para sugerido | Células pendentes | Por quê |")
        L.append("|---|---|---|---|---:|---|")
        for r in sorted(nao_aplic, key=lambda r: (r.get("ordem", 0), -por_regra[r["id"]]))[:60]:
            if r["correcao"] == "colunas_trocadas":
                L.append(f"| {r['id']} | `{' ↔ '.join(r['colunas'])}` | — | troca | {br_int(por_regra[r['id']])} | "
                         f"{md_esc(short(r.get('decisao') or r['motivo'], 200))} |")
                continue
            porque = r.get("decisao") or ("sem sugestão automática: " + r["motivo"] if r["acao"] == "revisar"
                                          else f"confiança {r['confianca']}: {r['motivo']}")
            if r.get("recuperadas"):
                porque += f" ({br_int(r['recuperadas'])} células recuperadas de outra coluna)"
            L.append(f"| {r['id']} | `{r['coluna']}` | {md_de(r)} | {md_para(r)} | {br_int(por_regra[r['id']])} | "
                     f"{md_esc(short(porque, 240))} |")
        if len(nao_aplic) > 60:
            L.append(f"| … | | | | | mais {len(nao_aplic) - 60} na aba `De_Para` (filtro Aplicado = NAO) |")
        L.append("")
    if pend_por:
        L.append("### Sem correção automática")
        L.append("")
        L.append("| Coluna | Motivo | Células | Exemplos (linha: valor) |")
        L.append("|---|---|---:|---|")
        for p_col in sorted(pend_por, key=lambda k: cols[k]["ordem"]):
            for motivo, occ in sorted(pend_por[p_col].items(), key=lambda kv: -len(kv[1])):
                ex = ", ".join(f"{o[0]}: {md_code(o[1]) if o[1] != '' else '*(vazio)*'}" for o in occ[:3])
                L.append(f"| `{p_col}` | {md_esc(motivo)} | {br_int(len(occ))} | {ex} |")
        L.append("")
    desc = [d for d in rev.get("pendencias_ignoradas", []) or [] if d.get("_celulas")]
    legit = [r for r in regras if r.get("legitimo") and r.get("celulas_legitimas")]
    if desc or legit:
        L.append("### Descartadas na revisão")
        L.append("")
        L.append("Suspeitas que a revisão mostrou serem legítimas: ficam como estão, sem amarelo, e não entram na "
                 "contagem de pendências.")
        L.append("")
        L.append("| Coluna | Suspeita | Células | Por quê |")
        L.append("|---|---|---:|---|")
        for r in legit:
            rot = CORRECOES.get(r["correcao"], (r["correcao"],))[0]
            L.append(f"| `{r['coluna']}` | {r['id']} · {md_esc(rot)} {md_de(r)} | {br_int(r['celulas_legitimas'])} | "
                     f"{md_esc(r.get('decisao') or '')} |")
        for d in desc:
            L.append(f"| `{d.get('coluna')}` | {md_esc(d.get('motivo_contem', ''))} | {br_int(d['_celulas'])} | "
                     f"{md_esc(d.get('motivo', ''))} |")
        L.append("")
    # revisao
    decididas = [r for r in regras + dp["regras_linha"] if r.get("origem") == "revisão"]
    if decididas or dp.get("remocoes"):
        L.append("## Decisões da revisão")
        L.append("")
        L.append("| De-para | Coluna | Decisão | Motivo |")
        L.append("|---|---|---|---|")
        vistos = set()
        for r in decididas:
            chave = (r.get("decisao"), r.get("coluna"), r["correcao"])
            alvo = r.get("coluna") or " ↔ ".join(r.get("colunas", [])) or "(linhas)"
            if r["correcao"] == "manual":
                dec = f"de-para novo: {md_code(r['de'])} → {md_para(r)}"
            elif r.get("acao") == "anular" and r.get("aplicar"):
                dec = "esvaziar"
            elif r.get("aplicar"):
                dec = "aplicar" + (f" → {md_para(r)}" if r.get("acao") == "corrigir" and r.get("de") is not None else "")
            elif r.get("legitimo"):
                dec = "manter (legítimo)"
            else:
                dec = "não aplicar (pendente)"
            if chave in vistos and r["correcao"] != "manual":
                continue
            vistos.add(chave)
            n_mesma = sum(1 for x in decididas if (x.get("decisao"), x.get("coluna"), x["correcao"]) == chave)
            ids = r["id"] + (f" (+{n_mesma - 1})" if n_mesma > 1 else "")
            L.append(f"| {ids} | `{alvo}` | {dec} | {md_esc(r.get('decisao') or '')} |")
        for d in dp.get("remocoes", []):
            dec = (f"remover as {br_int(d.get('_linhas', 0))} linhas com *{md_esc(d['pendencia_contem'])}*"
                   if d["aplicar"] else "manter as linhas")
            L.append(f"| — | `{d['coluna']}` | {dec} | {md_esc(d['motivo'])} |")
        L.append("")
    # antes x depois
    L.append("## Antes e depois")
    L.append("")
    L.append("Só colunas com correção ou pendência. *No tipo* = células preenchidas com o tipo esperado da coluna "
             "(número, data, texto…).")
    L.append("")
    L.append("| # | Coluna | Tipo | Corrigidas | Pendentes | No tipo: antes | No tipo: depois |")
    L.append("|---:|---|---|---:|---:|---:|---:|")
    for c in s["por_col"]:
        if not c["alteradas"] and not c["pendentes"]:
            continue
        L.append(f"| {c['ordem']} | `{c['nome']}` | {c['tipo']} | {br_int(c['alteradas'])} | {br_int(c['pendentes'])} | "
                 f"{br_share(c['antes_tipo_ok'], c['antes_preenchidas'])} | "
                 f"{br_share(c['depois_tipo_ok'], c['depois_preenchidas'])} |")
    L.append("")
    if rev.get("recomendacoes"):
        L.append("## Recomendações")
        L.append("")
        for a in rev["recomendacoes"]:
            L.append(f"- {a}")
        L.append("")
    L.append("## Como foi feito")
    L.append("")
    L.append("1. `sugerir`: o script lê só esta aba, infere o tipo e a lista de valores de cada coluna e sugere um "
             "de-para para cada valor que parece sujo.")
    L.append("2. Revisão: o Claude confere as sugestões, cruza colunas da mesma aba para conseguir evidência e "
             "registra cada decisão com o motivo em `_work/" + safe_name(aba) + ".revisao.json`.")
    L.append("3. `aplicar`: os de-paras aprovados são aplicados numa cópia da aba, nesta ordem: colunas trocadas, "
             "de-paras por valor, valores recuperados de outra coluna e remoção de linhas repetidas.")
    L.append("")
    L.append("Regras entre colunas que não viram de-para (ordem de datas, vazios condicionais) ficam com a skill "
             "`excel-data-health`. Para mudar uma decisão, edite a revisão e rode só o `aplicar`.")
    L.append("")
    return "\n".join(L)


LIMITE_MD = 12


# --------------------------------------------------------------------------- list / main


def cmd_list(args) -> None:
    path = Path(args.xlsx)
    wb = open_workbook(path)
    try:
        print(f"{path.name}: {len(wb.sheetnames)} abas")
        for ws in wb.worksheets:
            print(f"- {ws.title}  ({ws.max_row or '?'} linhas x {ws.max_column or '?'} colunas, incluindo cabecalho)")
    finally:
        wb.close()


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(description="De-paras para arrumar os dados de uma aba Excel.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("list", help="lista as abas")
    p.add_argument("xlsx")
    p.set_defaults(fn=cmd_list)
    p = sub.add_parser("sugerir", help="sugere os de-paras e grava o depara.json")
    p.add_argument("xlsx")
    p.add_argument("aba")
    p.add_argument("--header-row", type=int, default=1)
    p.add_argument("--out", help="pasta de saida (padrao: tratamento/<arquivo>)")
    p.add_argument("--mapeamento", help="mapping.json do excel-data-mapping (tipos e listas de valores validos)")
    p.set_defaults(fn=cmd_sugerir)
    p = sub.add_parser("cruzar", help="distribuicao de outras colunas nas linhas de um de-para (evidencia)")
    p.add_argument("depara")
    p.add_argument("--coluna", help="coluna do de-para")
    p.add_argument("--id", help="ID do de-para (DP-0001, TC-01, LD-01)")
    p.add_argument("--de", help="so o de-para com este valor original")
    p.add_argument("--correcao", help="so os de-paras deste tipo de correcao")
    p.add_argument("--pendencia", help="linhas de uma pendencia cujo motivo contem este trecho")
    p.add_argument("--com", nargs="+", default=[], help="colunas da mesma aba a cruzar")
    p.add_argument("--par", help="acha, para cada linha, outra linha com o mesmo valor nesta coluna e mostra o que difere")
    p.add_argument("--top", type=int, default=12)
    p.set_defaults(fn=cmd_cruzar)
    p = sub.add_parser("aplicar", help="aplica os de-paras aprovados e gera o .md e o .tratado.xlsx")
    p.add_argument("depara")
    p.add_argument("--revisao", help="JSON de revisao (padrao: <aba>.revisao.json ao lado do depara.json)")
    p.add_argument("--out", help="pasta dos arquivos (padrao: a pasta acima de _work)")
    p.set_defaults(fn=cmd_aplicar)
    args = ap.parse_args(argv)
    if getattr(args, "header_row", 1) < 1:
        die("--header-row deve ser >= 1")
    args.fn(args)


if __name__ == "__main__":
    main()
