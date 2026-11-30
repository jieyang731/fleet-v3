import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PiTurnExecutor } from "../src/discord/pi-turn.ts";

const executable = fileURLToPath(new URL("pi-turn-child.txt", import.meta.url));
const create = (timeoutMs = 1000) =>
  new PiTurnExecutor({ cwd: process.cwd(), executable, timeoutMs });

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
    const closing = executor.close();
    assert.equal(
      await Promise.race([
        closing.then(() => "exited"),
        new Promise((resolve) => {
          setTimeout(() => {
            resolve("waiting");
          }, 20);
        }),
      ]),
      "waiting",
    );
    assert.deepEqual(await closing, { expected: true });
  }
  const failures = {
    queued: /Invalid or unexpected Pi event:[\s\S]*started/u,
    mismatch: /unexpected user message/u,
    "bare prompt echo": /unexpected user message/u,
    "changed user end": /user message changed/u,
    "changed user summary timestamp": /run summary user mismatch/u,
    "changed user summary format": /run summary user mismatch/u,
    unknown: /unexpected surprise/u,
    "unknown update": /Invalid or unexpected Pi event:[\s\S]*discriminator/u,
    "wrong delta index": /unexpected assistant block update/u,
    "wrong delta type": /Invalid or unexpected Pi event:[\s\S]*delta/u,
    "wrong text delta": /assistant block delta mismatch/u,
    "wrong thinking delta": /assistant block delta mismatch/u,
    "missing text end": /assistant block content mismatch/u,
    "wrong text end": /assistant block content mismatch/u,
    "wrong thinking end": /assistant block content mismatch/u,
    "surprise before settlement": /unexpected surprise/u,
    "late response": /run event before prompt response/u,
    "tools wrong end": /unexpected tool identity/u,
    "tools wrong result": /toolResult message changed/u,
    "tools changed result end": /toolResult message changed/u,
    "tools wrong start args": /tool execution arguments mismatch/u,
    "tools wrong update args": /tool execution arguments mismatch/u,
    "tools wrong execution status": /tool execution result mismatch/u,
    "tools changed streamed call": /assistant block content mismatch/u,
    "tools wrong argument delta": /assistant tool argument delta mismatch/u,
    "tools reordered starts": /tool execution start out of call order/u,
    "tools missing execution content": /Invalid or unexpected Pi event:[\s\S]*content/u,
    "tools null execution content": /Invalid or unexpected Pi event:[\s\S]*content/u,
    "tools reordered messages": /tool result out of call order/u,
    "tools missing summary": /turn tool results mismatch/u,
    "tools changed arguments": /turn assistant mismatch/u,
    "tools changed result": /turn tool results mismatch/u,
    "tools reordered turn results": /turn tool results mismatch/u,
    "tools omitted from run summary": /run summary length mismatch/u,
    "tools reordered in run summary": /run summary toolResult mismatch/u,
    "wrong summary prompt": /run summary user mismatch/u,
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
      assert.equal(await child.failed, first);
      assert.deepEqual(await child.exited, { expected: false, error: first });
    } finally {
      await child.close();
    }
  }
  const idle = create();
  assert.equal(await idle.prompt("idle exit"), "reply:idle exit");
  const failure = await idle.failed;
  assert.match(failure.message, /^Pi exited \(3\)$/u);
  assert.deepEqual(await idle.exited, { expected: false, error: failure });
  assert.deepEqual(await idle.close(), { expected: false, error: failure });
  const missing = new PiTurnExecutor({ cwd: process.cwd(), executable: "/nonexistent/pi" });
  const spawnError = await missing.failed;
  assert.deepEqual(await missing.exited, { expected: false, error: spawnError });
  const closingMissing = new PiTurnExecutor({ cwd: process.cwd(), executable: "/nonexistent/pi" });
  const closingExit = closingMissing.close();
  const closingError = await closingMissing.failed;
  assert.deepEqual(await closingExit, { expected: false, error: closingError });
});
