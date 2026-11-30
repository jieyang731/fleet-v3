import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const recordSchema = z.object({ type: z.string() }).catchall(z.unknown());
const messageSchema = z.object({ role: z.string(), content: z.unknown() }).catchall(z.unknown());
const assistantUpdateSchema = z.object({
  type: z.enum([
    "text_start",
    "text_delta",
    "text_end",
    "thinking_start",
    "thinking_delta",
    "thinking_end",
    "toolcall_start",
    "toolcall_delta",
    "toolcall_end",
  ]),
});
const extension = fileURLToPath(new URL("./pi-turn-extension.ts", import.meta.url));

interface Turn {
  readonly id: string;
  readonly prompt: string;
  readonly resolve: (text: string) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
  accepted: boolean;
  started: boolean;
  inTurn: boolean;
  ended: boolean;
  settled: boolean;
  userSeen: boolean;
  role?: string;
  lastAssistant?: { text: string; reason: string };
}

export interface PiTurnOptions {
  readonly cwd: string;
  readonly executable?: string;
  readonly timeoutMs?: number;
}

function matchesPrompt(content: unknown, prompt: string): boolean {
  if (typeof content === "string") return content === prompt;
  const blocks = z
    .array(z.object({ type: z.literal("text"), text: z.string() }))
    .safeParse(content);
  return blocks.success && blocks.data.length === 1 && blocks.data[0]?.text === prompt;
}

function assistantText(message: z.infer<typeof messageSchema>): { text: string; reason: string } {
  const reason = z.string().parse(message.stopReason);
  const blocks = z
    .array(z.object({ type: z.enum(["text", "thinking", "toolCall"]) }).catchall(z.unknown()))
    .parse(message.content);
  const text = blocks
    .filter((block) => block.type === "text")
    .map((block) => z.string().parse(block.text))
    .join("");
  return { text, reason };
}

export class PiTurnExecutor {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly timeoutMs: number;
  private buffer = "";
  private failure?: Error;
  private current: Turn | undefined;
  private sequence = 0;
  private queue: Promise<void> = Promise.resolve();

  public constructor(options: PiTurnOptions) {
    this.timeoutMs = options.timeoutMs ?? 120_000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 2_147_483_647) {
      throw new Error("timeoutMs must be an integer from 1 to 2147483647");
    }
    const env: NodeJS.ProcessEnv = { ...process.env, FLEET_MATE: "1stmate" };
    delete env.FLEET_CLAIM_TOKEN;
    this.child = spawn(
      options.executable ?? "pi",
      [
        "--mode",
        "rpc",
        "--no-session",
        "--no-extensions",
        "--no-mcp",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--extension",
        extension,
      ],
      { cwd: options.cwd, env, stdio: "pipe" },
    );
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.receive(chunk);
    });
    this.child.stderr.resume();
    this.child.on("error", (error) => {
      this.fail(error);
    });
    this.child.stdin.on("error", (error) => {
      this.fail(error);
    });
    this.child.stdout.on("error", (error) => {
      this.fail(error);
    });
    this.child.on("exit", (code, signal) => {
      this.fail(new Error(`Pi exited (${code ?? signal})`));
    });
  }

  public prompt(message: string): Promise<string> {
    const task = this.queue.then(() => this.run(message));
    this.queue = task.then(() => undefined).catch(() => undefined);
    return task;
  }

  public close(): void {
    this.fail(new Error("Pi executor closed"));
  }

  private run(prompt: string): Promise<string> {
    if (this.failure !== undefined) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const id = String(++this.sequence);
      const timer = setTimeout(() => {
        this.fail(new Error("Pi prompt timed out"));
      }, this.timeoutMs);
      this.current = {
        id,
        prompt,
        resolve,
        reject,
        timer,
        accepted: false,
        started: false,
        inTurn: false,
        ended: false,
        settled: false,
        userSeen: false,
      };
      this.child.stdin.write(`${JSON.stringify({ id, type: "prompt", message: prompt })}\n`);
    });
  }

  private receive(chunk: string): void {
    if (this.failure !== undefined) return;
    this.buffer += chunk;
    while (this.buffer.includes("\n")) {
      const index = this.buffer.indexOf("\n");
      const line = this.buffer.slice(0, index).replace(/\r$/u, "");
      this.buffer = this.buffer.slice(index + 1);
      try {
        const value: unknown = JSON.parse(line);
        this.event(recordSchema.parse(value));
      } catch (error) {
        this.fail(new Error(`Invalid or unexpected Pi event: ${String(error)}`));
        return;
      }
    }
  }

  private event(event: z.infer<typeof recordSchema>): void {
    const turn = this.current;
    if (turn === undefined) throw new Error("event outside a prompt");
    if (event.type === "response") {
      z.object({ disposition: z.literal("started") }).parse(event.data);
      if (
        event.id !== turn.id ||
        event.command !== "prompt" ||
        event.success !== true ||
        turn.accepted
      )
        throw new Error("unexpected prompt response");
      turn.accepted = true;
    } else if (event.type.startsWith("message_")) {
      PiTurnExecutor.messageEvent(turn, event);
    } else {
      PiTurnExecutor.lifecycleEvent(turn, event);
    }
    if (turn.accepted && turn.settled) {
      if (!turn.userSeen || turn.lastAssistant?.reason !== "stop")
        throw new Error("Pi did not complete successfully");
      clearTimeout(turn.timer);
      this.current = undefined;
      turn.resolve(turn.lastAssistant.text);
    }
  }

  private static messageEvent(turn: Turn, event: z.infer<typeof recordSchema>): void {
    if (!turn.inTurn) throw new Error("message outside turn");
    if (event.type === "message_start" && turn.role === undefined) {
      PiTurnExecutor.startMessage(turn, messageSchema.parse(event.message));
    } else if (event.type === "message_update" && turn.role === "assistant") {
      assistantUpdateSchema.parse(event.assistantMessageEvent);
    } else if (event.type === "message_end" && turn.role !== undefined) {
      const message = messageSchema.parse(event.message);
      if (message.role !== turn.role) throw new Error("message role changed");
      if (message.role === "user" && !matchesPrompt(message.content, turn.prompt))
        throw new Error("prompt changed");
      if (message.role === "assistant") turn.lastAssistant = assistantText(message);
      delete turn.role;
    } else throw new Error(`unexpected ${event.type}`);
  }

  private static startMessage(turn: Turn, message: z.infer<typeof messageSchema>): void {
    if (!["system", "user", "assistant", "toolResult"].includes(message.role))
      throw new Error("unexpected message role");
    if (message.role === "user") {
      if (turn.userSeen || !matchesPrompt(message.content, turn.prompt))
        throw new Error("unexpected user message");
      turn.userSeen = true;
    } else if (
      message.role === "assistant" &&
      (!turn.userSeen || turn.lastAssistant !== undefined)
    ) {
      throw new Error("unexpected assistant message");
    } else if (message.role === "toolResult" && turn.lastAssistant?.reason !== "toolUse") {
      throw new Error("unexpected tool result");
    } else if (message.role === "system" && turn.userSeen) {
      throw new Error("unexpected system message");
    }
    turn.role = message.role;
  }

  private static lifecycleEvent(turn: Turn, event: z.infer<typeof recordSchema>): void {
    if (event.type === "agent_start" && !turn.started) {
      turn.started = true;
    } else if (event.type === "turn_start" && turn.started && !turn.inTurn && !turn.ended) {
      if (turn.lastAssistant !== undefined && turn.lastAssistant.reason !== "toolUse")
        throw new Error("unexpected continuation");
      turn.inTurn = true;
      delete turn.lastAssistant;
    } else if (event.type.startsWith("tool_execution_")) {
      PiTurnExecutor.toolEvent(turn, event);
    } else if (
      event.type === "turn_end" &&
      turn.inTurn &&
      turn.role === undefined &&
      turn.lastAssistant !== undefined
    ) {
      const message = messageSchema.parse(event.message);
      const assistant = assistantText(message);
      if (
        message.role !== "assistant" ||
        assistant.reason !== turn.lastAssistant.reason ||
        assistant.text !== turn.lastAssistant.text
      )
        throw new Error("turn message mismatch");
      turn.inTurn = false;
    } else {
      PiTurnExecutor.endEvent(turn, event);
    }
  }

  private static toolEvent(turn: Turn, event: z.infer<typeof recordSchema>): void {
    if (
      !["tool_execution_start", "tool_execution_update", "tool_execution_end"].includes(
        event.type,
      ) ||
      !turn.inTurn ||
      turn.role !== undefined ||
      turn.lastAssistant?.reason !== "toolUse"
    )
      throw new Error(`unexpected ${event.type}`);
    z.object({ toolCallId: z.string(), toolName: z.string() }).parse(event);
  }

  private static endEvent(turn: Turn, event: z.infer<typeof recordSchema>): void {
    if (
      event.type === "agent_end" &&
      turn.started &&
      !turn.inTurn &&
      !turn.ended &&
      event.willRetry === false
    ) {
      turn.ended = true;
    } else if (
      event.type === "agent_settled" &&
      turn.ended &&
      !turn.settled &&
      event.aborted === false
    ) {
      turn.settled = true;
    } else throw new Error(`unexpected ${event.type}`);
  }

  private fail(error: Error): void {
    if (this.failure !== undefined) return;
    this.failure = error;
    if (this.current !== undefined) {
      clearTimeout(this.current.timer);
      this.current.reject(error);
      this.current = undefined;
    }
    this.child.kill();
  }
}
