import { connect as netConnect } from "node:net";
import type { Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { TLSSocket } from "node:tls";
import { config } from "./config";

// Minimal SMTP client for this app: implicit TLS (465) or STARTTLS (587).
// Only what one transactional message needs. Fails closed; never throws to callers.
type Reply = { code: number; text: string; lines: string[] };

const TIMEOUT_MS = 15_000;

class Smtp {
  private buffer = "";
  private replies: Reply[] = [];
  private collect: string[] = [];
  private waiters: ((reply: Reply) => void)[] = [];
  private socket: Socket | TLSSocket;

  constructor() {
    this.socket = netConnect({ host: config.smtpHost, port: config.smtpPort });
    this.bind(this.socket);
  }

  private bind(socket: Socket | TLSSocket): void {
    socket.setEncoding("utf8");
    socket.setTimeout(TIMEOUT_MS, () => socket.destroy(new Error("smtp timeout")));
    socket.on("data", (chunk: string) => this.onData(chunk));
    socket.on("error", () => this.drain());
    socket.on("close", () => this.drain());
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split(/\r?\n/);
    for (let i = 0; i < lines.length - 1; i += 1) {
      const line = lines[i];
      if (!/^\d{3}/.test(line)) continue;
      this.collect.push(line);
      // "250-text" continues the reply; "250 text" ends it.
      if (line[3] === "-") continue;
      const reply = {
        code: Number(line.slice(0, 3)),
        text: line.slice(4),
        lines: this.collect.slice(),
      };
      this.collect = [];
      const waiter = this.waiters.shift();
      if (waiter) waiter(reply);
      else this.replies.push(reply);
    }
    this.buffer = lines[lines.length - 1] ?? "";
  }

  private drain(): void {
    const pending = this.waiters;
    this.waiters = [];
    for (const waiter of pending) waiter({ code: 0, text: "connection closed", lines: [] });
  }

  private reply(): Promise<Reply> {
    const next = this.replies.shift();
    if (next) return Promise.resolve(next);
    const { promise, resolve } = Promise.withResolvers<Reply>();
    const timer = setTimeout(() => resolve({ code: 0, text: "timeout", lines: [] }), TIMEOUT_MS);
    this.waiters.push((value) => {
      clearTimeout(timer);
      resolve(value);
    });
    return promise;
  }

  private async command(line: string): Promise<Reply> {
    this.socket.write(`${line}\r\n`);
    return this.reply();
  }

  private async startTls(): Promise<Reply> {
    this.buffer = "";
    const secure = tlsConnect({
      socket: this.socket as Socket,
      servername: config.smtpHost,
      rejectUnauthorized: true,
    });
    this.socket = secure;
    this.bind(secure);
    return this.reply();
  }

  async send({ from, to, subject, body }: { from: string; to: string; subject: string; body: string }): Promise<{ ok: boolean; detail: string }> {
    try {
      const greeting = await this.reply();
      if (greeting.code !== 220) return { ok: false, detail: `greeting ${greeting.code}` };

      let ehlo = await this.command("EHLO theta-lab");
      if (ehlo.code !== 250) return { ok: false, detail: `ehlo ${ehlo.code}` };

      const offersStartTls = ehlo.lines.some((line) => /STARTTLS/i.test(line));
      if (config.smtpPort !== 465 && offersStartTls) {
        const start = await this.command("STARTTLS");
        if (start.code !== 220) return { ok: false, detail: `starttls ${start.code}` };
        const upgraded = await this.startTls();
        if (upgraded.code !== 220) return { ok: false, detail: `tls ${upgraded.code}` };
        ehlo = await this.command("EHLO theta-lab");
        if (ehlo.code !== 250) return { ok: false, detail: `ehlo-tls ${ehlo.code}` };
      }

      if (config.smtpUser) {
        const auth = await this.command("AUTH LOGIN");
        if (auth.code !== 334) return { ok: false, detail: `auth ${auth.code}` };
        const user = await this.command(Buffer.from(config.smtpUser, "utf8").toString("base64"));
        if (user.code !== 334) return { ok: false, detail: `auth-user ${user.code}` };
        const pass = await this.command(Buffer.from(config.smtpPass, "utf8").toString("base64"));
        if (pass.code !== 235) return { ok: false, detail: `auth-pass ${pass.code}` };
      }

      const mailFrom = await this.command(`MAIL FROM:<${from}>`);
      if (mailFrom.code !== 250) return { ok: false, detail: `mail-from ${mailFrom.code}` };
      const rcpt = await this.command(`RCPT TO:<${to}>`);
      if (rcpt.code !== 250 && rcpt.code !== 251) return { ok: false, detail: `rcpt ${rcpt.code}` };
      const data = await this.command("DATA");
      if (data.code !== 354) return { ok: false, detail: `data ${data.code}` };

      const message = [
        `From: ${from}`,
        `To: ${to}`,
        `Subject: ${subject}`,
        "MIME-Version: 1.0",
        'Content-Type: text/plain; charset="utf-8"',
        "Content-Transfer-Encoding: 8bit",
        "",
        body,
        ".",
      ].join("\r\n");
      const done = await this.command(message);
      if (done.code !== 250) return { ok: false, detail: `body ${done.code}` };
      await this.command("QUIT");
      return { ok: true, detail: "250 accepted" };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : "send failed" };
    } finally {
      this.socket.destroy();
    }
  }
}

export function mailConfigured(): boolean {
  return Boolean(config.smtpHost && config.mailFrom);
}

export async function sendMail(to: string, subject: string, body: string): Promise<{ ok: boolean; detail: string }> {
  if (!mailConfigured()) return { ok: false, detail: "smtp not configured" };
  return new Smtp().send({ from: config.mailFrom, to, subject, body });
}
