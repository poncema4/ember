"""Build Ember's continued pre-training corpus: plain security text from licensed public sources.

Usage (from llm/):
    .venv/Scripts/python.exe -m ember.corpus collect nvd   --raw ../data/raw      # NVD CVE API 2.0, paged, resumable
    .venv/Scripts/python.exe -m ember.corpus collect ghsa  --raw ../data/raw      # GitHub Advisory Database (reviewed)
    .venv/Scripts/python.exe -m ember.corpus collect capec --raw ../data/raw      # MITRE CAPEC XML
    .venv/Scripts/python.exe -m ember.corpus collect attack --raw ../data/raw     # MITRE ATT&CK Enterprise (STIX JSON)
    .venv/Scripts/python.exe -m ember.corpus collect cwe   --raw ../data/raw      # MITRE CWE XML zip
    .venv/Scripts/python.exe -m ember.corpus build --raw ../data/raw --out ../data/pretrain
    .venv/Scripts/python.exe -m ember.corpus stats --out ../data/pretrain
    .venv/Scripts/python.exe -m ember.corpus leakscan --out ../data/pretrain --splits ../data/splits

`collect` downloads raw data into data/raw/<source>/ (with the license text saved next to it). It is
rate-limited and resume-safe: paged sources keep a cursor file and one file per finished page, so a
rerun continues where it stopped. `collect cwe` fetches MITRE's CWE XML zip into data/raw/cwe/ (the same
file the reference notes use); an existing file is kept.

`build` turns the raw data into shards, data/pretrain/<source>/<source>-NNNNN.txt: UTF-8, one document
per blank-line-separated block (documents never contain a blank line), whitespace normalized, HTML
formatting tags removed, near-empty documents dropped, exact duplicates dropped (whole document, and
documents whose main text repeats one already kept). The first block of every shard is the source's
license notice; MITRE sources also carry MITRE's copyright line in every document, as their terms ask.
It also writes data/pretrain/manifest.json and a NOTICE.md per source folder.

Downloads are untrusted data: JSON is read with json.loads, XML with xml.etree after refusing any
DOCTYPE/ENTITY declaration, downloads are size-capped, hosts are allow-listed, nothing is executed.
Stdlib only.
"""
from __future__ import annotations

import argparse
import hashlib
import html
import json
import os
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Callable, Iterable, Iterator

from ember.reference import _child, _children, _local, code_text, read_xml_bytes

# ---------- sources and their licenses (read from the live sites on 2026-12-20) ----------

NVD_API = "https://services.nvd.nist.gov/rest/json/cves/2.0"
GHSA_API = "https://api.github.com/advisories"
CAPEC_XML = "https://capec.mitre.org/data/xml/capec_latest.xml"
CAPEC_TERMS = "https://capec.mitre.org/about/termsofuse.html"
ATTACK_JSON = "https://raw.githubusercontent.com/mitre-attack/attack-stix-data/master/enterprise-attack/enterprise-attack.json"
ATTACK_LICENSE = "https://raw.githubusercontent.com/mitre-attack/attack-stix-data/master/LICENSE.txt"
GHSA_LICENSE = "https://raw.githubusercontent.com/github/advisory-database/main/LICENSE.md"

CWE_ZIP = "https://cwe.mitre.org/data/xml/cwec_latest.xml.zip"
CWE_TERMS = "https://cwe.mitre.org/about/termsofuse.html"

ALLOWED_HOSTS = {"services.nvd.nist.gov", "api.github.com", "capec.mitre.org", "cwe.mitre.org",
                 "raw.githubusercontent.com"}
USER_AGENT = "ember-corpus/1.0 (stdlib urllib)"

CVE_LICENSE = (
    "CVE Usage: MITRE hereby grants you a perpetual, worldwide, non-exclusive, no-charge, royalty-free, "
    "irrevocable copyright license to reproduce, prepare derivative works of, publicly display, publicly "
    "perform, sublicense, and distribute Common Vulnerabilities and Exposures (CVE). Any copy you make for "
    "such purposes is authorized provided that you reproduce MITRE's copyright designation and this license "
    "in any such copy."
)
MITRE_LICENSE = (
    "The MITRE Corporation (MITRE) hereby grants you a non-exclusive, royalty-free license to use {name} for "
    "research, development, and commercial purposes. Any copy you make for such purposes is authorized "
    "provided that you reproduce MITRE's copyright designation and this license in any such copy."
)
YEAR = date.today().year
CWE_COPYRIGHT = (f"Copyright (c) 2006-{YEAR}, The MITRE Corporation. CWE is a trademark of The MITRE Corporation. "
                 "Source: cwe.mitre.org, used under the CWE Terms of Use.")
CAPEC_COPYRIGHT = (f"Copyright (c) 2007-{YEAR}, The MITRE Corporation. CAPEC and the CAPEC logo are trademarks of "
                   "The MITRE Corporation. Source: capec.mitre.org, used under the CAPEC Terms of Use.")
ATTACK_COPYRIGHT = (f"(c) {YEAR} The MITRE Corporation. This work is reproduced and distributed with the permission "
                    "of The MITRE Corporation. Source: attack.mitre.org, ATT&CK Terms of Use.")
CVE_COPYRIGHT = (f"CVE content Copyright (c) 1999-{YEAR}, The MITRE Corporation. CVE is a trademark and the CVE "
                 "logo is a registered trademark of The MITRE Corporation.")
NVD_NOTICE = "This product uses data from the NVD API but is not endorsed or certified by the NVD."


@dataclass(frozen=True)
class Source:
    key: str
    name: str
    url: str
    license: str
    license_read_at: str
    notice: str  # first block of every shard and the body of NOTICE.md


SOURCES: dict[str, Source] = {s.key: s for s in [
    Source("cwe", "MITRE CWE (full entries)", "https://cwe.mitre.org/data/downloads.html",
           "CWE Terms of Use: free for research, development and commercial use; copies must reproduce "
           "MITRE's copyright designation and the license",
           "https://cwe.mitre.org/about/termsofuse.html (saved as data/raw/cwe/termsofuse.html)",
           f"{CWE_COPYRIGHT} {MITRE_LICENSE.format(name='CWE')}"),
    Source("capec", "MITRE CAPEC attack patterns", CAPEC_XML,
           "CAPEC Terms of Use: non-exclusive, royalty-free license for research, development and commercial "
           "purposes; copies must reproduce MITRE's copyright designation and the license",
           f"{CAPEC_TERMS} (saved as data/raw/capec/termsofuse.html)",
           f"{CAPEC_COPYRIGHT} {MITRE_LICENSE.format(name='Common Attack Pattern Enumeration and Classification (CAPEC)')}"),
    Source("attack", "MITRE ATT&CK Enterprise (techniques and mitigations)",
           "https://github.com/mitre-attack/attack-stix-data",
           "ATT&CK Terms of Use: non-exclusive, royalty-free license for research, development and commercial "
           "purposes; copies must reproduce MITRE's copyright designation and the license",
           "https://attack.mitre.org/resources/legal-and-branding/terms-of-use/ and the repo LICENSE.txt "
           "(saved as data/raw/attack/LICENSE.txt)",
           f"{ATTACK_COPYRIGHT} {MITRE_LICENSE.format(name='ATT&CK')}"),
    Source("nvd", "NVD CVE records (API 2.0)", "https://nvd.nist.gov/developers/vulnerabilities",
           "NVD: US public domain (Title 17 USC); CVE descriptions: CVE Terms of Use (MITRE copyright license, "
           "derivative works allowed, notice required)",
           "https://nvd.nist.gov/developers/start-here and /general/FAQ (NVD pages); "
           "https://www.cve.org/Legal/TermsOfUse (source: github.com/CVEProject/cve-website TermsOfUse.vue)",
           f"{NVD_NOTICE} {CVE_COPYRIGHT} {CVE_LICENSE}"),
    Source("ghsa", "GitHub Advisory Database (reviewed advisories)", "https://github.com/github/advisory-database",
           "CC-BY-4.0 (attribution: link to https://github.com/advisories or the record)",
           "github/advisory-database README + LICENSE.md (saved as data/raw/ghsa/LICENSE.md); GitHub Terms for "
           "Additional Products and Features, Advisory Database section",
           "GitHub Advisory Database, https://github.com/advisories, licensed under CC-BY-4.0 "
           "(https://creativecommons.org/licenses/by/4.0/). Each document links its advisory."),
]}
BUILD_ORDER = ["cwe", "capec", "attack", "nvd", "ghsa"]

# ---------- HTTP (allow-listed, size-capped, polite) ----------

Fetch = Callable[[str, dict], "tuple[bytes, dict]"]
RETRY_STATUS = {403, 429, 500, 502, 503, 504}
BACKOFF = [10, 30, 60, 120, 240]


def check_url(url: str) -> str:
    p = urllib.parse.urlsplit(url)
    if p.scheme != "https" or p.hostname not in ALLOWED_HOSTS:
        raise ValueError(f"refusing URL outside the allow-list: {url!r}")
    return url


def http_get(url: str, headers: dict | None = None, max_bytes: int = 100 * 1024 * 1024,
             timeout: int = 120, sleep: Callable[[float], None] = time.sleep) -> tuple[bytes, dict]:
    """GET with retries on rate-limit / server errors; returns (body, lower-cased headers)."""
    check_url(url)
    hdrs = {"User-Agent": USER_AGENT, **(headers or {})}
    for attempt in range(len(BACKOFF) + 1):
        try:
            req = urllib.request.Request(url, headers=hdrs)
            with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 (host allow-listed)
                check_url(r.geturl())  # a redirect must stay inside the allow-list
                body = r.read(max_bytes + 1)
                if len(body) > max_bytes:
                    raise ValueError(f"response from {url} is larger than {max_bytes} bytes")
                expected = r.headers.get("Content-Length") or ""
                if expected.isdigit() and int(expected) != len(body):
                    raise ConnectionError(f"truncated response: {len(body)} of {expected} bytes")
                return body, {k.lower(): v for k, v in r.headers.items()}
        except urllib.error.HTTPError as e:
            if e.code not in RETRY_STATUS or attempt == len(BACKOFF):
                raise
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            if attempt == len(BACKOFF):
                raise
        print(f"  retry {attempt + 1} for {url} in {BACKOFF[attempt]} s", flush=True)
        sleep(BACKOFF[attempt])
    raise RuntimeError("unreachable")


def _write_atomic(path: Path, data: bytes | str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".part")
    if isinstance(data, str):
        tmp.write_text(data, encoding="utf-8")
    else:
        tmp.write_bytes(data)
    os.replace(tmp, path)


def _fetch_json(fetch: Fetch, url: str, headers: dict, sleep: Callable[[float], None]) -> object:
    """Fetch and parse JSON; a body cut off mid-transfer (invalid JSON) is fetched again with backoff."""
    for attempt in range(len(BACKOFF) + 1):
        body, _ = fetch(url, headers)
        try:
            return json.loads(body)
        except json.JSONDecodeError:
            if attempt == len(BACKOFF):
                raise
            print(f"  invalid JSON from {url} ({len(body)} bytes), retry in {BACKOFF[attempt]} s", flush=True)
            sleep(BACKOFF[attempt])
    raise RuntimeError("unreachable")


def _read_cursor(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}


# ---------- collectors ----------

CVE_ID = re.compile(r"CVE-\d{4}-\d{4,}")
CWE_ID = re.compile(r"CWE-\d+")
GHSA_ID = re.compile(r"GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}")


def slim_nvd(cve: dict) -> dict | None:
    """Keep only what the corpus uses from one NVD 2.0 `cve` object."""
    cid = str(cve.get("id") or "")
    if not CVE_ID.fullmatch(cid):
        return None
    desc = next((d.get("value", "") for d in cve.get("descriptions") or [] if d.get("lang") == "en"), "")
    cwes: list[str] = []
    for w in cve.get("weaknesses") or []:
        for d in w.get("description") or []:
            v = str(d.get("value") or "")
            if CWE_ID.fullmatch(v) and v not in cwes:
                cwes.append(v)
    products: list[str] = []
    for conf in cve.get("configurations") or []:
        for node in conf.get("nodes") or []:
            for m in node.get("cpeMatch") or []:
                parts = str(m.get("criteria") or "").split(":")
                if len(parts) > 4 and m.get("vulnerable", True):
                    p = f"{parts[3]} {parts[4]}".replace("_", " ").replace("\\", "")
                    if p not in products and len(products) < 6:
                        products.append(p)
    return {"id": cid, "published": str(cve.get("published") or "")[:10], "status": str(cve.get("vulnStatus") or ""),
            "description": str(desc), "cwes": cwes, "products": products}


def collect_nvd(raw: Path, fetch: Fetch | None = None, sleep: Callable[[float], None] = time.sleep,
                page_size: int = 2000, interval: float = 6.5, max_pages: int | None = None) -> int:
    """Page through the NVD CVE API. The public limit is 5 requests per rolling 30 s; we wait `interval`
    seconds after each request. Each finished page becomes pages/nvd-<startIndex>.jsonl; cursor.json says
    where to continue."""
    fetch = fetch or (lambda u, h: http_get(u, h))
    base = Path(raw) / "nvd"
    cursor_path = base / "cursor.json"
    cur = _read_cursor(cursor_path)
    start, total, pages = int(cur.get("next_start", 0)), cur.get("total"), 0
    while (total is None or start < total) and (max_pages is None or pages < max_pages):
        url = f"{NVD_API}?resultsPerPage={page_size}&startIndex={start}"
        obj = _fetch_json(fetch, url, {}, sleep)
        total = int(obj["totalResults"])
        vulns = obj.get("vulnerabilities") or []
        recs = [r for r in (slim_nvd(v.get("cve") or {}) for v in vulns) if r]
        _write_atomic(base / "pages" / f"nvd-{start:07d}.jsonl",
                      "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in recs))
        pages += 1
        if not vulns:
            break
        start += len(vulns)
        _write_atomic(cursor_path, json.dumps({"next_start": start, "total": total,
                                               "updated": datetime.now(timezone.utc).isoformat()}))
        print(f"nvd: {start}/{total}", flush=True)
        sleep(interval)
    return pages


def _next_link(link_header: str) -> str | None:
    for part in (link_header or "").split(","):
        m = re.search(r'<([^>]+)>\s*;\s*rel="next"', part)
        if m:
            return m.group(1)
    return None


def slim_ghsa(a: dict) -> dict | None:
    gid = str(a.get("ghsa_id") or "")
    if not GHSA_ID.fullmatch(gid) or a.get("withdrawn_at"):
        return None
    cve = str(a.get("cve_id") or "")
    pkgs: list[str] = []
    for v in a.get("vulnerabilities") or []:
        p = v.get("package") or {}
        s = f"{p.get('ecosystem') or ''} {p.get('name') or ''}".strip()
        if s and s not in pkgs and len(pkgs) < 6:
            pkgs.append(s)
    cwes = [str(c.get("cwe_id")) for c in a.get("cwes") or [] if CWE_ID.fullmatch(str(c.get("cwe_id") or ""))]
    return {"id": gid, "cve": cve if CVE_ID.fullmatch(cve) else "", "severity": str(a.get("severity") or ""),
            "summary": str(a.get("summary") or ""), "description": str(a.get("description") or ""),
            "packages": pkgs, "cwes": cwes, "published": str(a.get("published_at") or "")[:10]}


def collect_ghsa(raw: Path, fetch: Fetch | None = None, sleep: Callable[[float], None] = time.sleep,
                 interval: float = 1.0, max_pages: int | None = None, token: str | None = None) -> int:
    """Reviewed advisories from the GitHub REST API (cursor paging). Set GITHUB_TOKEN for the 5,000/h limit."""
    fetch = fetch or (lambda u, h: http_get(u, h))
    token = token if token is not None else os.environ.get("GITHUB_TOKEN", "")
    headers = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    base = Path(raw) / "ghsa"
    cursor_path = base / "cursor.json"
    cur = _read_cursor(cursor_path)
    if cur.get("done"):
        return 0
    url = cur.get("next") or f"{GHSA_API}?type=reviewed&per_page=100&sort=published&direction=asc"
    page, pages = int(cur.get("page", 0)), 0
    if not (base / "LICENSE.md").exists():
        lic, _ = fetch(GHSA_LICENSE, {})
        _write_atomic(base / "LICENSE.md", lic)
    while url and (max_pages is None or pages < max_pages):
        if not url.startswith(GHSA_API + "?"):
            raise ValueError(f"unexpected next-page URL: {url!r}")
        body, hdrs = fetch(url, headers)
        items = json.loads(body)
        if not isinstance(items, list):
            raise ValueError("GitHub advisories API did not return a list")
        recs = [r for r in (slim_ghsa(a) for a in items if isinstance(a, dict)) if r]
        _write_atomic(base / "pages" / f"ghsa-{page:05d}.jsonl",
                      "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in recs))
        page += 1
        pages += 1
        url = _next_link(hdrs.get("link", ""))
        _write_atomic(cursor_path, json.dumps({"next": url, "page": page, "done": url is None,
                                               "updated": datetime.now(timezone.utc).isoformat()}))
        print(f"ghsa: page {page}, {len(recs)} advisories", flush=True)
        remaining = hdrs.get("x-ratelimit-remaining")
        if remaining is not None and int(remaining) < 5:
            wait = max(0, int(hdrs.get("x-ratelimit-reset", "0")) - int(time.time())) + 5
            sleep(min(wait, 3700))
        elif url:
            sleep(interval)
    return pages


def collect_file(raw: Path, key: str, files: list[tuple[str, str, int]],
                 fetch: Fetch | None = None) -> int:
    """Download whole files (url, name, size cap) into data/raw/<key>/; existing files are kept."""
    fetch = fetch or (lambda u, h: http_get(u, h, max_bytes=300 * 1024 * 1024))
    n = 0
    for url, name, cap in files:
        dest = Path(raw) / key / name
        if dest.exists():
            continue
        body, _ = fetch(url, {})
        if len(body) > cap:
            raise ValueError(f"{name} is larger than {cap} bytes")
        _write_atomic(dest, body)
        n += 1
    return n


# ---------- cleaning ----------

FORMAT_TAGS = (r"a|abbr|b|blockquote|br|center|code|dd|del|details|div|dl|dt|em|font|h[1-6]|hr|i|img|ins|kbd|li|"
               r"ol|p|picture|pre|s|samp|small|source|span|strike|strong|sub|summary|sup|table|tbody|td|tfoot|th|"
               r"thead|tr|tt|u|ul|video")
BLOCK_TAG = re.compile(r"</?(?:blockquote|br|dd|details|div|dl|dt|h[1-6]|hr|li|ol|p|pre|summary|table|tr|ul)\b[^>]*>", re.I)
FORMAT_TAG = re.compile(rf"</?(?:{FORMAT_TAGS})\b[^>]*>", re.I)
HTML_COMMENT = re.compile(r"<!--.*?-->", re.S)
CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f​-‏  ﻿]")
FENCE = re.compile(r"^\s*(```|~~~)")


def strip_html(text: str) -> str:
    """Remove HTML formatting tags and comments and unescape entities, but only outside code: fenced
    blocks and `inline code` keep their text (advisories quote payloads such as <img onerror=...>)."""
    text = HTML_COMMENT.sub("", text)
    out, in_fence = [], False
    for line in text.split("\n"):
        if FENCE.match(line):
            in_fence = not in_fence
            out.append(line)
            continue
        if in_fence:
            out.append(line)
            continue
        parts = line.split("`")
        for i in range(0, len(parts), 2):  # even parts are outside inline code
            p = BLOCK_TAG.sub("\n", parts[i])
            parts[i] = html.unescape(FORMAT_TAG.sub("", p))
        out.append("`".join(parts))
    return "\n".join(out)


def clean_doc(text: str, markup: bool = False) -> str:
    """Normalize one document: NFC, no control characters, no blank lines (they separate documents),
    no trailing spaces; outside code blocks, runs of spaces collapse to one."""
    text = unicodedata.normalize("NFC", text.replace("\r\n", "\n").replace("\r", "\n"))
    if markup:
        text = strip_html(text)
    text = CONTROL.sub("", text)
    lines, in_fence = [], False
    for line in text.split("\n"):
        if FENCE.match(line):
            in_fence = not in_fence
            lines.append(line.strip())
            continue
        line = line.rstrip()
        if not line.strip():
            continue
        if not in_fence:
            line = re.sub(r"[ \t ]+", " ", line).strip()
        lines.append(line)
    return "\n".join(lines)


# Advisories sometimes name their reporters by email address, also URL-encoded (lore.kernel.org
# links: name%40host) or spelled out ("name at host dot com", "name [at] host [dot] com"). Every such
# address is replaced with <email> when the corpus is built. Kept as they are: SSH remotes
# (git@github.com:org/repo) and the reserved example domains of RFC 2606 / RFC 6761 (example.com,
# example.org, example.net, *.example, *.test, *.invalid, *.localhost), which name no one.
_DOMAIN = r"([\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,})\b"
EMAIL = re.compile(r"(?<![\w.%+-])\w[\w.%+-]*@" + _DOMAIN + r"(?!:[\w~/])")
EMAIL_URLENCODED = re.compile(r"(?<![\w.+-])[\w.+-]*\w%40" + _DOMAIN, re.I)
_AT = r"(?:\s*[\[({<]\s*at\s*[\])}>]\s*|\s+at\s+)"
_DOT = r"(?:\s*[\[({<]\s*dot\s*[\])}>]\s*|\s+dot\s+)"
EMAIL_SPELLED = re.compile(r"(?<![\w.+-])[\w.+-]+" + _AT + r"((?:[\w-]+" + _DOT + r")+[A-Za-z]{2,})\b", re.I)
# "name(at)host.com", "name [at] host.com": a bracketed "at" before an ordinary dotted domain
EMAIL_BRACKET_AT = re.compile(r"(?<![\w.+-])[\w.+-]+\s*[\[({<]\s*at\s*[\])}>]\s*" + _DOMAIN, re.I)
SPELLED_TLDS = {"com", "org", "net", "io", "dev", "me", "edu", "gov", "co", "uk", "de", "fr", "jp", "cn", "ru",
                "info", "biz", "ai", "app", "us", "ca", "au", "nl", "ch", "se", "no", "in", "br", "es", "it", "pl"}
EXAMPLE_DOMAIN = re.compile(r"(?:^|\.)(?:example\.(?:com|org|net)|[\w-]+\.(?:example|test|invalid|localhost)|"
                            r"example|test|invalid|localhost)$", re.I)
# Bump when what build() writes changes; each source records the version it was built with, and
# fetch_data.corpus_present() treats a source from an older builder as missing.
# 2 (2026-12-21): email addresses replaced with <email>.
# 3 (2026-12-21): URL-encoded and spelled-out addresses too; SSH remotes and example domains kept.
CORPUS_VERSION = 3
# Sources whose text is written by reporters and maintainers (and so may name a person by address).
# MITRE's CWE, CAPEC and ATT&CK text is hand-curated; its addresses are illustrations in examples
# ("address@example.com could be translated to adres@przyklad.com") and stay as written.
SCRUBBED = {"nvd", "ghsa"}


def _keep_or_mask(m: re.Match) -> str:
    domain = re.sub(r"\s*(?:[\[({<]\s*dot\s*[\])}>]|\s+dot\s+)\s*", ".", m.group(1), flags=re.I)
    return m.group(0) if EXAMPLE_DOMAIN.search(domain) else "<email>"


def _spelled(m: re.Match) -> str:
    tld = re.split(r"\W+", m.group(1))[-1].lower()
    if not re.search(r"[\[({<]", m.group(0)) and tld not in SPELLED_TLDS:
        return m.group(0)  # "only at a dot position": words, not an address
    return _keep_or_mask(m)


def scrub_emails(text: str) -> str:
    text = EMAIL_URLENCODED.sub(_keep_or_mask, text)
    text = EMAIL.sub(_keep_or_mask, text)
    text = EMAIL_BRACKET_AT.sub(_keep_or_mask, text)
    return EMAIL_SPELLED.sub(_spelled, text)


def norm_key(text: str) -> bytes:
    """Dedup key: case-folded text with whitespace collapsed."""
    return hashlib.sha1(re.sub(r"\s+", " ", text).strip().casefold().encode("utf-8")).digest()[:12]


# ---------- renderers (raw record -> document text, main text used for dedup) ----------

def _join(label: str, items: list[str]) -> str:
    return f"{label}: " + "; ".join(items) if items else ""


def render_nvd(rec: dict, cwe_names: dict[str, str]) -> tuple[str, str] | None:
    desc = rec.get("description", "").strip()
    if not desc or rec.get("status") == "Rejected" or desc.startswith("** REJECT") or desc.startswith("Rejected reason:"):
        return None
    head = f"{rec['id']}" + (f" (published {rec['published']})" if rec.get("published") else "")
    weak = [f"{c} ({cwe_names[c]})" if c in cwe_names else c for c in rec.get("cwes", [])]
    lines = [head, _join("Affected products", rec.get("products", [])), _join("Weaknesses", weak), desc]
    return "\n".join(x for x in lines if x), desc


def render_ghsa(rec: dict, cwe_names: dict[str, str], seen: set[bytes]) -> tuple[str, str] | None:
    summary, desc = rec.get("summary", "").strip(), rec.get("description", "").strip()
    if desc and norm_key(desc) in seen:  # the same text as an NVD description already kept
        desc = ""
    if desc and norm_key(desc) == norm_key(summary):
        desc = ""
    if not summary and not desc:
        return None
    ids = rec["id"] + (f" ({rec['cve']})" if rec.get("cve") else "")
    sev = f", severity {rec['severity']}" if rec.get("severity") else ""
    weak = [f"{c} ({cwe_names[c]})" if c in cwe_names else c for c in rec.get("cwes", [])]
    lines = [f"{ids}{sev}", _join("Packages", rec.get("packages", [])), _join("Weaknesses", weak), summary, desc,
             f"Source: https://github.com/advisories/{rec['id']} (GitHub Advisory Database, CC-BY-4.0)"]
    return "\n".join(x for x in lines if x), f"{summary}\n{desc}"


def _one_line(s: str | None) -> str:
    return re.sub(r"\s+", " ", s or "").strip()


def _text(el: ET.Element | None) -> str:
    """Element text with XHTML blocks on their own lines (reference.code_text keeps that structure)."""
    return code_text(el) if el is not None else ""


def render_cwe_entry(el: ET.Element) -> tuple[str, str] | None:
    wid = (el.get("ID") or "").strip()
    if not re.fullmatch(r"\d+", wid) or (el.get("Status") or "").lower() == "deprecated":
        return None
    meta = ", ".join(x for x in (f"{el.get('Abstraction')} weakness" if el.get("Abstraction") else "",
                                 el.get("Status") or "") if x)
    out = [f"CWE-{wid}: {_one_line(el.get('Name'))}" + (f" ({meta})" if meta else "")]
    terms = [_text(_child(t, "Term")) for t in _children(_child(el, "Alternate_Terms"), "Alternate_Term")]
    if any(terms):
        out.append("Also known as: " + ", ".join(t for t in terms if t) + ".")
    desc = _text(_child(el, "Description"))
    for label, name in (("Description", "Description"), ("Extended description", "Extended_Description"),
                        ("Background", "Background_Details")):
        t = _text(_child(el, name))
        if t:
            out.append(f"{label}: {t}")
    for m in _children(_child(el, "Modes_Of_Introduction"), "Introduction"):
        note = _text(_child(m, "Note"))
        if note:
            out.append(f"Introduced during {_text(_child(m, 'Phase')) or 'development'}: {note}")
    for c in _children(_child(el, "Common_Consequences"), "Consequence"):
        scopes = ", ".join(_text(s) for s in _children(c, "Scope"))
        impacts = "; ".join(_text(i) for i in _children(c, "Impact"))
        note = _text(_child(c, "Note"))
        out.append("Consequence: " + " ".join(x for x in (f"{scopes}:" if scopes else "",
                                                          f"{impacts}." if impacts else "", note) if x))
    for d in _children(_child(el, "Detection_Methods"), "Detection_Method"):
        eff = _text(_child(d, "Effectiveness"))
        out.append(f"Detection ({_text(_child(d, 'Method'))}): {_text(_child(d, 'Description'))}"
                   + (f" Effectiveness: {eff}." if eff else ""))
    for m in _children(_child(el, "Potential_Mitigations"), "Mitigation"):
        desc_m = _text(_child(m, "Description"))
        if desc_m:
            phases = ", ".join(_text(p) for p in _children(m, "Phase"))
            strat = _text(_child(m, "Strategy"))
            label = phases + (f" ({strat})" if strat else "")
            out.append(f"Mitigation{f' [{label}]' if label else ''}: {desc_m}")
    for ex in _children(_child(el, "Demonstrative_Examples"), "Demonstrative_Example"):
        out.append("Example:")
        for part in ex:
            name = _local(part.tag)
            if name in ("Title_Text", "Intro_Text", "Body_Text"):
                t = _text(part)
                if t:
                    out.append(t)
            elif name == "Example_Code":
                code = _text(part)
                if code:
                    lang = part.get("Language") or ""
                    out.append(f"{(part.get('Nature') or 'Example').capitalize()} code{f' ({lang})' if lang else ''}:")
                    out.append(code)
    for o in _children(_child(el, "Observed_Examples"), "Observed_Example"):
        ref, d = _text(_child(o, "Reference")), _text(_child(o, "Description"))
        if ref and d:
            out.append(f"Observed example {ref}: {d}")
    out.append(CWE_COPYRIGHT)
    return "\n".join(out), desc


def render_capec(el: ET.Element) -> tuple[str, str] | None:
    pid = (el.get("ID") or "").strip()
    if not re.fullmatch(r"\d+", pid) or (el.get("Status") or "").lower() == "deprecated":
        return None
    meta = ", ".join(x for x in (f"{el.get('Abstraction')} attack pattern" if el.get("Abstraction") else "",
                                 el.get("Status") or "") if x)
    out = [f"CAPEC-{pid}: {_one_line(el.get('Name'))}" + (f" ({meta})" if meta else "")]
    desc = _text(_child(el, "Description"))
    for label, name in (("Description", "Description"), ("Extended description", "Extended_Description"),
                        ("Likelihood of attack", "Likelihood_Of_Attack"), ("Typical severity", "Typical_Severity")):
        t = _text(_child(el, name))
        if t:
            out.append(f"{label}: {t}")
    for s in _children(_child(el, "Execution_Flow"), "Attack_Step"):
        head = f"Step {_text(_child(s, 'Step'))} ({_text(_child(s, 'Phase'))})"
        out.append(f"{head}: {_text(_child(s, 'Description'))}")
        for t in _children(s, "Technique"):
            out.append(f"- Technique: {_text(t)}")
    for label, group, item in (("Prerequisite", "Prerequisites", "Prerequisite"),
                               ("Resource required", "Resources_Required", "Resource"),
                               ("Indicator", "Indicators", "Indicator"),
                               ("Mitigation", "Mitigations", "Mitigation"),
                               ("Example", "Example_Instances", "Example")):
        for x in _children(_child(el, group), item):
            t = _text(x)
            if t:
                out.append(f"{label}: {t}")
    for s in _children(_child(el, "Skills_Required"), "Skill"):
        t = _text(s)
        if t:
            out.append(f"Skill required ({s.get('Level') or 'unspecified'}): {t}")
    for c in _children(_child(el, "Consequences"), "Consequence"):
        scopes = ", ".join(_text(s) for s in _children(c, "Scope"))
        impacts = "; ".join(_text(i) for i in _children(c, "Impact"))
        if scopes or impacts:
            out.append(f"Consequence: {scopes}: {impacts}".rstrip(": "))
    rel = [f"CWE-{r.get('CWE_ID')}" for r in _children(_child(el, "Related_Weaknesses"), "Related_Weakness")
           if re.fullmatch(r"\d+", r.get("CWE_ID") or "")]
    if rel:
        out.append("Related weaknesses: " + ", ".join(rel) + ".")
    out.append(CAPEC_COPYRIGHT)
    return "\n".join(out), desc


CITATION = re.compile(r"\s*\(Citation:[^)]*\)")
MD_LINK = re.compile(r"\[([^\]]+)\]\((?:https?://[^)\s]+)\)")


def attack_text(s: str) -> str:
    return MD_LINK.sub(r"\1", CITATION.sub("", s or ""))


def _attack_id(obj: dict) -> str:
    for r in obj.get("external_references") or []:
        if r.get("source_name") == "mitre-attack" and re.fullmatch(r"[TM]\d{4}(\.\d{3})?", str(r.get("external_id") or "")):
            return str(r["external_id"])
    return ""


def render_attack(objects: list[dict]) -> Iterator[tuple[str, str]]:
    live = [o for o in objects if isinstance(o, dict) and not o.get("revoked") and not o.get("x_mitre_deprecated")]
    names = {_attack_id(o): str(o.get("name") or "") for o in live if o.get("type") == "attack-pattern"}
    for o in live:
        aid = _attack_id(o)
        desc = attack_text(str(o.get("description") or "")).strip()
        if not aid or not desc:
            continue
        if o.get("type") == "attack-pattern":
            name = str(o.get("name") or "")
            if "." in aid and names.get(aid.split(".")[0]):
                name = f"{names[aid.split('.')[0]]}: {name}"
            tactics = [p.get("phase_name", "").replace("-", " ") for p in o.get("kill_chain_phases") or []
                       if p.get("kill_chain_name") == "mitre-attack"]
            out = [f"{aid}: {name} (MITRE ATT&CK Enterprise technique)"]
            meta = []
            if tactics:
                meta.append("Tactics: " + ", ".join(tactics) + ".")
            if o.get("x_mitre_platforms"):
                meta.append("Platforms: " + ", ".join(map(str, o["x_mitre_platforms"])) + ".")
            if meta:
                out.append(" ".join(meta))
            out.append(desc)
            det = attack_text(str(o.get("x_mitre_detection") or "")).strip()
            if det:
                out.append(f"Detection: {det}")
        elif o.get("type") == "course-of-action":
            out = [f"{aid}: {o.get('name') or ''} (MITRE ATT&CK Enterprise mitigation)", desc]
        else:
            continue
        out.append(ATTACK_COPYRIGHT)
        yield "\n".join(out), desc


# ---------- reading raw data ----------

def _jsonl(paths: Iterable[Path]) -> Iterator[dict]:
    for p in paths:
        with open(p, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line:
                    obj = json.loads(line)
                    if isinstance(obj, dict):
                        yield obj


def _xml_root(path: Path, root_name: str) -> ET.Element:
    root = ET.fromstring(read_xml_bytes(path))  # refuses DOCTYPE/ENTITY, caps size
    if _local(root.tag) != root_name:
        raise ValueError(f"{path.name}: expected root {root_name}, found {_local(root.tag)}")
    return root


def _find_cwe_xml(raw: Path) -> Path | None:
    d = Path(raw) / "cwe"
    for name in ("cwec_latest.xml.zip", "cwec_latest.xml"):
        if (d / name).exists():
            return d / name
    found = sorted(d.glob("cwec_*.xml*")) if d.exists() else []
    return found[-1] if found else None


def cwe_names(raw: Path) -> dict[str, str]:
    p = _find_cwe_xml(raw)
    if not p:
        return {}
    root = _xml_root(p, "Weakness_Catalog")
    return {f"CWE-{w.get('ID')}": re.sub(r"\s+", " ", w.get("Name") or "").strip()
            for w in _children(_child(root, "Weaknesses"), "Weakness")}


def iter_source(key: str, raw: Path, names: dict[str, str], seen: set[bytes]) -> Iterator[tuple[str, str]] | None:
    """(document, main text) pairs for one source, or None when its raw data is missing."""
    raw = Path(raw)
    if key == "cwe":
        p = _find_cwe_xml(raw)
        if not p:
            return None
        root = _xml_root(p, "Weakness_Catalog")
        return (d for d in map(render_cwe_entry, _children(_child(root, "Weaknesses"), "Weakness")) if d)
    if key == "capec":
        p = raw / "capec" / "capec_latest.xml"
        if not p.exists():
            return None
        root = _xml_root(p, "Attack_Pattern_Catalog")
        return (d for d in map(render_capec, _children(_child(root, "Attack_Patterns"), "Attack_Pattern")) if d)
    if key == "attack":
        p = raw / "attack" / "enterprise-attack.json"
        if not p.exists():
            return None
        bundle = json.loads(p.read_bytes())
        return render_attack(bundle.get("objects") or [] if isinstance(bundle, dict) else [])
    if key == "nvd":
        pages = sorted((raw / "nvd" / "pages").glob("nvd-*.jsonl"))
        if not pages:
            return None
        ids: set[str] = set()

        def gen() -> Iterator[tuple[str, str]]:
            for rec in _jsonl(pages):
                if rec.get("id") in ids:  # a page boundary can shift while new CVEs are published
                    continue
                ids.add(rec.get("id"))
                d = render_nvd(rec, names)
                if d:
                    yield d
        return gen()
    if key == "ghsa":
        pages = sorted((raw / "ghsa" / "pages").glob("ghsa-*.jsonl"))
        if not pages:
            return None
        return (d for d in (render_ghsa(r, names, seen) for r in _jsonl(pages)) if d)
    raise ValueError(f"unknown source {key!r}")


# ---------- writing shards + manifest ----------

class ShardWriter:
    def __init__(self, out_dir: Path, prefix: str, header: str, max_chars: int = 20_000_000):
        self.dir, self.prefix, self.header, self.max_chars = Path(out_dir), prefix, header, max_chars
        self.dir.mkdir(parents=True, exist_ok=True)
        for old in self.dir.glob(f"{prefix}-*.txt"):  # shards from an earlier build must not linger
            old.unlink()
        self.f, self.n, self.chars, self.shards = None, 0, 0, []

    def _open(self) -> None:
        if self.f:
            self.f.close()
        name = f"{self.prefix}-{len(self.shards):05d}.txt"
        self.shards.append(name)
        self.f = open(self.dir / name, "w", encoding="utf-8", newline="\n")
        self.f.write(self.header + "\n\n")
        self.chars = 0

    def write(self, doc: str) -> None:
        if self.f is None or self.chars + len(doc) > self.max_chars:
            self._open()
        self.f.write(doc + "\n\n")
        self.chars += len(doc)

    def close(self) -> None:
        if self.f:
            self.f.close()
            self.f = None


MIN_DOC_CHARS = 100
MIN_MAIN_CHARS = 20


def build(raw: Path, out: Path, only: list[str] | None = None, max_shard_chars: int = 20_000_000) -> dict:
    raw, out = Path(raw), Path(out)
    names = cwe_names(raw)
    seen_docs: set[bytes] = set()
    seen_main: set[bytes] = set()
    manifest_path = out / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path.exists() else {}
    entries = manifest.get("sources", {})
    for key in BUILD_ORDER:
        if only and key not in only:
            continue
        src = SOURCES[key]
        it = iter_source(key, raw, names, seen_main)
        if it is None:
            print(f"{key}: no raw data, skipped", flush=True)
            continue
        w = ShardWriter(out / key, key, src.notice, max_shard_chars)
        docs = chars = empty = dup = 0
        for doc, main in it:
            text, main_clean = clean_doc(doc, markup=(key == "ghsa")), clean_doc(main, markup=(key == "ghsa"))
            if key in SCRUBBED:  # advisories name reporters; MITRE's curated examples name no one
                text, main_clean = scrub_emails(text), scrub_emails(main_clean)
            if len(text) < MIN_DOC_CHARS or len(main_clean) < MIN_MAIN_CHARS:
                empty += 1
                continue
            dk, mk = norm_key(text), norm_key(main_clean)
            if dk in seen_docs or mk in seen_main:
                dup += 1
                continue
            seen_docs.add(dk)
            seen_main.add(mk)
            w.write(text)
            docs += 1
            chars += len(text)
        w.close()
        (out / key / "NOTICE.md").write_text(
            f"# {src.name}\n\nLicense: {src.license}\n\nRead at: {src.license_read_at}\n\n{src.notice}\n",
            encoding="utf-8")
        entries[key] = {"source": src.name, "url": src.url, "license": src.license,
                        "license_read_at": src.license_read_at, "license_checked": "2026-12-20",
                        "notice": src.notice, "documents": docs, "characters": chars,
                        "rough_tokens": chars // 4, "dropped_near_empty": empty, "dropped_duplicates": dup,
                        "shards": w.shards, "built": date.today().isoformat(), "corpus_version": CORPUS_VERSION}
        print(f"{key}: {docs} docs, {chars} chars (~{chars // 4} tokens), dropped {empty} near-empty, {dup} duplicates",
              flush=True)
    totals = {"documents": sum(e["documents"] for e in entries.values()),
              "characters": sum(e["characters"] for e in entries.values())}
    totals["rough_tokens"] = totals["characters"] // 4
    manifest = {"description": "Ember continued pre-training corpus (plain security text). Each shard: one "
                               "document per blank-line-separated block; the first block is the license notice.",
                "updated": date.today().isoformat(),
                # the oldest builder any source was made with (a source without raw data keeps its old build)
                "corpus_version": min((int(e.get("corpus_version", 1)) for e in entries.values()),
                                      default=CORPUS_VERSION),
                "emails": "email addresses in document text (also URL-encoded or spelled out) are replaced with "
                          "<email>; SSH remotes and RFC 2606 example domains are kept",
                "sources": entries, "totals": totals,
                "not_included": NOT_INCLUDED}
    out.mkdir(parents=True, exist_ok=True)
    _write_atomic(manifest_path, json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    return manifest


NOT_INCLUDED = {
    "OWASP Cheat Sheet Series": "CC-BY-SA-4.0 (share-alike; repo license via GitHub API, 2026-12-20): needs the "
                                "owner's approval before use",
    "GitHub unreviewed advisories": "mostly copies of NVD text; skipped to avoid duplicates",
}


# ---------- stats + leak scan ----------

def iter_shard_docs(path: Path, skip_header: bool = True) -> Iterator[str]:
    buf: list[str] = []
    first = True
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.rstrip("\n")
            if line:
                buf.append(line)
                continue
            if buf:
                if not (first and skip_header):
                    yield "\n".join(buf)
                first = False
                buf = []
    if buf and not (first and skip_header):
        yield "\n".join(buf)


def stats(out: Path) -> dict:
    res: dict[str, dict] = {}
    for d in sorted(p for p in Path(out).iterdir() if p.is_dir()):
        docs = chars = 0
        shards = sorted(d.glob("*.txt"))
        for s in shards:
            for doc in iter_shard_docs(s):
                docs += 1
                chars += len(doc)
        if shards:
            res[d.name] = {"shards": len(shards), "documents": docs, "characters": chars, "rough_tokens": chars // 4}
    res["total"] = {k: sum(v[k] for v in res.values()) for k in ("shards", "documents", "characters")}
    res["total"]["rough_tokens"] = res["total"]["characters"] // 4
    return res


NGRAM = 13
WORD = re.compile(r"\w+")


def _ngrams(text: str, n: int = NGRAM) -> set[int]:
    w = WORD.findall(text.casefold())
    return {hash(" ".join(w[i:i + n])) for i in range(len(w) - n + 1)}


def leakscan(out: Path, splits: Path, n: int = NGRAM) -> dict:
    """Contamination check: does any held-out test example share a run of `n` words with the corpus?"""
    probe: dict[int, set[str]] = {}
    examples = 0
    for p in sorted(Path(splits).glob("test.*.jsonl")):
        for i, rec in enumerate(_jsonl([p])):
            examples += 1
            sid = f"{p.name}:{rec.get('source') or i}"
            for g in _ngrams(str(rec.get("input") or ""), n):
                probe.setdefault(g, set()).add(sid)
    hits: dict[str, list[str]] = {}
    for d in sorted(x for x in Path(out).iterdir() if x.is_dir()):
        for s in sorted(d.glob("*.txt")):
            for doc in iter_shard_docs(s):
                for g in _ngrams(doc, n) & probe.keys():
                    for sid in probe[g]:
                        hits.setdefault(sid, [])
                        if len(hits[sid]) < 3 and doc.split("\n", 1)[0] not in hits[sid]:
                            hits[sid].append(doc.split("\n", 1)[0][:80])
    return {"test_examples": examples, "ngram": n, "examples_with_overlap": len(hits), "hits": hits}


# ---------- CLI ----------

def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m ember.corpus", description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("collect", help="download raw data for one source (resume-safe)")
    c.add_argument("source", choices=["nvd", "ghsa", "capec", "attack", "cwe"])
    c.add_argument("--raw", type=Path, default=Path("../data/raw"))
    c.add_argument("--max-pages", type=int, default=None)
    b = sub.add_parser("build", help="raw data -> cleaned shards + manifest.json")
    b.add_argument("--raw", type=Path, default=Path("../data/raw"))
    b.add_argument("--out", type=Path, default=Path("../data/pretrain"))
    b.add_argument("--only", nargs="*", choices=BUILD_ORDER)
    s = sub.add_parser("stats", help="documents, characters and rough tokens (chars / 4) per source")
    s.add_argument("--out", type=Path, default=Path("../data/pretrain"))
    lk = sub.add_parser("leakscan", help="13-word overlap between the corpus and the held-out test splits")
    lk.add_argument("--out", type=Path, default=Path("../data/pretrain"))
    lk.add_argument("--splits", type=Path, default=Path("../data/splits"))
    args = ap.parse_args(argv)

    if args.cmd == "collect":
        if args.source == "nvd":
            n = collect_nvd(args.raw, max_pages=args.max_pages)
        elif args.source == "ghsa":
            n = collect_ghsa(args.raw, max_pages=args.max_pages)
        elif args.source == "capec":
            n = collect_file(args.raw, "capec", [(CAPEC_XML, "capec_latest.xml", 50 * 1024 * 1024),
                                                 (CAPEC_TERMS, "termsofuse.html", 1024 * 1024)])
        elif args.source == "cwe":
            n = collect_file(args.raw, "cwe", [(CWE_ZIP, "cwec_latest.xml.zip", 50 * 1024 * 1024),
                                               (CWE_TERMS, "termsofuse.html", 1024 * 1024)])
        else:
            n = collect_file(args.raw, "attack", [(ATTACK_JSON, "enterprise-attack.json", 200 * 1024 * 1024),
                                                  (ATTACK_LICENSE, "LICENSE.txt", 1024 * 1024)])
        print(f"{args.source}: fetched {n} page(s)/file(s)")
    elif args.cmd == "build":
        m = build(args.raw, args.out, args.only)
        t = m["totals"]
        print(f"total: {t['documents']} docs, {t['characters']} chars, ~{t['rough_tokens']} tokens")
    elif args.cmd == "stats":
        for k, v in stats(args.out).items():
            print(f"{k:8} shards {v['shards']:4}  docs {v['documents']:9}  chars {v['characters']:12}  ~tokens {v['rough_tokens']:11}")
    else:
        r = leakscan(args.out, args.splits)
        print(json.dumps(r, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
