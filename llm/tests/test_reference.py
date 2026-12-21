import sys
import zipfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from ember.memory_store import chunk_markdown  # noqa: E402
from ember.reference import (  # noqa: E402
    ATTRIBUTION, MAX_NOTE_BYTES, convert_cwe, main, parse_catalog, read_xml_bytes, render_note,
)

LONG = " ".join(f"Sentence number {i} explains one more detail of this weakness." for i in range(200))

FIXTURE = f"""<?xml version="1.0" encoding="UTF-8"?>
<Weakness_Catalog xmlns="http://cwe.mitre.org/cwe-7" xmlns:xhtml="http://www.w3.org/1999/xhtml"
    Name="CWE" Version="9.9" Date="2030-01-02">
  <Weaknesses>
    <Weakness ID="89" Name="Improper Neutralization of Special Elements used in an SQL Command" Abstraction="Base" Status="Stable">
      <Description>The product builds an SQL command from external input.</Description>
      <Extended_Description><xhtml:p>Attackers can change the query.</xhtml:p><xhtml:p>Second paragraph.</xhtml:p></Extended_Description>
      <Related_Weaknesses>
        <Related_Weakness Nature="ChildOf" CWE_ID="943" View_ID="1000"/>
        <Related_Weakness Nature="ChildOf" CWE_ID="943" View_ID="1003"/>
        <Related_Weakness Nature="ChildOf" CWE_ID="74" View_ID="1003"/>
      </Related_Weaknesses>
      <Alternate_Terms><Alternate_Term><Term>SQL Injection</Term></Alternate_Term></Alternate_Terms>
      <Common_Consequences>
        <Consequence><Scope>Confidentiality</Scope><Impact>Read Application Data</Impact></Consequence>
      </Common_Consequences>
      <Potential_Mitigations>
        <Mitigation><Phase>Architecture and Design</Phase><Strategy>Parameterization</Strategy>
          <Description><xhtml:p>Use prepared statements.</xhtml:p></Description></Mitigation>
        <Mitigation><Phase>Implementation</Phase><Description>Validate input.</Description></Mitigation>
        <Mitigation><Phase>Operation</Phase><Description>Run with least privilege.</Description></Mitigation>
        <Mitigation><Phase>Testing</Phase><Description>FOURTH MITIGATION IS DROPPED.</Description></Mitigation>
      </Potential_Mitigations>
      <Demonstrative_Examples>
        <Demonstrative_Example>
          <Intro_Text>This code builds a query from a request parameter.</Intro_Text>
          <Example_Code Nature="Bad" Language="Python">
            <xhtml:div>def find(cur, name):<xhtml:br/>
              <xhtml:div style="margin-left:1em;">cur.execute("SELECT * FROM t WHERE n = '" + name + "'")</xhtml:div>
            </xhtml:div>
          </Example_Code>
          <Example_Code Nature="Good" Language="Python"><xhtml:div>GOOD CODE NOT SHOWN</xhtml:div></Example_Code>
        </Demonstrative_Example>
      </Demonstrative_Examples>
    </Weakness>
    <Weakness ID="10" Name="DEPRECATED: Old Entry" Abstraction="Base" Status="Deprecated">
      <Description>This entry has been deprecated.</Description>
    </Weakness>
    <Weakness ID="555" Name="  Odd
        Whitespace	Name  " Status="Draft">
      <Description>
          Lots   of
          odd     whitespace	here.
      </Description>
    </Weakness>
    <Weakness ID="777" Name="Very Long Entry" Abstraction="Class" Status="Incomplete">
      <Description>{LONG}</Description>
      <Extended_Description>{LONG}</Extended_Description>
      <Common_Consequences>
        {"".join(f"<Consequence><Scope>Scope {i}</Scope><Impact>{LONG[:300]}</Impact></Consequence>" for i in range(8))}
      </Common_Consequences>
      <Potential_Mitigations>
        {"".join(f"<Mitigation><Phase>Phase {i}</Phase><Description>{LONG}</Description></Mitigation>" for i in range(6))}
      </Potential_Mitigations>
    </Weakness>
  </Weaknesses>
</Weakness_Catalog>
"""


@pytest.fixture
def xml_file(tmp_path):
    p = tmp_path / "cwec.xml"
    p.write_text(FIXTURE, encoding="utf-8")
    return p


def test_parse_skips_deprecated_and_reads_namespaced_xml(xml_file):
    cat = parse_catalog(read_xml_bytes(xml_file))
    assert cat.version == "9.9" and cat.date == "2030-01-02"
    assert [w.id for w in cat.weaknesses] == ["89", "555", "777"]
    assert cat.deprecated == 1


def test_note_has_the_sections_and_attribution(xml_file, tmp_path):
    out = tmp_path / "out"
    cat, n = convert_cwe(xml_file, out)
    assert n == 3 and not (out / "CWE-10.md").exists()
    note = (out / "CWE-89.md").read_text(encoding="utf-8")
    assert note.startswith("# CWE-89: Improper Neutralization of Special Elements used in an SQL Command\n")
    assert "Also known as: SQL Injection." in note
    assert "The product builds an SQL command from external input." in note
    assert "Attackers can change the query. Second paragraph." in note
    assert "- Confidentiality: Read Application Data." in note
    assert "[CWE-89] Architecture and Design (Parameterization): Use prepared statements." in note
    assert "Run with least privilege." in note and "FOURTH MITIGATION" not in note  # top 3 only
    assert "```python\ndef find(cur, name):\n  cur.execute(" in note  # line breaks and indent kept
    assert "GOOD CODE NOT SHOWN" not in note
    assert "ChildOf CWE-943, ChildOf CWE-74." in note  # duplicates across views removed
    assert ATTRIBUTION in note and "CWE version 9.9" in note and "2006-2030, The MITRE Corporation" in note
    readme = (out / "README.md").read_text(encoding="utf-8")
    assert ATTRIBUTION in readme and "version 9.9" in readme and "2030-01-02" in readme
    assert "reproduce MITRE's copyright designation and this license" in readme


def test_odd_whitespace_and_missing_fields(xml_file, tmp_path):
    convert_cwe(xml_file, tmp_path)
    note = (tmp_path / "CWE-555.md").read_text(encoding="utf-8")
    assert note.startswith("# CWE-555: Odd Whitespace Name\nCWE-555 (Draft).\n")
    assert "Lots of odd whitespace here." in note
    for missing in ("extended description", "consequences", "mitigations", "example", "related"):
        assert missing not in note
    assert ATTRIBUTION in note


def test_size_cap(xml_file, tmp_path):
    convert_cwe(xml_file, tmp_path)
    for f in tmp_path.glob("CWE-*.md"):
        assert len(f.read_bytes()) <= MAX_NOTE_BYTES, f.name
    big = (tmp_path / "CWE-777.md").read_text(encoding="utf-8")
    assert big.startswith("# CWE-777: Very Long Entry") and ATTRIBUTION in big
    cat = parse_catalog(read_xml_bytes(xml_file))
    tiny = render_note(cat.weaknesses[2], "9.9", "2030-01-02", max_bytes=1500)
    assert len(tiny.encode("utf-8")) <= 1500 and ATTRIBUTION in tiny


def test_chunk_markdown_splits_a_note_sensibly(xml_file, tmp_path):
    convert_cwe(xml_file, tmp_path)
    for name in ("CWE-89.md", "CWE-777.md"):
        chunks = chunk_markdown((tmp_path / name).read_text(encoding="utf-8"))
        assert len(chunks) >= 2
        for c in chunks:
            assert len(c) <= 600
            assert c.count("```") % 2 == 0  # a code block is never cut in half
    chunks = chunk_markdown((tmp_path / "CWE-89.md").read_text(encoding="utf-8"))
    # every chunk still names its weakness, and each heading stays with its text
    assert all("CWE-89" in c for c in chunks)
    assert any(c.startswith("## CWE-89 demonstrative example\n") and "cur.execute" in c for c in chunks)
    assert any("## CWE-89 related CWEs" in c and ATTRIBUTION in c for c in chunks)


def test_zip_input_cli_and_stale_notes(xml_file, tmp_path, capsys):
    z = tmp_path / "cwec_latest.xml.zip"
    with zipfile.ZipFile(z, "w") as zf:
        zf.write(xml_file, "cwec_v9.9.xml")
    out = tmp_path / "ref"
    out.mkdir()
    (out / "CWE-10.md").write_text("stale note of an entry deprecated since", encoding="utf-8")
    (out / "keep.md").write_text("not ours", encoding="utf-8")
    assert main(["cwe", str(z), str(out)]) == 0
    assert "wrote 3 notes" in capsys.readouterr().out
    assert not (out / "CWE-10.md").exists() and (out / "keep.md").exists()
    assert sorted(p.name for p in out.glob("CWE-*.md")) == ["CWE-555.md", "CWE-777.md", "CWE-89.md"]


def test_refuses_doctype_and_non_catalog(tmp_path):
    bomb = tmp_path / "bomb.xml"
    bomb.write_text('<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><Weakness_Catalog/>', encoding="utf-8")
    with pytest.raises(ValueError, match="DOCTYPE"):
        read_xml_bytes(bomb)
    other = tmp_path / "other.xml"
    other.write_text("<root/>", encoding="utf-8")
    with pytest.raises(ValueError, match="not a CWE catalog"):
        parse_catalog(read_xml_bytes(other))
