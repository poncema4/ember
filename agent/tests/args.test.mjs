import "./testEnv.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";

import { parseArgs, toolsPreApproved } from "../src/args.ts";

test("flags that take a value never swallow the next flag", () => {
  assert.throws(() => parseArgs(["--model", "--provider", "openai", "hi"]), /--model needs a value/);
  assert.throws(() => parseArgs(["--provider", "--model", "x"]), /--provider needs a value/);
  assert.throws(() => parseArgs(["--cwd", "--setup"]), /--cwd needs a value/);
  assert.throws(() => parseArgs(["--model"]), /--model needs a value/);
  assert.throws(() => parseArgs(["--provider", "bogus"]), /--provider must be one of/);
});

test("parseArgs reads flags and the prompt", () => {
  const a = parseArgs(["--provider", "openai", "--model", "gpt-5-mini", "--cwd", os.tmpdir(), "summarize", "this"], "/start");
  assert.equal(a.provider, "openai");
  assert.equal(a.model, "gpt-5-mini");
  assert.equal(a.prompt, "summarize this");
  assert.equal(a.allowTools, false);
  assert.equal(parseArgs(["--allow-tools", "hi"]).allowTools, true);
});

test("tools are pre-approved only by --allow-tools or EMBER_ALLOW_TOOLS=1", () => {
  assert.equal(toolsPreApproved({ allowTools: false }, {}), false);
  assert.equal(toolsPreApproved({ allowTools: false }, { EMBER_ALLOW_TOOLS: "true" }), false);
  assert.equal(toolsPreApproved({ allowTools: false }, { EMBER_ALLOW_TOOLS: "1" }), true);
  assert.equal(toolsPreApproved({ allowTools: true }, {}), true);
});
