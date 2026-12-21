import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from ember import corpus  # noqa: E402
from ember.corpus import (  # noqa: E402
    ATTACK_COPYRIGHT, CAPEC_COPYRIGHT, CWE_COPYRIGHT, ShardWriter, build, check_url, clean_doc,
    collect_ghsa, collect_nvd, iter_shard_docs, leakscan, main, render_attack, slim_ghsa, slim_nvd, stats,
    strip_html,
)

CWE_XML = """<?xml version="1.0" encoding="UTF-8"?>
<Weakness_Catalog xmlns="http://cwe.mitre.org/cwe-7" xmlns:xhtml="http://www.w3.org/1999/xhtml" Version="9.9" Date="2030-01-02">
  <Weaknesses>
    <Weakness ID="89" Name="Improper Neutralization of Special Elements used in an SQL Command" Abstraction="Base" Status="Stable">
      <Description>The product builds an SQL command from external input without neutralizing it.</Description>
      <Extended_Description><xhtml:p>Attackers can change the query.</xhtml:p><xhtml:p>Second paragraph.</xhtml:p></Extended_Description>
      <Potential_Mitigations><Mitigation><Phase>Implementation</Phase><Strategy>Parameterization</Strategy>
        <Description>Use prepared statements.</Description></Mitigation></Potential_Mitigations>
      <Demonstrative_Examples><Demonstrative_Example>
        <Intro_Text>This code builds a query.</Intro_Text>
        <Example_Code Nature="Bad" Language="Python"><xhtml:div>q = "SELECT * FROM t WHERE id=" + uid</xhtml:div><xhtml:div>cur.execute(q)</xhtml:div></Example_Code>
      </Demonstrative_Example></Demonstrative_Examples>
      <Observed_Examples><Observed_Example><Reference>CVE-2004-0366</Reference><Description>SQL injection in a library.</Description></Observed_Example></Observed_Examples>
    </Weakness>
    <Weakness ID="7" Name="Old" Abstraction="Base" Status="Deprecated"><Description>Gone.</Description></Weakness>
  </Weaknesses>
</Weakness_Catalog>"""

CAPEC_XML = """<?xml version="1.0" encoding="UTF-8"?>
<Attack_Pattern_Catalog xmlns="http://capec.mitre.org/capec-3" xmlns:xhtml="http://www.w3.org/1999/xhtml" Version="3.9">
  <Attack_Patterns>
    <Attack_Pattern ID="66" Name="SQL Injection" Abstraction="Standard" Status="Draft">
      <Description>This attack exploits target software that constructs SQL statements from user input.</Description>
      <Likelihood_Of_Attack>High</Likelihood_Of_Attack>
      <Execution_Flow><Attack_Step><Step>1</Step><Phase>Explore</Phase><Description>Survey the application.</Description>
        <Technique>Spider the web site.</Technique></Attack_Step></Execution_Flow>
      <Skills_Required><Skill Level="Low">Basic SQL knowledge.</Skill></Skills_Required>
      <Mitigations><Mitigation>Use parameterized queries.</Mitigation></Mitigations>
      <Related_Weaknesses><Related_Weakness CWE_ID="89"/></Related_Weaknesses>
    </Attack_Pattern>
    <Attack_Pattern ID="1" Name="Gone" Abstraction="Meta" Status="Deprecated"><Description>Old.</Description></Attack_Pattern>
  </Attack_Patterns>
</Attack_Pattern_Catalog>"""

ATTACK_BUNDLE = {"type": "bundle", "objects": [
    {"type": "attack-pattern", "name": "Command and Scripting Interpreter",
     "external_references": [{"source_name": "mitre-attack", "external_id": "T1059"}],
     "description": "Adversaries may abuse interpreters (Citation: Some Report) to execute "
                    "[commands](https://attack.mitre.org/techniques/T1059) on a host.",
     "kill_chain_phases": [{"kill_chain_name": "mitre-attack", "phase_name": "execution"}],
     "x_mitre_platforms": ["Windows", "Linux"], "x_mitre_detection": "Monitor <code>cmd.exe</code> launches."},
    {"type": "attack-pattern", "name": "PowerShell",
     "external_references": [{"source_name": "mitre-attack", "external_id": "T1059.001"}],
     "description": "Adversaries may abuse PowerShell commands and scripts for execution on Windows hosts."},
    {"type": "attack-pattern", "name": "Revoked one", "revoked": True,
     "external_references": [{"source_name": "mitre-attack", "external_id": "T9999"}], "description": "x" * 200},
    {"type": "course-of-action", "name": "Execution Prevention",
     "external_references": [{"source_name": "mitre-attack", "external_id": "M1038"}],
     "description": "Block execution of code on a system through application control and script blocking."},
    {"type": "intrusion-set", "name": "APT0", "description": "Not a technique, not included."},
]}


def nvd_cve(cid, desc, status="Analyzed", cwe="CWE-89"):
    return {"cve": {"id": cid, "published": "2021-12-10T10:15:09.143", "vulnStatus": status,
                    "descriptions": [{"lang": "en", "value": desc}, {"lang": "es", "value": "otro idioma"}],
                    "weaknesses": [{"description": [{"lang": "en", "value": cwe}, {"lang": "en", "value": "NVD-CWE-Other"}]}],
                    "configurations": [{"nodes": [{"cpeMatch": [
                        {"vulnerable": True, "criteria": "cpe:2.3:a:apache:log4j:2.0:*:*:*:*:*:*:*"},
                        {"vulnerable": False, "criteria": "cpe:2.3:o:microsoft:windows:-:*:*:*:*:*:*:*"}]}]}]}}


LONG = "An SQL injection vulnerability in the login form of Example App lets remote attackers run arbitrary queries."


def nvd_pages():
    return [
        {"totalResults": 3, "vulnerabilities": [nvd_cve("CVE-2021-0001", LONG), nvd_cve("CVE-2021-0002", "** REJECT ** gone", "Rejected")]},
        {"totalResults": 3, "vulnerabilities": [nvd_cve("CVE-2021-0003", LONG + " Second variant with more text.")]},
    ]


class FakeFetch:
    def __init__(self, responses):
        self.responses, self.urls = list(responses), []

    def __call__(self, url, headers):
        check_url(url)
        self.urls.append((url, dict(headers)))
        body, hdrs = self.responses.pop(0)
        return (body if isinstance(body, bytes) else json.dumps(body).encode()), hdrs


def ghsa_adv(gid, summary, desc, cve="", withdrawn=None):
    return {"ghsa_id": gid, "cve_id": cve or None, "summary": summary, "description": desc, "severity": "high",
            "withdrawn_at": withdrawn, "published_at": "2024-01-02T00:00:00Z",
            "vulnerabilities": [{"package": {"ecosystem": "npm", "name": "lodash"}}],
            "cwes": [{"cwe_id": "CWE-79", "name": "XSS"}]}


@pytest.fixture
def raw(tmp_path):
    r = tmp_path / "raw"
    (r / "cwe").mkdir(parents=True)
    (r / "cwe" / "cwec_latest.xml").write_text(CWE_XML, encoding="utf-8")
    (r / "capec").mkdir()
    (r / "capec" / "capec_latest.xml").write_text(CAPEC_XML, encoding="utf-8")
    (r / "attack").mkdir()
    (r / "attack" / "enterprise-attack.json").write_text(json.dumps(ATTACK_BUNDLE), encoding="utf-8")
    return r


# ---------- cleaning ----------

def test_clean_doc_removes_blank_lines_and_collapses_spaces():
    out = clean_doc("Title   here  \r\n\r\n\n  body\ttext\x00 with​ junk  \n")
    assert out == "Title here\nbody text with junk"
    assert "\n\n" not in out


def test_clean_doc_keeps_code_indentation_inside_fences():
    out = clean_doc("Intro\n```python\ndef f():\n    return  1\n```\nAfter")
    assert "    return  1" in out


def test_strip_html_keeps_payloads_inside_code():
    md = "Hello <b>world</b> &amp; <!-- hidden -->more\n`<img src=x onerror=alert(1)>`\n```\n<script>x()</script>\n```"
    out = strip_html(md)
    assert "Hello world & more" in out
    assert "hidden" not in out
    assert "`<img src=x onerror=alert(1)>`" in out
    assert "<script>x()</script>" in out


def test_block_tags_become_new_lines():
    assert clean_doc("one<br>two<p>three</p>", markup=True) == "one\ntwo\nthree"


# ---------- collectors ----------

def test_slim_nvd_keeps_english_cwes_and_vulnerable_products():
    r = slim_nvd(nvd_cve("CVE-2021-44228", LONG)["cve"])
    assert r["description"] == LONG and r["cwes"] == ["CWE-89"]
    assert r["products"] == ["apache log4j"] and r["published"] == "2021-12-10"
    assert slim_nvd({"id": "../../evil"}) is None


def test_collect_nvd_pages_and_resumes(tmp_path):
    fetch = FakeFetch([(p, {}) for p in nvd_pages()])
    sleeps = []
    n = collect_nvd(tmp_path, fetch=fetch, sleep=sleeps.append, page_size=2, interval=6.5, max_pages=1)
    assert n == 1 and sleeps == [6.5]
    cur = json.loads((tmp_path / "nvd" / "cursor.json").read_text())
    assert cur["next_start"] == 2 and cur["total"] == 3
    # a rerun continues from the cursor, not from the start
    n = collect_nvd(tmp_path, fetch=fetch, sleep=sleeps.append, page_size=2)
    assert n == 1 and "startIndex=2" in fetch.urls[-1][0]
    assert sorted(p.name for p in (tmp_path / "nvd" / "pages").iterdir()) == ["nvd-0000000.jsonl", "nvd-0000002.jsonl"]


def test_collect_nvd_refetches_a_truncated_page(tmp_path):
    good = nvd_pages()[0]
    fetch = FakeFetch([(json.dumps(good).encode()[:50], {}), (good, {})])
    sleeps = []
    assert collect_nvd(tmp_path, fetch=fetch, sleep=sleeps.append, page_size=2, interval=6.5, max_pages=1) == 1
    assert sleeps == [corpus.BACKOFF[0], 6.5] and len(fetch.urls) == 2
    assert json.loads((tmp_path / "nvd" / "cursor.json").read_text())["next_start"] == 2


def test_collect_ghsa_follows_link_header_and_skips_withdrawn(tmp_path):
    nxt = corpus.GHSA_API + "?type=reviewed&per_page=100&after=abc"
    fetch = FakeFetch([
        (b"license text", {}),
        ([ghsa_adv("GHSA-2222-3333-4444", "XSS in lodash template", "Details " * 20),
          ghsa_adv("GHSA-5555-6666-7777", "Withdrawn", "x", withdrawn="2024-01-01")],
         {"link": f'<{nxt}>; rel="next"', "x-ratelimit-remaining": "4000"}),
        ([ghsa_adv("GHSA-8888-9999-cccc", "Prototype pollution", "More " * 20)], {}),
    ])
    sleeps = []
    assert collect_ghsa(tmp_path, fetch=fetch, sleep=sleeps.append, token="t0k") == 2
    assert fetch.urls[1][1]["Authorization"] == "Bearer t0k" and fetch.urls[2][0] == nxt
    lines = (tmp_path / "ghsa" / "pages" / "ghsa-00000.jsonl").read_text().splitlines()
    assert len(lines) == 1 and json.loads(lines[0])["packages"] == ["npm lodash"]
    assert json.loads((tmp_path / "ghsa" / "cursor.json").read_text())["done"] is True
    assert collect_ghsa(tmp_path, fetch=fetch, sleep=sleeps.append) == 0  # finished: nothing refetched


def test_collect_ghsa_refuses_foreign_next_link(tmp_path):
    fetch = FakeFetch([(b"lic", {}), ([], {"link": '<https://evil.example/advisories?x=1>; rel="next"'})])
    with pytest.raises(ValueError):
        collect_ghsa(tmp_path, fetch=fetch, sleep=lambda s: None, token="")


def test_check_url_allow_list():
    check_url("https://services.nvd.nist.gov/rest/json/cves/2.0")
    for bad in ("http://services.nvd.nist.gov/x", "https://example.com/x", "file:///etc/passwd"):
        with pytest.raises(ValueError):
            check_url(bad)


def test_slim_ghsa_rejects_bad_ids():
    assert slim_ghsa({"ghsa_id": "GHSA-../../x"}) is None


# ---------- renderers ----------

def test_attack_renders_techniques_and_mitigations_only():
    docs = [d for d, _ in render_attack(ATTACK_BUNDLE["objects"])]
    assert len(docs) == 3
    t = docs[0]
    assert t.startswith("T1059: Command and Scripting Interpreter")
    assert "Citation" not in t and "https://" not in t and "commands on a host" in t
    assert "Tactics: execution." in t and ATTACK_COPYRIGHT in t
    assert docs[1].startswith("T1059.001: Command and Scripting Interpreter: PowerShell")
    assert docs[2].startswith("M1038: Execution Prevention")


def test_xml_with_doctype_is_refused(tmp_path, raw):
    (raw / "capec" / "capec_latest.xml").write_text(
        '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e "boom">]><Attack_Pattern_Catalog/>', encoding="utf-8")
    with pytest.raises(ValueError):
        build(raw, tmp_path / "out", only=["capec"])


# ---------- build, stats, leakscan ----------

def full_raw(tmp_path, raw):
    collect_nvd(raw, fetch=FakeFetch([(p, {}) for p in nvd_pages()]), sleep=lambda s: None, page_size=2)
    pages = raw / "ghsa" / "pages"
    pages.mkdir(parents=True)
    recs = [slim_ghsa(ghsa_adv("GHSA-2222-3333-4444", "SQL injection in Example App login", LONG, cve="CVE-2021-0001")),
            slim_ghsa(ghsa_adv("GHSA-8888-9999-cccc", "Cross-site scripting in lodash template",
                               "### Impact\n\nThe <b>template</b> helper does not escape `<img onerror=x>` input.\n\n"
                               "### Patches\nUpgrade to 4.17.21."))]
    (pages / "ghsa-00000.jsonl").write_text("".join(json.dumps(r) + "\n" for r in recs), encoding="utf-8")
    return raw


def test_build_writes_shards_manifest_and_dedups(tmp_path, raw):
    out = tmp_path / "pretrain"
    m = build(full_raw(tmp_path, raw), out)
    s = m["sources"]
    assert s["cwe"]["documents"] == 1 and s["capec"]["documents"] == 1 and s["attack"]["documents"] == 3
    assert s["nvd"]["documents"] == 2  # the rejected CVE is dropped
    assert s["ghsa"]["documents"] == 2
    assert m["totals"]["documents"] == 9 and m["totals"]["rough_tokens"] == m["totals"]["characters"] // 4
    assert all(e["license"] and e["license_read_at"] for e in s.values())
    assert json.loads((out / "manifest.json").read_text(encoding="utf-8")) == m
    for key in s:
        shard = out / key / f"{key}-00000.txt"
        text = shard.read_text(encoding="utf-8")
        assert text.startswith(corpus.SOURCES[key].notice + "\n\n")
        assert (out / key / "NOTICE.md").exists()
    cwe = next(iter_shard_docs(out / "cwe" / "cwe-00000.txt"))
    assert CWE_COPYRIGHT in cwe and "CVE-2004-0366" in cwe and "Second paragraph." in cwe
    assert 'q = "SELECT * FROM t WHERE id=" + uid\ncur.execute(q)' in cwe
    capec = next(iter_shard_docs(out / "capec" / "capec-00000.txt"))
    assert CAPEC_COPYRIGHT in capec and "Step 1 (Explore)" in capec and "CWE-89" in capec
    nvd = list(iter_shard_docs(out / "nvd" / "nvd-00000.txt"))
    assert nvd[0].startswith("CVE-2021-0001 (published 2021-12-10)")
    assert "CWE-89 (Improper Neutralization" in nvd[0] and "apache log4j" in nvd[0]
    ghsa = list(iter_shard_docs(out / "ghsa" / "ghsa-00000.txt"))
    # the first advisory's details are the NVD text already kept: only its summary stays
    assert LONG not in ghsa[0] and "SQL injection in Example App login" in ghsa[0]
    assert "https://github.com/advisories/GHSA-2222-3333-4444" in ghsa[0]
    assert "The template helper" in ghsa[1] and "`<img onerror=x>`" in ghsa[1]
    assert all("\n\n" not in d for d in ghsa + nvd)


def test_rebuild_is_idempotent_and_removes_stale_shards(tmp_path, raw):
    out = tmp_path / "pretrain"
    (out / "nvd").mkdir(parents=True)
    (out / "nvd" / "nvd-00042.txt").write_text("stale", encoding="utf-8")
    a = build(full_raw(tmp_path, raw), out)
    b = build(raw, out)
    assert a["totals"] == b["totals"]
    assert not (out / "nvd" / "nvd-00042.txt").exists()


def test_near_empty_and_exact_duplicates_dropped(tmp_path):
    raw = tmp_path / "raw"
    pages = raw / "nvd" / "pages"
    pages.mkdir(parents=True)
    recs = [slim_nvd(nvd_cve("CVE-2020-0001", LONG)["cve"]), slim_nvd(nvd_cve("CVE-2020-0002", LONG)["cve"]),
            slim_nvd(nvd_cve("CVE-2020-0003", "Short.")["cve"])]
    (pages / "nvd-0000000.jsonl").write_text("".join(json.dumps(r) + "\n" for r in recs), encoding="utf-8")
    e = build(raw, tmp_path / "out")["sources"]["nvd"]
    assert (e["documents"], e["dropped_duplicates"], e["dropped_near_empty"]) == (1, 1, 1)


def test_shard_writer_rotates(tmp_path):
    w = ShardWriter(tmp_path, "x", "NOTICE", max_chars=150)
    for i in range(5):
        w.write(f"doc {i} " + "y" * 60)
    w.close()
    assert len(w.shards) == 3
    docs = [d for s in w.shards for d in iter_shard_docs(tmp_path / s)]
    assert len(docs) == 5 and all(d.startswith("doc ") for d in docs)  # the NOTICE block is skipped
    assert all((tmp_path / s).read_text(encoding="utf-8").startswith("NOTICE\n\n") for s in w.shards)


def test_stats_counts_docs_without_the_notice(tmp_path, raw):
    out = tmp_path / "pretrain"
    m = build(full_raw(tmp_path, raw), out)
    st = stats(out)
    for key, e in m["sources"].items():
        assert st[key]["documents"] == e["documents"]
        assert st[key]["characters"] == e["characters"]
    assert st["total"]["rough_tokens"] == st["total"]["characters"] // 4


def test_leakscan_finds_shared_13_word_runs(tmp_path, raw):
    out = tmp_path / "pretrain"
    build(full_raw(tmp_path, raw), out)
    splits = tmp_path / "splits"
    splits.mkdir()
    rows = [{"input": "prefix words " + LONG, "source": "leaky"},
            {"input": "def ok(): return 1  # nothing in common with the corpus at all, short", "source": "clean"}]
    (splits / "test.x.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
    (splits / "train.x.jsonl").write_text(json.dumps({"input": LONG, "source": "train-only"}) + "\n", encoding="utf-8")
    r = leakscan(out, splits)
    assert r["test_examples"] == 2 and r["examples_with_overlap"] == 1
    assert list(r["hits"]) == ["test.x.jsonl:leaky"]


def test_cli_build_and_stats(tmp_path, raw, capsys):
    out = tmp_path / "pretrain"
    assert main(["build", "--raw", str(raw), "--out", str(out), "--only", "cwe", "capec"]) == 0
    assert main(["stats", "--out", str(out)]) == 0
    printed = capsys.readouterr().out
    assert "cwe" in printed and "capec" in printed and "total" in printed


def test_email_addresses_are_replaced():
    text = ("Reported by jane.doe+sec@gmail.com and Bob <bob_smith@corp.co.uk>; ping v\u00efct\u00efm@mail.ru, "
            "https://lore.kernel.org/all/2026.1-1-jiayuan.chen%40linux.dev/, vladislav at vm-0 dot com, "
            "bob [at] corp [dot] io, x(at)y.com.")
    out = corpus.scrub_emails(text)
    assert out == ("Reported by <email> and Bob <<email>>; ping <email>, https://lore.kernel.org/all/<email>/, "
                   "<email>, <email>, <email>.")
    for keep in ("npm install lodash@4.17.21", "@scope/pkg", "user@host", "a @ b.com", "https://x.org/@user",
                 "then use@app.after_request a", "git clone git@github.com:org/repo.git",
                 "mail cwe@example.com, a@b.example.org, x@host.test, me%40example.com", "mermaid%4011.16.1",
                 "only at a dot position", "point at github.com"):
        assert corpus.scrub_emails(keep) == keep


def test_build_scrubs_emails_and_records_the_corpus_version(tmp_path, raw):
    pages = raw / "nvd" / "pages"
    pages.mkdir(parents=True)
    rec = {"id": "CVE-2030-0001", "published": "2030-01-01", "status": "Analyzed",
           "description": "Overflow in the parser found by "
           "reporter@corp.io allows attackers to crash the service with a long header value.",
           "cwes": ["CWE-120"], "products": []}
    (pages / "nvd-99999.jsonl").write_text(json.dumps(rec) + "\n", encoding="utf-8")
    m = build(raw, tmp_path / "out")
    assert m["corpus_version"] == corpus.CORPUS_VERSION
    text = "".join(p.read_text(encoding="utf-8") for p in (tmp_path / "out").rglob("*.txt"))
    assert "reporter@corp.io" not in text and "<email>" in text
    assert all(e["corpus_version"] == corpus.CORPUS_VERSION for e in m["sources"].values())
    from ember.fetch_data import corpus_present
    assert corpus_present(tmp_path / "out")
    m["sources"]["nvd"]["corpus_version"] = corpus.CORPUS_VERSION - 1  # one source kept from an older build
    (tmp_path / "out" / "manifest.json").write_text(json.dumps(m), encoding="utf-8")
    assert not corpus_present(tmp_path / "out")  # an older corpus is built again
