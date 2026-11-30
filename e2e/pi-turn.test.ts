import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PiTurnExecutor } from "../src/discord/pi-turn.ts";

const executable = fileURLToPath(new URL("pi-turn-child.txt", import.meta.url));
const create = (timeoutMs = 1000) => new PiTurnExecutor({ cwd: process.cwd(), executable, timeoutMs });

void test("Pi turns serialize on a dedicated child and fail closed on ambiguity", async () => {
  assert.throws(() => create(2_147_483_648), /timeoutMs/u);
  const executor = create();
  try {
    assert.deepEqual(
      await Promise.all([
        executor.prompt("first\u2028line"),
        executor.prompt("tools"),
        executor.prompt("second"),
      ]),
      ["reply:first\u2028line", "reply:tools", "reply:second"],
    );
  } finally {
    executor.close();
  }
  for (const scenario of [
    "queued",
    "mismatch",
    "unknown",
    "unknown update",
    "error",
    "exit",
    "timeout",
  ]) {
    const child = create();
    try {
      await assert.rejects(child.prompt(scenario));
      await assert.rejects(child.prompt("after failure"));
    } finally {
      child.close();
    }
  }
});
