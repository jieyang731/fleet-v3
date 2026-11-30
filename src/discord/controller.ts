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

  public async poll(): Promise<void> {
    if (this.running || this.failed) throw new Error("Discord controller is not available");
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
      this.state.initialize(await this.transport.newestId());
      current = this.state.read();
      if (current.cursor === null) throw new Error("Discord state initialization failed");
    }
    const messages = await this.transport.messagesAfter(current.cursor);
    for (const message of messages) {
      this.state.advance(message.id, message.text !== undefined);
      if (message.text === undefined) continue;
      const reply = await this.execute(message.text);
      this.state.complete(message.id);
      if (reply !== "") await this.transport.say(reply);
    }
  }
}
