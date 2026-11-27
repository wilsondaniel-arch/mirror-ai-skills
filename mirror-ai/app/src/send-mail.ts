/**
 * Sends one HTML + plain-text email over SMTP with no third-party package:
 * implicit TLS (port 465) or STARTTLS (587 / 25), AUTH LOGIN.
 *
 *   MIRROR_AI_SMTP_HOST   default smtp.gmail.com
 *   MIRROR_AI_SMTP_PORT   default 465
 *   MIRROR_AI_SMTP_USER   login (also the From address unless MIRROR_AI_MAIL_FROM is set)
 *   MIRROR_AI_SMTP_PASS   password / app password
 *   MIRROR_AI_MAIL_FROM   optional From address
 */
import { randomUUID } from "node:crypto";
import net from "node:net";
import tls from "node:tls";

export interface Mail {
  to: string[];
  subject: string;
  html: string;
  text: string;
}

export interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
}

export function smtpConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SmtpConfig | null {
  const user = env.MIRROR_AI_SMTP_USER?.trim();
  const pass = env.MIRROR_AI_SMTP_PASS;
  if (!user || !pass) return null;
  return {
    host: env.MIRROR_AI_SMTP_HOST?.trim() || "smtp.gmail.com",
    port: Number(env.MIRROR_AI_SMTP_PORT || 465),
    user,
    pass,
    from: env.MIRROR_AI_MAIL_FROM?.trim() || user,
  };
}

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const wrap = (text: string) => text.replace(/.{1,76}/g, "$&\r\n");
const encodeHeader = (text: string) => (/^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${b64(text)}?=`);

export function buildMessage(mail: Mail, from: string, date = new Date()): string {
  const boundary = `mirror-ai-${randomUUID()}`;
  const domain = from.split("@")[1] || "mirror-ai.local";
  return [
    `From: ${encodeHeader("Mirror AI")} <${from}>`,
    `To: ${mail.to.join(", ")}`,
    `Subject: ${encodeHeader(mail.subject)}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${randomUUID()}@${domain}>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrap(b64(mail.text)),
    `--${boundary}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrap(b64(mail.html)),
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

/** Reads SMTP replies (multi-line aware) and sends commands, one exchange at a time. */
class Conversation {
  private buffer = "";
  private waiting: ((line: string) => void) | null = null;
  private failure: Error | null = null;
  socket: net.Socket;

  constructor(socket: net.Socket) {
    this.socket = socket;
    this.attach(socket);
  }

  attach(socket: net.Socket): void {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      this.flush();
    });
    socket.on("error", (error) => {
      this.failure = error;
      this.waiting?.("");
    });
  }

  private flush(): void {
    // A reply is complete at a line "NNN text" (space, not dash, after the code).
    const lines = this.buffer.split("\r\n");
    for (let i = 0; i < lines.length - 1; i++) {
      if (/^\d{3} /.test(lines[i]) || /^\d{3}$/.test(lines[i])) {
        const reply = lines.slice(0, i + 1).join("\n");
        this.buffer = lines.slice(i + 1).join("\r\n");
        const resolve = this.waiting;
        this.waiting = null;
        resolve?.(reply);
        return;
      }
    }
  }

  read(expect: number[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("SMTP timeout")), 30_000);
      this.waiting = (reply) => {
        clearTimeout(timer);
        if (this.failure) return reject(this.failure);
        const code = Number(reply.slice(0, 3));
        if (!expect.includes(code)) return reject(new Error(`SMTP ${reply.replace(/\s+/g, " ").slice(0, 200)}`));
        resolve(reply);
      };
      this.flush();
    });
  }

  async send(line: string, expect: number[]): Promise<string> {
    this.socket.write(`${line}\r\n`);
    return this.read(expect);
  }
}

function connect(config: SmtpConfig): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket =
      config.port === 465
        ? tls.connect({ host: config.host, port: config.port, servername: config.host }, () => resolve(socket))
        : net.connect({ host: config.host, port: config.port }, () => resolve(socket));
    socket.once("error", reject);
    socket.setTimeout(60_000, () => socket.destroy(new Error("SMTP connection timeout")));
  });
}

export async function sendMail(mail: Mail, config: SmtpConfig): Promise<void> {
  const socket = await connect(config);
  const chat = new Conversation(socket);
  try {
    await chat.read([220]);
    const ehlo = await chat.send("EHLO mirror-ai", [250]);
    if (config.port !== 465) {
      if (!/STARTTLS/i.test(ehlo)) throw new Error("SMTP server does not offer STARTTLS");
      await chat.send("STARTTLS", [220]);
      const secure = tls.connect({ socket, servername: config.host });
      await new Promise<void>((resolve, reject) => {
        secure.once("secureConnect", resolve);
        secure.once("error", reject);
      });
      socket.removeAllListeners("data");
      chat.attach(secure);
      await chat.send("EHLO mirror-ai", [250]);
    }
    await chat.send("AUTH LOGIN", [334]);
    await chat.send(b64(config.user), [334]);
    await chat.send(b64(config.pass), [235]);
    await chat.send(`MAIL FROM:<${config.from}>`, [250]);
    for (const to of mail.to) await chat.send(`RCPT TO:<${to}>`, [250, 251]);
    await chat.send("DATA", [354]);
    // Dot-stuffing: a line starting with "." gets a second one.
    const body = buildMessage(mail, config.from).replace(/\r\n\./g, "\r\n..");
    await chat.send(`${body}\r\n.`, [250]);
    await chat.send("QUIT", [221]).catch(() => undefined);
  } finally {
    chat.socket.end();
  }
}
