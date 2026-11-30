import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const recordSchema = z.object({ type: z.string() }).catchall(z.unknown());
const messageSchema = z.object({ role: z.string(), content: z.unknown() }).catchall(z.unknown());
const toolIdentitySchema = z.object({ toolCallId: z.string(), toolName: z.string() });
const toolArgumentsSchema = z.record(z.string(), z.unknown());
const toolResultSchema = z.object({
  content: z.array(z.unknown()),
  details: z.unknown().optional(),
  usage: z.unknown().optional(),
});
const toolOutcomeSchema = z.object({
  isError: z.boolean(),
  durationMs: z.number().optional(),
});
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
const extension = fileURLToPath(new URL("pi-turn-extension.ts", import.meta.url));

interface ToolCall {
  readonly name: string;
  readonly args: z.infer<typeof toolArgumentsSchema>;
  result?: z.infer<typeof toolResultSchema> & z.infer<typeof toolOutcomeSchema>;
  state: "requested" | "running" | "ended" | "reported";
}

interface AssistantReply {
  readonly text: string;
  readonly reason: string;
  readonly tools: Map<string, ToolCall>;
}

interface Turn {
  readonly id: string;
  readonly prompt: string;
  readonly resolve: (text: string) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
  readonly messages: z.infer<typeof messageSchema>[];
  turnAssistant?: z.infer<typeof messageSchema>;
  turnResults: z.infer<typeof messageSchema>[];
  accepted: boolean;
  started: boolean;
  inTurn: boolean;
  ended: boolean;
  settled: boolean;
  userSeen: boolean;
  openMessage?: z.infer<typeof messageSchema>;
  lastAssistant?: AssistantReply;
}

export interface PiTurnOptions {
  readonly cwd: string;
  readonly executable?: string;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

function matchesPrompt(content: unknown, prompt: string): boolean {
  if (typeof content === "string") return content === prompt;
  const blocks = z
    .array(z.object({ type: z.literal("text"), text: z.string() }))
    .safeParse(content);
  return blocks.success && blocks.data.length === 1 && blocks.data[0]?.text === prompt;
}

function assistantReply(message: z.infer<typeof messageSchema>): AssistantReply {
  const reason = z.string().parse(message.stopReason);
  const blocks = z
    .array(z.object({ type: z.enum(["text", "thinking", "toolCall"]) }).catchall(z.unknown()))
    .parse(message.content);
  const text = blocks
    .filter((block) => block.type === "text")
    .map((block) => z.string().parse(block.text))
    .join("");
  const tools = new Map<string, ToolCall>();
  for (const block of blocks) {
    if (block.type !== "toolCall") continue;
    const { id, name, arguments: args } = z
      .object({ id: z.string(), name: z.string(), arguments: toolArgumentsSchema })
      .parse(block);
    if (tools.has(id)) throw new Error("duplicate tool call");
    tools.set(id, { name, args, state: "requested" });
  }
  if ((reason === "toolUse") !== tools.size > 0) throw new Error("unexpected tool calls");
  return { text, reason, tools };
}

function toolCall(tools: ReadonlyMap<string, ToolCall> | undefined, identity: unknown): ToolCall {
  const { toolCallId, toolName } = toolIdentitySchema.parse(identity);
  const call = tools?.get(toolCallId);
  if (call?.name !== toolName) throw new Error("unexpected tool identity");
  return call;
}

export type PiExit =
  | { readonly expected: true }
  | { readonly expected: false; readonly error: Error };

export class PiTurnExecutor {
  public readonly failed: Promise<Error>;
  public readonly exited: Promise<PiExit>;
  private readonly notifyFailure: (error: Error) => void;
  private readonly notifyExit: (exit: PiExit) => void;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly timeoutMs: number;
  private buffer = "";
  private failure?: Error;
  private closing = false;
  private current: Turn | undefined;
  private sequence = 0;
  private queue: Promise<void> = Promise.resolve();

  public constructor(options: PiTurnOptions) {
    if (process.env.FLEET_CLAIM_TOKEN !== undefined) {
      throw new Error("Pi executor requires an environment without FLEET_CLAIM_TOKEN");
    }
    this.timeoutMs = options.timeoutMs ?? 120_000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 2_147_483_647) {
      throw new Error("timeoutMs must be an integer from 1 to 2147483647");
    }
    let notifyFailure!: (error: Error) => void;
    let notifyExit!: (exit: PiExit) => void;
    this.failed = new Promise((resolve) => {
      notifyFailure = resolve;
    });
    this.exited = new Promise((resolve) => {
      notifyExit = resolve;
    });
    this.notifyFailure = notifyFailure;
    this.notifyExit = notifyExit;
    const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), FLEET_MATE: "1stmate" };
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
      if (this.closing) {
        this.closing = false;
        delete this.failure;
      }
      this.fail(error);
    });
    this.child.stdin.on("error", (error) => {
      this.fail(error);
    });
    this.child.stdout.on("error", (error) => {
      this.fail(error);
    });
    this.child.on("exit", (code, signal) => {
      if (!this.closing) this.fail(new Error(`Pi exited (${code ?? signal})`));
    });
    this.child.on("close", () => {
      if (this.closing) this.notifyExit({ expected: true });
      else {
        const error = this.failure ?? new Error("Pi closed unexpectedly");
        this.fail(error);
        this.notifyExit({ expected: false, error });
      }
    });
  }

  public prompt(message: string): Promise<string> {
    const task = this.queue.then(() => this.run(message));
    this.queue = task.then(() => undefined).catch(() => undefined);
    return task;
  }

  public close(): Promise<PiExit> {
    if (this.failure === undefined) {
      this.closing = true;
      this.fail(new Error("Pi executor closed"));
    }
    return this.exited;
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
        messages: [],
        turnResults: [],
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
    try {
      while (this.buffer.includes("\n")) {
        const index = this.buffer.indexOf("\n");
        const line = this.buffer.slice(0, index).replace(/\r$/u, "");
        this.buffer = this.buffer.slice(index + 1);
        const value: unknown = JSON.parse(line);
        this.event(recordSchema.parse(value));
      }
      const turn = this.current;
      if (turn?.settled === true) {
        if (this.buffer.length > 0) throw new Error("trailing data after prompt completion");
        if (!turn.userSeen || turn.lastAssistant?.reason !== "stop")
          throw new Error("Pi did not complete successfully");
        clearTimeout(turn.timer);
        this.current = undefined;
        turn.resolve(turn.lastAssistant.text);
      }
    } catch (error) {
      this.fail(new Error(`Invalid or unexpected Pi event: ${String(error)}`));
    }
  }

  private event(event: z.infer<typeof recordSchema>): void {
    const turn = this.current;
    if (turn === undefined || turn.settled) throw new Error("event outside a prompt");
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
    } else if (!turn.accepted) {
      throw new Error("run event before prompt response");
    } else if (event.type.startsWith("message_")) {
      PiTurnExecutor.messageEvent(turn, event);
    } else {
      PiTurnExecutor.lifecycleEvent(turn, event);
    }
  }

  private static messageEvent(turn: Turn, event: z.infer<typeof recordSchema>): void {
    if (!turn.inTurn) throw new Error("message outside turn");
    const open = turn.openMessage;
    if (event.type === "message_start" && open === undefined) {
      PiTurnExecutor.startMessage(turn, messageSchema.parse(event.message));
    } else if (event.type === "message_update" && open?.role === "assistant") {
      assistantUpdateSchema.parse(event.assistantMessageEvent);
    } else if (event.type === "message_end" && open !== undefined) {
      const message = messageSchema.parse(event.message);
      if (message.role !== open.role) throw new Error("message role changed");
      if (message.role !== "assistant" && !isDeepStrictEqual(message, open))
        throw new Error(`${message.role} message changed`);
      if (message.role === "assistant") {
        turn.lastAssistant = assistantReply(message);
        turn.turnAssistant = message;
      }
      if (message.role === "toolResult") {
        toolCall(turn.lastAssistant?.tools, message).state = "reported";
        turn.turnResults.push(message);
      }
      turn.messages.push(message);
      delete turn.openMessage;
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
    } else if (message.role === "toolResult") {
      const call = toolCall(turn.lastAssistant?.tools, message);
      if (call.state !== "ended") throw new Error("unexpected tool result");
      const result = {
        ...toolResultSchema.parse(message),
        ...toolOutcomeSchema.parse(message),
      };
      if (!isDeepStrictEqual(result, call.result)) throw new Error("tool execution result mismatch");
    } else if (message.role === "system" && turn.userSeen) {
      throw new Error("unexpected system message");
    }
    turn.openMessage = message;
  }

  private static lifecycleEvent(turn: Turn, event: z.infer<typeof recordSchema>): void {
    if (event.type === "agent_start" && !turn.started) {
      turn.started = true;
    } else if (event.type === "turn_start" && turn.started && !turn.inTurn && !turn.ended) {
      if (turn.lastAssistant !== undefined && turn.lastAssistant.reason !== "toolUse")
        throw new Error("unexpected continuation");
      turn.inTurn = true;
      turn.turnResults = [];
      delete turn.turnAssistant;
      delete turn.lastAssistant;
    } else if (event.type.startsWith("tool_execution_")) {
      PiTurnExecutor.toolEvent(turn, event);
    } else if (
      event.type === "turn_end" &&
      turn.inTurn &&
      turn.openMessage === undefined &&
      turn.lastAssistant !== undefined
    ) {
      if (!isDeepStrictEqual(event.message, turn.turnAssistant))
        throw new Error("turn assistant mismatch");
      if (!isDeepStrictEqual(event.toolResults, turn.turnResults))
        throw new Error("turn tool results mismatch");
      for (const call of turn.lastAssistant.tools.values()) {
        if (call.state !== "reported") throw new Error("incomplete tool call");
      }
      turn.inTurn = false;
    } else {
      PiTurnExecutor.endEvent(turn, event);
    }
  }

  private static toolEvent(turn: Turn, event: z.infer<typeof recordSchema>): void {
    if (!turn.inTurn || turn.openMessage !== undefined) throw new Error(`unexpected ${event.type}`);
    const call = toolCall(turn.lastAssistant?.tools, event);
    if (
      (event.type === "tool_execution_start" || event.type === "tool_execution_update") &&
      !isDeepStrictEqual(event.args, call.args)
    )
      throw new Error("tool execution arguments mismatch");
    if (event.type === "tool_execution_start" && call.state === "requested") {
      call.state = "running";
    } else if (event.type === "tool_execution_end" && call.state === "running") {
      const result = toolResultSchema
        .extend({ content: toolResultSchema.shape.content.nullish() })
        .parse(event.result);
      call.result = { ...result, content: result.content ?? [], ...toolOutcomeSchema.parse(event) };
      call.state = "ended";
    } else if (event.type !== "tool_execution_update" || call.state !== "running") {
      throw new Error(`unexpected ${event.type}`);
    }
  }

  private static endEvent(turn: Turn, event: z.infer<typeof recordSchema>): void {
    if (
      event.type === "agent_end" &&
      turn.started &&
      !turn.inTurn &&
      !turn.ended &&
      turn.lastAssistant !== undefined &&
      event.willRetry === false
    ) {
      const messages = z.array(messageSchema).parse(event.messages);
      if (messages.length !== turn.messages.length) throw new Error("run summary length mismatch");
      for (const [index, completed] of turn.messages.entries()) {
        const summary = messages[index];
        if (!isDeepStrictEqual(summary, completed)) {
          throw new Error(`run summary ${completed.role} mismatch`);
        }
      }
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
    if (!this.closing) this.notifyFailure(error);
    if (this.current !== undefined) {
      clearTimeout(this.current.timer);
      this.current.reject(error);
      this.current = undefined;
    }
    this.child.kill();
  }
}
