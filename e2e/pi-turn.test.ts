import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PiTurnExecutor } from "../src/discord/pi-turn.ts";

const executable = fileURLToPath(new URL("pi-turn-child.txt", import.meta.url));
const create = () =>
  new PiTurnExecutor({ cwd: process.cwd(), mate: "1stmate", executable, timeoutMs: 1000 });

void test("Pi turns serialize on a dedicated child and fail closed on ambiguity", async () => {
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
  for (const scenario of ["queued", "mismatch", "unknown", "error", "exit", "timeout"]) {
    const child = create();
    try {
      await assert.rejects(child.prompt(scenario));
      await assert.rejects(child.prompt("after failure"));
    } finally {
      child.close();
    }
  }
});
