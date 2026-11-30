import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PiTurnExecutor } from "../src/discord/pi-turn.ts";

const executable = fileURLToPath(new URL("pi-turn-child.txt", import.meta.url));
const create = (timeoutMs = 1000) => new PiTurnExecutor({ cwd: process.cwd(), executable, timeoutMs });

void test("Pi turns serialize on a dedicated child and fail closed on ambiguity", async () => {
  assert.throws(() => create(2_147_483_648), /timeoutMs/u);
  const claimToken = process.env.FLEET_CLAIM_TOKEN;
  try {
    for (const value of ["fixture-token", ""]) {
      process.env.FLEET_CLAIM_TOKEN = value;
      assert.throws(() => create().close(), /FLEET_CLAIM_TOKEN/u);
    }
  } finally {
    if (claimToken === undefined) delete process.env.FLEET_CLAIM_TOKEN;
    else process.env.FLEET_CLAIM_TOKEN = claimToken;
  }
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
  const failures = {
    queued: /Invalid or unexpected Pi event:[\s\S]*started/u,
    mismatch: /unexpected user message/u,
    unknown: /unexpected surprise/u,
    "unknown update": /Invalid or unexpected Pi event:[\s\S]*text_delta/u,
    "surprise before settlement": /unexpected surprise/u,
    "late response": /run event before prompt response/u,
    "tools wrong end": /unexpected tool identity/u,
    "tools wrong result": /tool result changed/u,
    "tools missing summary": /missing turn tool results/u,
    "tools omitted from run summary": /run summary length mismatch/u,
    "tools reordered in run summary": /run summary toolResult mismatch/u,
    "wrong summary prompt": /run summary prompt mismatch/u,
    "wrong summary reply": /run summary assistant mismatch/u,
    error: /Pi did not complete successfully/u,
    exit: /^Pi exited \(1\)$/u,
    timeout: /^Pi prompt timed out$/u,
  };
  for (const [scenario, expected] of Object.entries(failures)) {
    const child = create();
    try {
      const first = await child.prompt(scenario).catch((error: unknown) => error);
      assert.ok(first instanceof Error, `Expected ${scenario} to reject`);
      assert.match(first.message, expected, scenario);
      await assert.rejects(child.prompt("after failure"), (error: unknown) => error === first);
    } finally {
      child.close();
    }
  }
});
