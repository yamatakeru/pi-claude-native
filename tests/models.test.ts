import assert from "node:assert/strict";
import test from "node:test";
import { QUALIFIED_CLI_RANGE, cliVersionSupported, parseCliVersion } from "../src/models.ts";

// #115: user frames rely on `text_not_typed`, which Claude Code honours from 2.1.300.
test("qualifies Claude Code from 2.1.300 below 2.2.0", () => {
  assert.equal(QUALIFIED_CLI_RANGE, ">=2.1.300 <2.2.0");
  const supported = (output: string) => cliVersionSupported(parseCliVersion(output));
  assert.equal(supported("2.1.299 (Claude Code)"), false);
  assert.equal(supported("2.1.300 (Claude Code)"), true);
  assert.equal(supported("2.1.345 (Claude Code)"), true);
  assert.equal(supported("2.2.0 (Claude Code)"), false);
  assert.equal(supported("unknown"), false);
});
