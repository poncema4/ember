"""Find the comments in a code example and remove the ones that give its label away, without
touching the code.

The scanner knows each language's comment syntax and skips string and character literals, so
`total // safe_count` in Python, `print("a // safe b")`, `curl -k --insecure` and a URL's `#safe`
are code, not comments. Two kinds of text inside literals are treated as comments, because the
dataset authors annotate embedded code there too: a line comment inside a multi-line string
(a GraphQL schema in a JavaScript template literal, SQL in a Python triple-quoted string), and a
`# ...` comment after whitespace in config text embedded in C-like rows (application.properties,
Kubernetes YAML). After removing comments, `strip_hint_comments` checks that every token that is
not a comment is exactly the original's, and raises otherwise.

Some dataset rows hold escaped code where a literal backslash-n sequence stands for a line break;
outside string literals that sequence ends a line comment, as a real newline does. A quote that
is never closed on its line (the dataset has a few such typos) is read as code, not as a string.
"""
from __future__ import annotations

import re
from dataclasses import dataclass

HASH_LANGS = {"python", "ruby", "yaml", "shell", "bash", "sh", "perl", "r", "powershell", "toml", "dockerfile",
              "makefile", "properties", "hcl", "terraform"}
C_LANGS = {"c", "c++", "cpp", "c#", "csharp", "java", "javascript", "typescript", "go", "rust", "swift", "kotlin",
           "scala", "dart", "objective-c", "groovy", "solidity"}
SQL_LANGS = {"sql", "lua", "haskell"}
TEMPLATE_BLOCKS = (("<!--", "-->"), ("@*", "*@"), ("{#", "#}"), ("{{--", "--}}"))
_PREPROCESSOR = re.compile(r"#\s*(?:include|define|undef|if|ifdef|ifndef|elif|else|endif|pragma|import|error|warning|"
                           r"line|region|endregion|nullable)\b|#!|#\[")
_CHAR_LITERAL = re.compile(r"'(?:\\u\{[0-9A-Fa-f]+\}|\\.|[^'\\\n])'")
_INTERESTING = re.compile(r"[\"'`#/\-<@{]")
_INTERESTING_RUST = re.compile(r"[\"'`#/\-<@{r]")
# a line comment inside a multi-line string: marker after whitespace (or at line start), then whitespace
_EMBEDDED = re.compile(r"(?:(?<=[ \t])|^)(?://|#|--)(?=[ \t])[^\n]*", re.M)


@dataclass(frozen=True)
class Syntax:
    line: tuple[str, ...]            # line comment markers
    hash_anywhere: bool              # '#' starts a comment anywhere outside strings (Python, Ruby)
    hash_after_space: bool           # '# ' after whitespace is a comment (config text inside C-like rows)
    block: tuple[tuple[str, str], ...]
    single_quote_strings: bool       # ' starts a string (else only a short character literal)
    backtick_strings: bool
    triple_quotes: bool              # """ (and ''' for Python)


def syntax_for(language: str | None) -> Syntax:
    lang = (language or "").strip().lower()
    if lang in HASH_LANGS:
        return Syntax(("#",), lang in ("python", "ruby", "perl", "r"), False, TEMPLATE_BLOCKS, True,
                      lang in ("shell", "bash", "sh", "ruby", "perl"), lang == "python")
    if lang == "php":
        return Syntax(("#", "//"), False, False, (("/*", "*/"),) + TEMPLATE_BLOCKS, True, True, False)
    if lang in C_LANGS:
        js = lang in ("javascript", "typescript")
        return Syntax(("//",), False, True, (("/*", "*/"),) + TEMPLATE_BLOCKS, js, js or lang == "go",
                      lang in ("kotlin", "swift", "scala", "c#", "csharp", "java"))
    if lang in SQL_LANGS:
        return Syntax(("--",), False, False, (("/*", "*/"),) + TEMPLATE_BLOCKS, True, False, False)
    # unknown language: every common marker, as the earlier regex did
    return Syntax(("#", "//", "--"), False, False, (("/*", "*/"),) + TEMPLATE_BLOCKS, True, True, False)


@dataclass(frozen=True)
class Segment:
    kind: str    # "code" | "string" | "comment"
    start: int
    end: int
    style: str = ""  # for comments: "line" or "block"


def language_of(text: str) -> str:
    """'Language: Java (Spring Boot)' header line -> 'Java'."""
    first = text.split("\n", 1)[0]
    if first.startswith("Language:"):
        return first[len("Language:"):].split("(")[0].strip()
    return ""


def _after_break(code: str, i: int) -> bool:
    """Position i is at the start of the text, after whitespace, or after a literal backslash-n."""
    return i == 0 or code[i - 1] in " \t\n" or code[max(0, i - 2):i] == "\\n"


def _line_end(code: str, i: int) -> int:
    nl = code.find("\n", i)
    lit = code.find("\\n", i)
    ends = [x for x in (nl, lit) if x != -1]
    return min(ends) if ends else len(code)


def _string_end(code: str, i: int, quote: str, escapes: bool = True, multiline: bool = False) -> int | None:
    """End of the string literal opening at i, or None when a one-line string is never closed."""
    j = i + len(quote)
    while j < len(code):
        if escapes and code[j] == "\\":
            j += 2
            continue
        if code.startswith(quote, j):
            if not escapes and quote == '"' and code.startswith('""', j):  # C# verbatim: "" is a quote
                j += 2
                continue
            return j + len(quote)
        if code[j] == "\n" and not multiline:
            return None
        j += 1
    return len(code) if multiline else None


def scan(code: str, language: str | None = None) -> list[Segment]:
    sx = syntax_for(language)
    lang = (language or "").strip().lower()
    segs: list[Segment] = []
    i, n, code_start = 0, len(code), 0
    interesting = _INTERESTING_RUST if lang == "rust" else _INTERESTING

    def flush(upto: int) -> None:
        if upto > code_start:
            segs.append(Segment("code", code_start, upto))

    def add_string(start: int, end: int, open_len: int, multiline: bool) -> None:
        close_len = open_len if end - start >= 2 * open_len else 0
        inner_start, inner_end = start + open_len, end - close_len
        if not multiline or "\n" not in code[inner_start:inner_end]:
            segs.append(Segment("string", start, end))
            return
        pos = start
        for m in _EMBEDDED.finditer(code, inner_start, inner_end):
            if m.start() > pos:
                segs.append(Segment("string", pos, m.start()))
            segs.append(Segment("comment", m.start(), m.end(), "line"))
            pos = m.end()
        if end > pos:
            segs.append(Segment("string", pos, end))

    while i < n:
        m = interesting.search(code, i)
        if not m:
            break
        i = m.start()
        c = code[i]
        # strings and character literals
        found = None  # (end, open_len, multiline)
        if sx.triple_quotes and (code.startswith('"""', i) or (sx.hash_anywhere and code.startswith("'''", i))):
            end = _string_end(code, i, code[i:i + 3], multiline=True)
            found = (end, 3, True)
        elif c == '"' and i > 0 and code[i - 1] == "@" and lang in ("c#", "csharp"):
            found = (_string_end(code, i, '"', escapes=False, multiline=True), 1, True)
        elif c == '"' and i > 0 and code[i - 1] == "r" and lang == "rust" \
                and (i < 2 or not (code[i - 2].isalnum() or code[i - 2] == "_")):
            found = (_string_end(code, i, '"', escapes=False, multiline=True), 1, True)
        elif c == "r" and lang == "rust" and re.match(r'r#+"', code[i:i + 20]) \
                and (i == 0 or not (code[i - 1].isalnum() or code[i - 1] == "_")):
            hashes = re.match(r"r(#+)\"", code[i:i + 20]).group(1)
            close = code.find('"' + hashes, i + len(hashes) + 2)
            found = (n if close == -1 else close + 1 + len(hashes), len(hashes) + 2, True)
        elif c == '"':
            found = (_string_end(code, i, '"'), 1, False)
        elif c == "'" and sx.single_quote_strings:
            found = (_string_end(code, i, "'"), 1, False)
        elif c == "'":
            lit = _CHAR_LITERAL.match(code, i)
            found = (lit.end() if lit else None, 1, False)
        elif c == "`" and sx.backtick_strings:
            found = (_string_end(code, i, "`", multiline=True), 1, True)
        if found and found[0] is not None:
            flush(i)
            add_string(i, found[0], found[1], found[2])
            i = code_start = found[0]
            continue
        # block comments
        block = next(((o, cl) for o, cl in sx.block if code.startswith(o, i)), None)
        if block:
            close = code.find(block[1], i + len(block[0]))
            end = n if close == -1 else close + len(block[1])
            flush(i)
            segs.append(Segment("comment", i, end, "block"))
            i = code_start = end
            continue
        # line comments
        marker = next((mk for mk in sx.line if code.startswith(mk, i)), None)
        is_line = False
        if c == "#" and not _PREPROCESSOR.match(code, i):
            if marker == "#":
                is_line = sx.hash_anywhere or _after_break(code, i) or code[i - 1] in ";{}(),"
            elif sx.hash_after_space:
                is_line = _after_break(code, i) and i + 1 < n and code[i + 1] in " \t"
        elif marker == "//":
            is_line = sx.line == ("//",) or _after_break(code, i) or code[i - 1] in ";{}(),"
        elif marker == "--":
            is_line = _after_break(code, i) and (i + 2 >= n or code[i + 2] in " \t\n")  # not "--insecure"
        if is_line:
            end = _line_end(code, i)
            flush(i)
            segs.append(Segment("comment", i, end, "line"))
            i = code_start = end
            continue
        i += 1
    flush(n)
    return segs


def comments(code: str, language: str | None = None) -> list[str]:
    return [code[s.start:s.end] for s in scan(code, language) if s.kind == "comment"]


def comment_body(text: str) -> str:
    for o, cl in (("/*", "*/"), ("<!--", "-->"), ("@*", "*@"), ("{{--", "--}}"), ("{#", "#}")):
        if text.startswith(o):
            return text[len(o):-len(cl)] if text.endswith(cl) else text[len(o):]
    for mk in ("//", "--", "#"):
        if text.startswith(mk):
            return text[len(mk):]
    return text


# ----------------------------------------------------------------------------- what gives a label away

# A comment that starts with a verdict word ("// Vulnerable", "# Secure: uses params").
HINT_START = re.compile(r"^[\s*!/-]*(?:vulnerable|vulnerability|insecure|secure|unsafe|safe|fixed|fix|bad|good|vuln)\b",
                        re.I)
# Words only security advice or a vulnerability name uses. A comment holding one is removed.
ADVICE_STRONG = re.compile(
    r"\b(?:sanitiz\w*|sanitis\w*|escap(?:e|es|ed|ing)|unescaped|parameteri[sz]\w*|validat\w*|redact\w*|"
    r"secure\w*|insecure\w*|safe\w*|unsafe\w*|vulnerab\w*|vuln|vulns|fixed|patched|avoid\w*|mitigat\w*|"
    r"harden\w*|cwe-?\d+|bad|good|"
    r"timing|constant[- ]time|ssrf|csrf|xsrf|xss|sqli|xxe|rce|idor|lfi|rfi|inject\w*|leak\w*|pinn\w*|pinned|"
    r"samesite|traversal|reject\w*|strict\w*|rotat\w*|(?:server|client|device|admin|owner)[- ]only|throttl\w*|"
    r"rate[- ]?limit\w*|hard-?cod\w*|plaintext|clear-?text|csprng|allow-?list\w*|deny-?list\w*|whitelist\w*|"
    r"blacklist\w*|least[- ]privilege|tamper\w*|spoof\w*|replay|brute[- ]?force|deseriali[sz]\w*|clickjack\w*|"
    r"open[- ]redirect|overflow\w*|toctou|untrusted|trusted|attacker\w*|exploit\w*)\b", re.I)
ADVICE_RULE = re.compile(r"\b(?:never|always|must|should|do\s+not|don'?t|shouldn'?t|mustn'?t)\b", re.I)
ADVICE_TERM = re.compile(
    r"\b(?:log\w*|secret\w*|token\w*|password\w*|passwd|key|keys|credential\w*|input\w*|user[- ]?(?:input|data)|"
    r"sql|quer\w*|html|encod\w*|trust\w*|ship\w*|sign\w*|expos\w*|stor\w*|eval|exec\w*|"
    r"verif\w*|check\w*|redirect\w*|cookie\w*|header\w*|path\w*|upload\w*|bundle\w*|browser\w*|client\w*|"
    r"server\w*|https?|tls|ssl|cert\w*|hash\w*|encrypt\w*|decrypt\w*|random\w*|cors|inject\w*|"
    r"permission\w*|privilege\w*|root|admin\w*|auth\w*|session\w*|privat\w*|debug\w*|"
    r"expir\w*|restrict\w*|allow\w*|deny|origin\w*|limit\w*|timeout\w*)\b", re.I)
# a second comment inside a line comment: "# No NetworkPolicy defined  # Vulnerable: ..."
_NESTED = re.compile(r"[ \t]+(?://|#|--)(?=[ \t])")


def is_hint(comment: str) -> bool:
    body = comment_body(comment)
    return bool(HINT_START.match(body) or ADVICE_STRONG.search(body)
                or (ADVICE_RULE.search(body) and ADVICE_TERM.search(body)))


def _hint_part(text: str, style: str) -> int | None:
    """Offset in a comment from which it gives the label away, or None. A line comment whose own
    text is ordinary but holds a second, hinting comment loses only that second part."""
    if style == "line":
        for m in _NESTED.finditer(text):
            if is_hint(text[m.start():].lstrip(" \t")) and not is_hint(text[:m.start()]):
                return m.start()
    return 0 if is_hint(text) else None


# ----------------------------------------------------------------------------- removal

def code_tokens(code: str, language: str | None = None) -> list[str]:
    """Every token that is not a comment (literal backslash-n outside strings counts as a line break)."""
    parts = []
    for s in scan(code, language):
        text = code[s.start:s.end]
        if s.kind == "comment":
            parts.append(" ")
        elif s.kind == "code":
            parts.append(text.replace("\\n", " "))
        else:
            parts.append(text)
    return re.findall(r"\w+|[^\w\s]", "".join(parts))


def strip_hint_comments(code: str, language: str | None = None) -> str:
    """Remove the comments that give the label away. Raises ValueError if anything else would change."""
    removals = []
    for s in scan(code, language):
        if s.kind != "comment":
            continue
        cut = _hint_part(code[s.start:s.end], s.style)
        if cut is None:
            continue
        start, end = s.start + cut, s.end
        while start > 0 and code[start - 1] in " \t":
            start -= 1
        full_line = start == 0 or code[start - 1] == "\n" or code[max(0, start - 2):start] == "\\n"
        if s.style == "line" and full_line and code.startswith("\\n", end):
            end += 2  # a whole-line comment in an escaped row: drop its literal line break too
        removals.append((start, end, s.style))
    if not removals:
        return code
    out, pos = [], 0
    for start, end, style in removals:
        out.append(code[pos:start])
        before = code[start - 1:start] if start > 0 else ""
        after = code[end:end + 1]
        if style == "block" and re.match(r"\w", before or " ") and re.match(r"\w", after or " "):
            out.append(" ")  # a/*x*/b -> a b, never ab
        pos = end
    out.append(code[pos:])
    result = "".join(out)
    if code_tokens(result, language) != code_tokens(code, language):
        raise ValueError("removing hint comments would change the code; nothing was removed")
    return result
