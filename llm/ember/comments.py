"""Find the comments in a code example and remove the ones that would give its label away, without
touching the code.

The scanner knows each language's comment syntax and skips string, character and regex literals
(including raw and verbatim strings, heredocs and Ruby %-literals), so `total // safe_count` in
Python, `print("a // safe b")`, `curl -k --insecure`, `${#hosts[@]}` in shell and a URL's `#safe`
are code, not comments. Two kinds of annotation are read as comments because the dataset authors
put hints there: a `# ...` comment after whitespace in config text inside C-like examples
(application.properties, Kubernetes YAML), and a `// ...` line inside a JavaScript or TypeScript
template literal (a GraphQL schema annotated like code). A quote never closed on its line and a
block comment never closed are read as code.

Two removal policies use the same scanner:
  strip_hint_comments            removes comments that hint at the label (vocabulary; real code)
  strip_comments_except_headers  removes every comment except a bare file-name header such as
                                 `# settings.py` (hand-written example snippets)
Every removal is checked twice before anything changes: each removed span must start with a
comment marker of the language and end with its closer (a line comment may not run past PHP's
`?>`), and every token that is not a comment must be exactly the original's. Otherwise
ValueError.

Some dataset rows hold escaped code where a literal backslash-n sequence stands for a line break;
outside literals that sequence ends a line comment, as a real newline does.
"""
from __future__ import annotations

import re
from dataclasses import dataclass

HASH_LANGS = {"python", "ruby", "yaml", "shell", "bash", "sh", "perl", "r", "powershell", "toml", "dockerfile",
              "makefile", "properties", "hcl", "terraform"}
C_LANGS = {"c", "c++", "cpp", "c#", "csharp", "java", "javascript", "typescript", "go", "rust", "swift", "kotlin",
           "scala", "dart", "objective-c", "groovy", "solidity"}
SQL_LANGS = {"sql", "lua", "haskell"}
HEREDOC_LANGS = {"ruby", "shell", "bash", "sh", "perl", "php"}
TEMPLATE_BLOCKS = (("<!--", "-->"), ("@*", "*@"), ("{#", "#}"), ("{{--", "--}}"))
_PREPROCESSOR = re.compile(r"#\s*(?:include|define|undef|if|ifdef|ifndef|elif|else|endif|pragma|import|error|warning|"
                           r"line|region|endregion|nullable)\b|#!|#\[")
_CHAR_LITERAL = re.compile(r"'(?:\\u\{[0-9A-Fa-f]+\}|\\.|[^'\\\n])'")
_INTERESTING = re.compile(r"[\"'`#/\-<@{%$]")
_INTERESTING_RUST = re.compile(r"[\"'`#/\-<@{%$rb]")
_HEREDOC = re.compile(r"<<<?[~-]?(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\1")
_RUBY_PERCENT = re.compile(r"%[qQwWiIrsx]?([(\[{<|!/^])")
_PAIRS = {"(": ")", "[": "]", "{": "}", "<": ">"}
# a JavaScript regex literal may start after one of these (or a keyword such as `return`)
_REGEX_BEFORE = set("(,=:[!&|?{};+-*%<>~^") | {""}
_REGEX_KEYWORDS = ("return", "typeof", "case", "in", "of", "delete", "void", "throw", "new")
# a line comment inside a JS/TS template literal: `//` after whitespace or at line start
_EMBEDDED = re.compile(r"(?:(?<=[ \t])|^)//(?=[ \t])[^\n]*", re.M)


@dataclass(frozen=True)
class Syntax:
    line: tuple[str, ...]            # line comment markers
    hash_anywhere: bool              # '#' starts a comment anywhere outside literals (Python, Ruby, Perl, R)
    hash_after_space: bool           # '# ' after whitespace is a comment (config text inside C-like rows)
    block: tuple[tuple[str, str], ...]
    single_quote_strings: bool       # ' starts a string (else only a short character literal)
    backtick_strings: bool
    backtick_escapes: bool           # Go raw strings have none
    triple_quotes: bool              # """ (and ''' for Python)
    triple_escapes: bool             # Kotlin and Scala raw strings have none
    regex_literals: bool             # JavaScript / TypeScript /.../


def syntax_for(language: str | None) -> Syntax:
    lang = (language or "").strip().lower()
    if lang in HASH_LANGS:
        block = (("<#", "#>"),) + TEMPLATE_BLOCKS if lang == "powershell" else TEMPLATE_BLOCKS
        # Ruby: "// note" after whitespace is an annotation some hand-written snippets use (as code it
        # would be an empty regex); it is read as a comment only when a space follows
        line = ("#", "//") if lang == "ruby" else ("#",)
        return Syntax(line, lang in ("python", "ruby", "perl", "r"), False, block, True,
                      lang in ("shell", "bash", "sh", "ruby", "perl"), True, lang == "python", True, False)
    if lang == "php":
        return Syntax(("#", "//"), False, False, (("/*", "*/"),) + TEMPLATE_BLOCKS, True, True, True, False, True,
                      False)
    if lang in C_LANGS:
        js = lang in ("javascript", "typescript")
        return Syntax(("//",), False, True, (("/*", "*/"),) + TEMPLATE_BLOCKS, js, js or lang == "go",
                      lang != "go", lang in ("kotlin", "swift", "scala", "c#", "csharp", "java"),
                      lang not in ("kotlin", "scala"), js)
    if lang in SQL_LANGS:
        return Syntax(("--",), False, False, (("/*", "*/"),) + TEMPLATE_BLOCKS, True, False, True, False, True, False)
    # unknown language: every common marker, as the earlier regex did
    return Syntax(("#", "//", "--"), False, False, (("/*", "*/"),) + TEMPLATE_BLOCKS, True, True, True, False, True,
                  False)


def comment_openers(language: str | None) -> tuple[str, ...]:
    sx = syntax_for(language)
    hashes = ("#",) if sx.hash_after_space else ()
    return tuple(sx.line) + hashes + tuple(o for o, _ in sx.block)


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


def _line_end(code: str, i: int, php: bool = False) -> int:
    ends = [x for x in (code.find("\n", i), code.find("\\n", i)) if x != -1]
    if php and (close := code.find("?>", i)) != -1:
        ends.append(close)  # PHP leaves code mode at ?> even inside a line comment
    return min(ends) if ends else len(code)


def _string_end(code: str, i: int, quote: str, escapes: bool = True, multiline: bool = False) -> int | None:
    """End of the string literal opening at i, or None when it is never closed (on its line, for
    one-line strings)."""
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
    return None


def _prev_token(code: str, i: int) -> str:
    j = i - 1
    while j >= 0 and code[j] in " \t":
        j -= 1
    if j < 0 or code[j] == "\n":
        return ""
    if code[j].isalnum() or code[j] in "_$":
        k = j
        while k >= 0 and (code[k].isalnum() or code[k] in "_$"):
            k -= 1
        return code[k + 1:j + 1]
    return code[j]


def _regex_end(code: str, i: int) -> int | None:
    """End of a JavaScript regex literal starting at i ('/'), or None when this '/' is division."""
    prev = _prev_token(code, i)
    if not (prev in _REGEX_BEFORE or prev in _REGEX_KEYWORDS):
        return None
    if code.startswith("//", i) or code.startswith("/*", i):
        return None
    j, in_class = i + 1, False
    while j < len(code) and code[j] != "\n":
        c = code[j]
        if c == "\\":
            j += 2
            continue
        if c == "[":
            in_class = True
        elif c == "]":
            in_class = False
        elif c == "/" and not in_class:
            j += 1
            while j < len(code) and code[j].isalpha():  # flags
                j += 1
            return j
        j += 1
    return None


def _ident_before(code: str, i: int) -> bool:
    return i > 0 and (code[i - 1].isalnum() or code[i - 1] == "_")


def _literal_at(code: str, i: int, lang: str, sx: Syntax) -> tuple[int, bool] | None:
    """(end, embedded comments allowed) for a string-like literal starting at i, or None."""
    c = code[i]
    n = len(code)
    if lang in HEREDOC_LANGS and code.startswith("<<", i) and (m := _HEREDOC.match(code, i)):
        nl = code.find("\n", i)
        if nl != -1:
            close = re.compile(r"^[ \t]*" + re.escape(m.group(2)) + r"\b", re.M).search(code, nl + 1)
            if close:
                return close.end(), False
    if lang == "ruby" and c == "%" and (m := _RUBY_PERCENT.match(code, i)):
        open_ch = m.group(1)
        close_ch = _PAIRS.get(open_ch, open_ch)
        depth, j = 1, m.end()
        while j < n:
            if code[j] == "\\":
                j += 2
                continue
            if code[j] == close_ch:
                depth -= 1
                if depth == 0:
                    return j + 1, False
            elif code[j] == open_ch and open_ch != close_ch:
                depth += 1
            j += 1
        return None
    if lang == "swift" and c == "#" and (m := re.match(r'(#+)"', code[i:i + 20])):
        close = code.find('"' + m.group(1), i + len(m.group(0)))
        return (close + 1 + len(m.group(1)), False) if close != -1 else None
    if lang == "rust" and c in "rb" and not _ident_before(code, i) and (m := re.match(r'b?r(#*)"', code[i:i + 20])):
        close = code.find('"' + m.group(1), i + len(m.group(0)))
        return (close + 1 + len(m.group(1)), False) if close != -1 else None
    if sx.triple_quotes and (code.startswith('"""', i) or (sx.hash_anywhere and code.startswith("'''", i))):
        end = _string_end(code, i, code[i:i + 3], escapes=sx.triple_escapes, multiline=True)
        return (end, False) if end is not None else None
    if c == '"' and lang in ("c#", "csharp") and (code[i - 1:i] == "@" or code[max(0, i - 2):i] in ("@$", "$@")):
        end = _string_end(code, i, '"', escapes=False, multiline=True)
        return (end, False) if end is not None else None
    if c == '"':
        end = _string_end(code, i, '"')
        return (end, False) if end is not None else None
    if c == "'" and sx.single_quote_strings:
        end = _string_end(code, i, "'")
        return (end, False) if end is not None else None
    if c == "'":
        lit = _CHAR_LITERAL.match(code, i)
        return (lit.end(), False) if lit else None
    if c == "`" and sx.backtick_strings:
        end = _string_end(code, i, "`", escapes=sx.backtick_escapes, multiline=True)
        return (end, sx.regex_literals) if end is not None else None
    if c == "/" and sx.regex_literals:
        end = _regex_end(code, i)
        return (end, False) if end is not None else None
    return None


def scan(code: str, language: str | None = None) -> list[Segment]:
    sx = syntax_for(language)
    lang = (language or "").strip().lower()
    segs: list[Segment] = []
    i, n, code_start = 0, len(code), 0
    interesting = _INTERESTING_RUST if lang == "rust" else _INTERESTING

    def flush(upto: int) -> None:
        if upto > code_start:
            segs.append(Segment("code", code_start, upto))

    def add_string(start: int, end: int, embedded: bool) -> None:
        if not embedded or "\n" not in code[start:end]:
            segs.append(Segment("string", start, end))
            return
        pos = start
        for m in _EMBEDDED.finditer(code, start + 1, end - 1):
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
        lit = _literal_at(code, i, lang, sx)
        if lit:
            flush(i)
            add_string(i, lit[0], lit[1])
            i = code_start = lit[0]
            continue
        # block comments: only when closed; an unclosed opener is code
        block = next(((o, cl) for o, cl in sx.block if code.startswith(o, i)), None)
        if block:
            close = code.find(block[1], i + len(block[0]))
            if close != -1:
                end = close + len(block[1])
                flush(i)
                segs.append(Segment("comment", i, end, "block"))
                i = code_start = end
                continue
        # line comments
        marker = next((mk for mk in sx.line if code.startswith(mk, i)), None)
        is_line = False
        if c == "#" and not _PREPROCESSOR.match(code, i) and code[i - 1:i] not in ("$", "{"):
            if marker == "#":
                is_line = sx.hash_anywhere or _after_break(code, i) or code[i - 1:i] == ";"
            elif sx.hash_after_space:
                is_line = _after_break(code, i) and i + 1 < n and code[i + 1] in " \t"
        elif marker == "//" and lang == "ruby":
            is_line = _after_break(code, i) and i + 2 < n and code[i + 2] in " \t"
        elif marker == "//":
            is_line = sx.line == ("//",) or _after_break(code, i) or code[i - 1] in ";{}(),"
        elif marker == "--":
            is_line = _after_break(code, i) and (i + 2 >= n or code[i + 2] in " \t\n")  # not "--insecure"
        if is_line:
            end = _line_end(code, i, php=lang == "php")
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
    for o, cl in (("/*", "*/"), ("<!--", "-->"), ("@*", "*@"), ("{{--", "--}}"), ("{#", "#}"), ("<#", "#>")):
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
    r"blacklist\w*|least[- ]privilege|tamper\w*|spoof\w*|replay|brute[- ]?forc\w*|deseriali[sz]\w*|clickjack\w*|"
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
# a comment that only names a file: "# settings.py", "// src/app.js", "<!-- profile.html -->"
FILE_HEADER = re.compile(r"^\s*(?:[\w.-]+/)*(?:[\w-][\w.-]*\.[A-Za-z0-9]{1,12}|Dockerfile|Makefile|Procfile|Gemfile|"
                         r"Jenkinsfile|Vagrantfile|Rakefile|Containerfile)\s*:?\s*$")


def is_hint(comment: str) -> bool:
    body = comment_body(comment)
    return bool(HINT_START.match(body) or ADVICE_STRONG.search(body)
                or (ADVICE_RULE.search(body) and ADVICE_TERM.search(body)))


def is_file_header(comment: str) -> bool:
    return bool(FILE_HEADER.match(comment_body(comment)))


def _hint_part(text: str, style: str) -> int | None:
    """Offset in a comment from which it gives the label away, or None. A line comment whose own
    text is ordinary but holds a second, hinting comment loses only that second part."""
    if style == "line":
        for m in _NESTED.finditer(text):
            if is_hint(text[m.start():].lstrip(" \t")) and not is_hint(text[:m.start()]):
                return m.start()
    return 0 if is_hint(text) else None


def _header_part(text: str, style: str) -> int | None:
    """Everything but a bare file-name header goes; "# app.py  # Vulnerable" keeps "# app.py"."""
    if style == "line":
        for m in _NESTED.finditer(text):
            if is_file_header(text[:m.start()]):
                return m.start()
    return None if is_file_header(text) else 0


# ----------------------------------------------------------------------------- removal

def code_tokens(code: str, language: str | None = None) -> list[str]:
    """Every token that is not a comment (literal backslash-n outside literals counts as a line break)."""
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


def check_span(code: str, start: int, end: int, style: str, language: str | None) -> None:
    """Independent of scan(): a span about to be removed must be a well-formed comment of the language."""
    text = code[start:end].lstrip(" \t")
    opener = next((o for o in sorted(comment_openers(language), key=len, reverse=True) if text.startswith(o)), None)
    if opener is None:
        raise ValueError(f"refusing to remove {text[:40]!r}: it does not start with a comment marker")
    if style == "block":
        closer = dict(syntax_for(language).block).get(opener)
        if not closer or not text.endswith(closer) or len(text) < len(opener) + len(closer):
            raise ValueError(f"refusing to remove {text[:40]!r}: the block comment is not closed")
    else:
        if (language or "").lower() == "php" and "?>" in text:
            raise ValueError(f"refusing to remove {text[:40]!r}: a PHP line comment ends at ?>")
        if "\n" in text:
            raise ValueError(f"refusing to remove {text[:40]!r}: a line comment spans lines")


def _strip(code: str, language: str | None, cut_at) -> str:
    removals = []
    for s in scan(code, language):
        if s.kind != "comment":
            continue
        cut = cut_at(code[s.start:s.end], s.style)
        if cut is None:
            continue
        start, end = s.start + cut, s.end
        check_span(code, start, end, s.style, language)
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
        raise ValueError("removing comments would change the code; nothing was removed")
    return result


def strip_hint_comments(code: str, language: str | None = None) -> str:
    """Remove the comments that hint at the label (real code). ValueError if anything else would change."""
    return _strip(code, language, _hint_part)


def strip_comments_except_headers(code: str, language: str | None = None) -> str:
    """Remove every comment except bare file-name headers (example snippets). ValueError as above."""
    return _strip(code, language, _header_part)
