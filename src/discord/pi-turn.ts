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
const toolCallSchema = z
  .object({
    type: z.literal("toolCall"),
    id: z.string(),
    name: z.string(),
    arguments: toolArgumentsSchema,
  })
  .catchall(z.unknown());
const blockUpdateSchema = z.object({ contentIndex: z.int().nonnegative() });
const assistantUpdateSchema = z.discriminatedUnion("type", [
  blockUpdateSchema.extend({ type: z.literal("text_start") }),
  blockUpdateSchema.extend({ type: z.literal("thinking_start") }),
  blockUpdateSchema.extend({
    type: z.literal("toolcall_start"),
    id: z.string(),
    toolName: z.string(),
  }),
  blockUpdateSchema.extend({ type: z.literal("text_delta"), delta: z.string() }),
  blockUpdateSchema.extend({ type: z.literal("thinking_delta"), delta: z.string() }),
  blockUpdateSchema.extend({ type: z.literal("toolcall_delta"), delta: z.string() }),
  blockUpdateSchema.extend({ type: z.literal("text_end"), content: z.string() }),
  blockUpdateSchema.extend({ type: z.literal("thinking_end"), content: z.string() }),
  blockUpdateSchema.extend({ type: z.literal("toolcall_end"), toolCall: toolCallSchema }),
]);
const assistantBlockSchema = z
  .object({
    type: z.enum(["text", "thinking", "toolCall"]),
  })
  .catchall(z.unknown());
const assistantContentSchema = z.array(assistantBlockSchema);
const promptContentSchema = z.tuple([
  z.object({
    type: z.literal("text"),
    text: z.string(),
  }),
]);
const extension = fileURLToPath(new URL("pi-turn-extension.ts", import.meta.url));

interface ToolCall {
  readonly name: string;
  readonly args: z.infer<typeof toolArgumentsSchema>;
  readonly index: number;
  result?: z.infer<typeof toolResultSchema> & z.infer<typeof toolOutcomeSchema>;
  state: "requested" | "running" | "ended" | "reported";
}

interface StreamBlock {
  readonly kind: string;
  readonly id?: string;
  readonly name?: string;
  delta?: string;
  completed?: string | z.infer<typeof toolCallSchema>;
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
  readonly stream: Map<number, StreamBlock>;
  turnAssistant?: z.infer<typeof messageSchema>;
  turnResults: z.infer<typeof messageSchema>[];
  toolStarts: number;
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
  const blocks = promptContentSchema.safeParse(content);
  return blocks.success && blocks.data[0].text === prompt;
}

function completeToolCall(block: StreamBlock, call: z.infer<typeof toolCallSchema>): void {
  if (
    (block.id !== undefined && block.id !== "" && block.id !== call.id) ||
    (block.name !== undefined && block.name !== "" && block.name !== call.name)
  )
    throw new Error("assistant tool call identity changed");
  if (block.delta !== undefined && !isDeepStrictEqual(JSON.parse(block.delta), call.arguments))
    throw new Error("assistant tool argument delta mismatch");
  block.completed = call;
}

function assistantUpdate(stream: Turn["stream"], value: unknown): void {
  const update = assistantUpdateSchema.parse(value);
  const index = update.contentIndex;
  const kind = update.type.slice(0, update.type.indexOf("_"));
  const starts = update.type.endsWith("_start");
  const block = stream.get(index);
  if (starts && block === undefined) {
    stream.set(
      index,
      update.type === "toolcall_start" ? { kind, id: update.id, name: update.toolName } : { kind },
    );
    return;
  }
  if (block === undefined || block.kind !== kind || block.completed !== undefined || starts)
    throw new Error("unexpected assistant block update");
  if ("delta" in update) {
    block.delta = (block.delta ?? "") + update.delta;
  } else if (update.type === "text_end" || update.type === "thinking_end") {
    if (block.delta !== undefined && block.delta !== update.content)
      throw new Error("assistant block delta mismatch");
    block.completed = update.content;
  } else if (update.type === "toolcall_end") {
    completeToolCall(block, update.toolCall);
  }
}

function validateAssistantContent(
  stream: Turn["stream"],
  initial: z.infer<typeof assistantContentSchema>,
  final: z.infer<typeof assistantContentSchema>,
  successful: boolean,
): void {
  for (const [index, block] of stream) {
    if (block.completed === undefined && !successful) continue;
    const content = final[index];
    const matches =
      content?.type === "toolCall"
        ? isDeepStrictEqual(content, block.completed)
        : content !== undefined &&
          content.type === block.kind &&
          block.completed !== undefined &&
          content[content.type] === block.completed;
    if (!matches) throw new Error("assistant block content mismatch");
  }
  if (successful) {
    for (let index = 0; index < Math.max(initial.length, final.length); index++) {
      if (!stream.has(index) && !isDeepStrictEqual(final[index], initial[index]))
        throw new Error("unreported assistant block");
    }
  }
}

function assistantReply(
  turn: Turn,
  open: z.infer<typeof messageSchema>,
  message: z.infer<typeof messageSchema>,
): AssistantReply {
  const reason = z.string().parse(message.stopReason);
  const blocks = assistantContentSchema.parse(message.content);
  validateAssistantContent(
    turn.stream,
    assistantContentSchema.parse(open.content),
    blocks,
    reason === "stop" || reason === "toolUse",
  );
  const text = blocks
    .filter((block) => block.type === "text")
    .map((block) => z.string().parse(block.text))
    .join("");
  const tools = new Map<string, ToolCall>();
  for (const block of blocks) {
    if (block.type !== "toolCall") continue;
    const { id, name, arguments: args } = toolCallSchema.parse(block);
    if (tools.has(id)) throw new Error("duplicate tool call");
    tools.set(id, { name, args, index: tools.size, state: "requested" });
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
        stream: new Map(),
        turnResults: [],
        toolStarts: 0,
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
      assistantUpdate(turn.stream, event.assistantMessageEvent);
    } else if (event.type === "message_end" && open !== undefined) {
      const message = messageSchema.parse(event.message);
      if (message.role !== open.role) throw new Error("message role changed");
      if (message.role !== "assistant" && !isDeepStrictEqual(message, open))
        throw new Error(`${message.role} message changed`);
      if (message.role === "assistant") {
        turn.lastAssistant = assistantReply(turn, open, message);
        turn.stream.clear();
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
      if (call.index !== turn.turnResults.length) throw new Error("tool result out of call order");
      const result = {
        ...toolResultSchema.parse(message),
        ...toolOutcomeSchema.parse(message),
      };
      if (!isDeepStrictEqual(result, call.result))
        throw new Error("tool execution result mismatch");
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
      turn.toolStarts = 0;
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
      if (call.index !== turn.toolStarts) throw new Error("tool execution start out of call order");
      call.state = "running";
      turn.toolStarts++;
    } else if (event.type === "tool_execution_end" && call.state === "running") {
      call.result = { ...toolResultSchema.parse(event.result), ...toolOutcomeSchema.parse(event) };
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
