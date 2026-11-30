import type { DiscordMessage } from "./transport.ts";
import type { DiscordState } from "./state.ts";

interface Transport {
  readonly newestId: () => Promise<string>;
  readonly messagesAfter: (cursor: string) => Promise<DiscordMessage[]>;
  readonly say: (text: string) => Promise<void>;
}

export class DiscordController {
  private running = false;
  private failed = false;
  private stopped = false;
  private readonly state: DiscordState;
  private readonly transport: Transport;
  private readonly execute: (prompt: string) => Promise<string>;

  public constructor(
    state: DiscordState,
    transport: Transport,
    execute: (prompt: string) => Promise<string>,
  ) {
    this.state = state;
    this.transport = transport;
    this.execute = execute;
  }

  public stop(): void {
    this.stopped = true;
  }

  private checkAvailable(): void {
    if (this.stopped) throw new Error("Discord controller is stopped");
  }

  public async poll(): Promise<void> {
    if (this.running || this.failed || this.stopped)
      throw new Error("Discord controller is not available");
    this.running = true;
    try {
      await this.pollOnce();
    } catch (error) {
      this.failed = true;
      throw error;
    } finally {
      this.running = false;
    }
  }

  private async pollOnce(): Promise<void> {
    let current = this.state.read();
    if (current.inFlight !== null) throw new Error("Discord turn requires manual recovery");
    if (current.cursor === null) {
      const newest = await this.transport.newestId();
      this.checkAvailable();
      this.state.initialize(newest);
      current = this.state.read();
      if (current.cursor === null) throw new Error("Discord state initialization failed");
    }
    const messages = await this.transport.messagesAfter(current.cursor);
    this.checkAvailable();
    for (const message of messages) {
      this.checkAvailable();
      this.state.advance(message.id, message.text !== undefined);
      if (message.text === undefined) continue;
      const reply = await this.execute(message.text);
      this.checkAvailable();
      this.state.complete(message.id);
      if (reply !== "") await this.transport.say(reply);
    }
  }
}
