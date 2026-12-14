// Cloudflare Worker entry for the chat mailbox (F-172). Every request goes to one Durable Object,
// so there is one owner, one store and one place where a send waits for the Mac's answer.
// The logic is in mailbox.js; this file only wires it to Cloudflare.
import { DurableObject } from "cloudflare:workers";
import { Mailbox } from "./mailbox.js";

export class ChatMailbox extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.box = new Mailbox(ctx.storage, env);
  }

  async fetch(request) {
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 3600e3);
    return this.box.handle(request);
  }

  async alarm() {  // hourly: message text older than seven days goes, even with no traffic
    this.box.lastPrune = 0;
    await this.box.prune();
    await this.ctx.storage.setAlarm(Date.now() + 3600e3);
  }
}

export default {
  async fetch(request, env) {
    const id = env.MAILBOX.idFromName("mailbox");
    return env.MAILBOX.get(id).fetch(request);
  },
};
