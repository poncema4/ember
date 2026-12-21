import test from "node:test";
import assert from "node:assert/strict";

import { redactSecret, stripControl } from "../src/sanitize.ts";

test("stripControl removes terminal control sequences and keeps text, newlines and tabs", () => {
  assert.equal(stripControl("plain text\nline two\tTabbed"), "plain text\nline two\tTabbed");
  assert.equal(stripControl("red \x1b[31mALERT\x1b[0m done"), "red ALERT done");
  assert.equal(stripControl("\x1b[2J\x1b[Hcleared"), "cleared");
  // OSC 8 hyperlink, OSC 52 clipboard write, window title: all gone.
  assert.equal(stripControl("\x1b]8;;https://evil.example\x07click\x1b]8;;\x07"), "click");
  assert.equal(stripControl("x\x1b]52;c;ZXZpbA==\x07y"), "xy");
  assert.equal(stripControl("\x1b]0;title\x1b\\after"), "after");
  // C1 single-byte CSI, a bare ESC, carriage return overwrite, bell, backspace, DEL.
  assert.equal(stripControl("a\x9b31mb"), "a31mb");
  assert.equal(stripControl("a\x1bcb"), "ab");
  assert.equal(stripControl("safe\rUNSAFE"), "safeUNSAFE");
  assert.equal(stripControl("x\x07\x08\x7fy"), "xy");
  // Non-ASCII text stays.
  assert.equal(stripControl("café · ✓ 日本"), "café · ✓ 日本");
  assert.equal(stripControl(""), "");
});

test("redactSecret hides a key, also when it had a line break", () => {
  assert.equal(redactSecret("key sk-abc123 here", "sk-abc123"), "key [redacted] here");
  assert.equal(redactSecret('"Bearer sk-line1 line2-0000"', "sk-line1\nline2-0000"), '"Bearer [redacted] [redacted]"');
  assert.equal(redactSecret("short", "abc"), "short");
});

test("invisible bidi and zero-width characters are made visible, not hidden (security re-check)", async () => {
  const { stripControl } = await import("../src/sanitize.ts");
  const cmd = "echo safe‮;rm -rf ~‬";
  assert.equal(stripControl(cmd), "echo safe⟨U+202E⟩;rm -rf ~⟨U+202C⟩");
  assert.equal(stripControl("a​b﻿"), "a⟨U+200B⟩b⟨U+FEFF⟩");
  assert.equal(stripControl("plain café 日本"), "plain café 日本");
});

test("stripThinking drops <think> blocks (empty or not), an unclosed leading <think> and a stray </think>", async () => {
  const { stripThinking, cleanReply, collapseRepeats, emptyAnswerNote } = await import("../src/sanitize.ts");
  assert.equal(stripThinking("<think>\n</think>\n<think></think>\n<think>\n\n</think>"), "");
  assert.equal(stripThinking("<think>6*100 is 600</think>\n\n600"), "600");
  assert.equal(stripThinking("<THINK>a</THINK>b"), "b");
  assert.equal(stripThinking("<think>still reasoning when the tokens ran out"), "");
  assert.equal(stripThinking("answer first <think>then a stray block"), "answer first");
  assert.equal(stripThinking("reasoning whose opening tag was in the template</think>\nthe answer"), "the answer");
  assert.equal(stripThinking("no tags at all"), "no tags at all");
  // Runaway repetition: a line repeated many times in a row is kept twice, with a count.
  const loop = Array(40).fill("<think>").join("\n");
  assert.equal(cleanReply(loop), "");
  assert.equal(collapseRepeats("a\nb\nb\nb\nb\nc"), "a\nb\nb\n[... the same line 2 more times]\nc");
  assert.equal(collapseRepeats("a\n\n\n\nb"), "a\n\nb");
  assert.match(emptyAnswerNote(true), /^Ember gave no answer to that\. .*\/model \(for example qwen3\.5:2b\)/);
});
