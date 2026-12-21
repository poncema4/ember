// Results the REPL can show as a summary table and /save can write as a Markdown report.

import { stripControl } from "./sanitize.js";
import type { Finding, Verdict } from "./securityPrompts.js";

export type ResultRow = { label: string; verdict: Verdict | null; error?: string };

export type LastResult =
  | { kind: "verdict"; title: string; verdict: Verdict }
  | { kind: "scan"; title: string; rows: ResultRow[]; note?: string }
  | { kind: "config"; title: string; rows: ResultRow[]; note?: string };

const RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/** The most severe finding (the first one wins a tie), or null when there are none. */
export function topFinding(v: Verdict): Finding | null {
  let best: Finding | null = null;
  for (const f of v.findings) {
    if (!best || (RANK[f.severity] ?? 4) < (RANK[best.severity] ?? 4)) best = f;
  }
  return best;
}

export function verdictLabel(row: ResultRow): string {
  if (row.error) return "error";
  return row.verdict ? row.verdict.verdict.toUpperCase() : "no verdict";
}

/** "CWE-89 · high" for a scan row, "-" when there is nothing to show. */
export function findingLabel(row: ResultRow): string {
  if (row.error) return row.error;
  const f = row.verdict ? topFinding(row.verdict) : null;
  return f ? `${f.category} · ${f.severity}` : "-";
}

/** Rows as aligned plain-text columns for the terminal. */
export function formatTable(headers: [string, string, string], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]) =>
    cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]!))).join("  ").trimEnd();
  return [line(headers), ...rows.map(line)].join("\n");
}

/** ember-report-YYYYMMDD-HHMM.md in local time. */
export function defaultReportName(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `ember-report-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}.md`;
}

// Model output and file names go into the file as plain single lines: terminal control
// sequences removed, line breaks collapsed, so a reply cannot add headings or break the layout.
const line = (s: string) => stripControl(String(s ?? "")).replace(/\s*[\r\n]+\s*/g, " ").trim();
const cell = (s: string) => line(s).replace(/\|/g, "\\|") || "-";

function verdictMarkdown(v: Verdict): string[] {
  const n = v.findings.length;
  const out = [`**Verdict:** ${line(v.verdict).toUpperCase()} (${n} finding${n === 1 ? "" : "s"})`, ""];
  v.findings.forEach((f, i) => {
    out.push(`### ${i + 1}. ${line(f.category)} (${line(f.severity)})`, "");
    if (f.evidence) out.push(`- Evidence: ${line(f.evidence)}`);
    if (f.fix) out.push(`- Fix: ${line(f.fix)}`);
    out.push("");
  });
  return out;
}

/** The whole report as Markdown. Every field from the model or a file name is sanitized first. */
export function reportMarkdown(r: LastResult, now: Date = new Date()): string {
  const out = [`# Ember security report`, "", line(r.title), "", `Generated ${now.toISOString()} by the Ember agent.`, ""];
  if (r.kind === "verdict") {
    out.push(...verdictMarkdown(r.verdict));
  } else {
    const head = r.kind === "scan" ? "| File | Verdict | Top finding |" : "| Tool | Verdict | Category |";
    out.push(head, "|---|---|---|");
    for (const row of r.rows) {
      const third =
        r.kind === "scan" ? findingLabel(row) : row.error ? row.error : (row.verdict && topFinding(row.verdict)?.category) || "-";
      out.push(`| ${cell(row.label)} | ${cell(verdictLabel(row))} | ${cell(third)} |`);
    }
    if (r.note) out.push("", line(r.note));
    for (const row of r.rows) {
      if (row.verdict && row.verdict.findings.length) out.push("", `## ${line(row.label)}`, "", ...verdictMarkdown(row.verdict));
    }
  }
  return `${out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}
