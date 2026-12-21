"""Build Ember's reference library (the notes retrieval searches) from public sources.

Usage (from llm/):
    .venv/Scripts/python.exe -m ember.reference cwe ../data/raw/cwe/cwec_latest.xml.zip ../data/reference/cwe

`cwe` reads MITRE's CWE list (the XML, or the zip it ships in) and writes one short Markdown note
per weakness, `CWE-<id>.md`, plus a README.md with the attribution, the CWE version and the date.
Deprecated entries are skipped. Notes are shaped for `memory_store.chunk_markdown`: short
paragraphs separated by blank lines, every section heading carries the CWE id (so a chunk cut from
the middle of a note still says which weakness it is about), code examples have no blank lines.

The download is untrusted data: it is parsed with xml.etree only (no code runs), documents with a
DOCTYPE are refused (no entity tricks), and the zip member size is capped.
"""
from __future__ import annotations

import argparse
import re
import sys
import zipfile
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path

MAX_NOTE_BYTES = 4000
MAX_XML_BYTES = 200 * 1024 * 1024  # the real list is about 20 MB unpacked
TERMS_URL = "https://cwe.mitre.org/about/termsofuse.html"
ATTRIBUTION = "Source: MITRE CWE, cwe.mitre.org, used under the CWE Terms of Use"
LICENSE_TEXT = (
    "CWE™ is free to use by any organization or individual for any research, development, and/or "
    "commercial purposes, per these CWE Terms of Use. Accordingly, The MITRE Corporation hereby grants "
    "you a non-exclusive, royalty-free license to use CWE for research, development, and commercial "
    "purposes. Any copy you make for such purposes is authorized on the condition that you reproduce "
    "MITRE's copyright designation and this license in any such copy. CWE is a trademark of The MITRE "
    "Corporation."
)

BLOCK_TAGS = {"p", "div", "li", "ul", "ol", "table", "tr", "br", "blockquote", "pre"}
MAX_MITIGATIONS = 3
MAX_CONSEQUENCES = 5
MAX_RELATED = 8
EXT_DESC_CHARS = 700
MITIGATION_CHARS = 420
CODE_MAX_CHARS = 420
EXAMPLE_MAX_CHARS = 540  # intro + code; with its heading this stays under chunk_markdown's 600-char chunk


# ---------- text helpers ----------

def _local(tag: object) -> str:
    """Tag name without its namespace ('{http://cwe.mitre.org/cwe-7}Weakness' -> 'Weakness')."""
    return tag.rsplit("}", 1)[-1] if isinstance(tag, str) else ""


def _child(el: ET.Element | None, name: str) -> ET.Element | None:
    if el is None:
        return None
    for c in el:
        if _local(c.tag) == name:
            return c
    return None


def _children(el: ET.Element | None, name: str) -> list[ET.Element]:
    return [] if el is None else [c for c in el if _local(c.tag) == name]


def _squash(s: str) -> str:
    return re.sub(r"\s+", " ", s).strip()


def prose(el: ET.Element | None) -> str:
    """All text inside an element (XHTML paragraphs included), whitespace normalized to one line."""
    return _squash(" ".join(el.itertext())) if el is not None else ""


def trim(text: str, limit: int) -> str:
    """Cut at a sentence end at or before `limit` characters; fall back to a word boundary."""
    if len(text) <= limit:
        return text
    cut = text[:limit]
    end = max(cut.rfind(". "), cut.rfind(". "))
    if end >= limit // 3:
        return cut[: end + 1]
    return cut.rsplit(" ", 1)[0].rstrip(",;:") + " ..."


def code_text(el: ET.Element) -> str:
    """Example code: <br/> and block elements become new lines; nested indented divs keep a 2-space indent."""
    lines: list[str] = []
    cur: list[str] = []

    def flush(depth: int) -> None:
        line = _squash("".join(cur))
        if line:
            lines.append("  " * depth + line)
        cur.clear()

    def walk(node: ET.Element, depth: int) -> None:
        name = _local(node.tag)
        indented = name == "div" and "margin-left" in (node.get("style") or "")
        inner = depth + 1 if indented else depth
        if name in BLOCK_TAGS:
            flush(depth)
        if node.text:
            cur.append(node.text)
        for c in node:
            walk(c, inner)
            if c.tail:
                cur.append(c.tail)
        if name in BLOCK_TAGS:
            flush(inner)

    walk(el, 0)
    flush(0)
    return "\n".join(lines).replace("```", "'''").strip()


# ---------- parsing ----------

@dataclass
class Weakness:
    id: str
    name: str
    abstraction: str = ""
    status: str = ""
    aliases: list[str] = field(default_factory=list)
    description: str = ""
    extended: str = ""
    consequences: list[str] = field(default_factory=list)
    mitigations: list[str] = field(default_factory=list)
    example: str = ""  # a ready Markdown block (intro + fenced code), or ""
    related: list[str] = field(default_factory=list)


@dataclass
class Catalog:
    version: str
    date: str
    weaknesses: list[Weakness]
    deprecated: int


def read_xml_bytes(path: Path) -> bytes:
    path = Path(path)
    if zipfile.is_zipfile(path):
        with zipfile.ZipFile(path) as z:
            members = [i for i in z.infolist() if i.filename.lower().endswith(".xml")]
            if len(members) != 1:
                raise ValueError(f"expected one .xml file in {path.name}, found {len(members)}")
            if members[0].file_size > MAX_XML_BYTES:
                raise ValueError(f"{members[0].filename} is larger than {MAX_XML_BYTES} bytes")
            with z.open(members[0]) as f:
                data = f.read(MAX_XML_BYTES + 1)
    else:
        data = path.read_bytes()
    if len(data) > MAX_XML_BYTES:
        raise ValueError(f"{path.name} is larger than {MAX_XML_BYTES} bytes")
    if b"<!DOCTYPE" in data[:4096].upper() or b"<!ENTITY" in data.upper():
        raise ValueError("refusing XML with a DOCTYPE or ENTITY declaration")
    return data


def _example(w_el: ET.Element) -> str:
    """The first demonstrative example that has a short 'Bad' code snippet, as Markdown."""
    for ex in _children(_child(w_el, "Demonstrative_Examples"), "Demonstrative_Example"):
        codes = _children(ex, "Example_Code")
        bad = [c for c in codes if (c.get("Nature") or "").lower() == "bad"] or codes
        for c in bad:
            code = code_text(c)
            if not code or len(code) > CODE_MAX_CHARS:
                continue
            lang = re.sub(r"[^a-z0-9#+]", "", (c.get("Language") or "").lower())
            nature = (c.get("Nature") or "example").lower()
            label = f"{nature.capitalize()} code" + (f" ({_squash(c.get('Language') or '')})"
                                                     if c.get("Language") else "") + ":"
            room = EXAMPLE_MAX_CHARS - len(code) - len(label) - len(lang) - 10
            intro = trim(prose(_child(ex, "Intro_Text")), room) if room >= 60 else ""
            head = f"{intro} {label}".strip()
            return f"{head}\n```{lang}\n{code}\n```"
    return ""


def parse_weakness(el: ET.Element) -> Weakness:
    wid = (el.get("ID") or "").strip()
    w = Weakness(id=wid, name=_squash(el.get("Name") or ""), abstraction=el.get("Abstraction") or "",
                 status=el.get("Status") or "")
    for t in _children(_child(el, "Alternate_Terms"), "Alternate_Term"):
        term = prose(_child(t, "Term"))
        if term and term not in w.aliases:
            w.aliases.append(term)
    w.description = prose(_child(el, "Description"))
    w.extended = trim(prose(_child(el, "Extended_Description")), EXT_DESC_CHARS)
    for c in _children(_child(el, "Common_Consequences"), "Consequence")[:MAX_CONSEQUENCES]:
        scopes = ", ".join(prose(s) for s in _children(c, "Scope") if prose(s))
        impacts = "; ".join(prose(i) for i in _children(c, "Impact") if prose(i))
        line = f"{scopes}: {impacts}" if scopes and impacts else scopes or impacts
        if line:
            w.consequences.append(line + ".")
    for m in _children(_child(el, "Potential_Mitigations"), "Mitigation"):
        if len(w.mitigations) >= MAX_MITIGATIONS:
            break
        desc = trim(prose(_child(m, "Description")), MITIGATION_CHARS)
        if not desc:
            continue
        phases = ", ".join(prose(p) for p in _children(m, "Phase") if prose(p))
        strategy = prose(_child(m, "Strategy"))
        label = phases + (f" ({strategy})" if strategy else "")
        w.mitigations.append(f"{label}: {desc}" if label else desc)
    w.example = _example(el)
    seen = set()
    for r in _children(_child(el, "Related_Weaknesses"), "Related_Weakness"):
        key = (r.get("Nature") or "", (r.get("CWE_ID") or "").strip())
        if key[1] and key not in seen and len(seen) < MAX_RELATED:
            seen.add(key)
            w.related.append(f"{key[0]} CWE-{key[1]}".strip())
    return w


def parse_catalog(data: bytes) -> Catalog:
    root = ET.fromstring(data)
    if _local(root.tag) != "Weakness_Catalog":
        raise ValueError(f"not a CWE catalog (root element is {_local(root.tag)!r})")
    weaknesses, deprecated = [], 0
    for el in _children(_child(root, "Weaknesses"), "Weakness"):
        if (el.get("Status") or "").lower() == "deprecated":
            deprecated += 1
            continue
        if not re.fullmatch(r"\d+", (el.get("ID") or "").strip()):
            continue  # ids become file names; only plain numbers are accepted
        weaknesses.append(parse_weakness(el))
    return Catalog(version=root.get("Version") or "unknown", date=root.get("Date") or "",
                   weaknesses=weaknesses, deprecated=deprecated)


# ---------- writing ----------

def _copyright(cat_date: str) -> str:
    year = cat_date[:4] if re.match(r"\d{4}", cat_date or "") else str(date.today().year)
    return f"Copyright © 2006-{year}, The MITRE Corporation. CWE is a trademark of The MITRE Corporation."


def render_note(w: Weakness, version: str = "", cat_date: str = "", max_bytes: int = MAX_NOTE_BYTES) -> str:
    """One Markdown note, kept under max_bytes by dropping the least useful parts first."""
    tag = f"CWE-{w.id}"
    ver = f" CWE version {version}." if version else ""
    footer = f"{ATTRIBUTION} ({TERMS_URL}).{ver} {_copyright(cat_date)}"
    w_ = Weakness(**{**w.__dict__, "consequences": list(w.consequences), "mitigations": list(w.mitigations)})

    def build() -> str:
        # A heading sits on the line right above its text (no blank line), so chunk_markdown keeps them
        # in one chunk; every mitigation names the CWE so a chunk holding only that bullet still says
        # which weakness it is about; the footer rides with the last section instead of becoming its
        # own (identical, noisy) chunk in every note.
        meta = ", ".join(x for x in (w_.abstraction, w_.status) if x)
        line = f"{tag} ({meta})." if meta else f"{tag}."
        if w_.aliases:
            line += " Also known as: " + ", ".join(w_.aliases[:4]) + "."
        parts = [f"# {tag}: {w_.name}\n{line}"]
        if w_.description:
            parts.append(f"## {tag} description\n{w_.description}")
        if w_.extended:
            parts.append(f"## {tag} extended description\n{w_.extended}")
        if w_.consequences:
            parts.append(f"## {tag} common consequences\n" + "\n".join(f"- {c}" for c in w_.consequences))
        for i, m in enumerate(w_.mitigations):
            head = f"## {tag} potential mitigations\n" if i == 0 else ""
            parts.append(f"{head}- [{tag}] {m}")
        if w_.example:
            parts.append(f"## {tag} demonstrative example\n{w_.example}")
        tail = f"## {tag} related CWEs\n" + ", ".join(w_.related) + ".\n" if w_.related else ""
        parts.append(tail + footer)
        return "\n\n".join(parts) + "\n"

    note = build()
    shrinkers = [
        lambda: setattr(w_, "example", ""),
        lambda: w_.mitigations.pop() if len(w_.mitigations) > 1 else None,
        lambda: w_.mitigations.pop() if len(w_.mitigations) > 1 else None,
        lambda: setattr(w_, "extended", trim(w_.extended, 300)),
        lambda: setattr(w_, "extended", ""),
        lambda: setattr(w_, "consequences", w_.consequences[:2]),
        lambda: setattr(w_, "related", w_.related[:3]),
        lambda: setattr(w_, "description", trim(w_.description, 1200)),
        lambda: setattr(w_, "mitigations", [trim(m, 250) for m in w_.mitigations]),
    ]
    for shrink in shrinkers:
        if len(note.encode("utf-8")) <= max_bytes:
            break
        shrink()
        note = build()
    if len(note.encode("utf-8")) > max_bytes:  # last resort; should not happen with real entries
        body = note.encode("utf-8")[: max_bytes - len(footer.encode("utf-8")) - 8].decode("utf-8", "ignore")
        note = body.rsplit("\n", 1)[0] + "\n\n" + footer + "\n"
    return note


def render_readme(cat: Catalog, written: int) -> str:
    return (
        "# MITRE CWE reference notes\n\n"
        f"{written} notes, one per CWE weakness, generated from the MITRE CWE list version {cat.version} "
        f"(catalog date {cat.date}) on {date.today().isoformat()} by `python -m ember.reference cwe`. "
        f"{cat.deprecated} deprecated entries were skipped.\n\n"
        f"{ATTRIBUTION} ({TERMS_URL}).\n\n"
        f"{_copyright(cat.date)}\n\n"
        "CWE Terms of Use (license, reproduced as the terms require):\n\n"
        f"> {LICENSE_TEXT}\n\n"
        "The notes are shortened extracts (description, consequences, top mitigations, a short example, "
        "related CWEs). For the full entry see https://cwe.mitre.org/data/definitions/<id>.html.\n"
    )


def convert_cwe(src: Path, out_dir: Path) -> tuple[Catalog, int]:
    cat = parse_catalog(read_xml_bytes(Path(src)))
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob("CWE-*.md"):  # entries deprecated since the last run must not linger
        old.unlink()
    for w in cat.weaknesses:
        (out / f"CWE-{w.id}.md").write_text(render_note(w, cat.version, cat.date), encoding="utf-8")
    (out / "README.md").write_text(render_readme(cat, len(cat.weaknesses)), encoding="utf-8")
    return cat, len(cat.weaknesses)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m ember.reference", description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="source", required=True)
    c = sub.add_parser("cwe", help="MITRE CWE list (XML or zip) -> one Markdown note per weakness")
    c.add_argument("src", type=Path)
    c.add_argument("out_dir", type=Path)
    args = ap.parse_args(argv)
    cat, n = convert_cwe(args.src, args.out_dir)
    print(f"CWE {cat.version} ({cat.date}): wrote {n} notes to {args.out_dir}; skipped {cat.deprecated} deprecated")
    return 0


if __name__ == "__main__":
    sys.exit(main())
