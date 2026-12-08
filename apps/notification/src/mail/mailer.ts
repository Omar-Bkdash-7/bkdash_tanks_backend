import { createTransport, type Transporter } from 'nodemailer';

/**
 * Thin wrapper around one nodemailer SMTP transport (M1.3: Mailpit in
 * development; M1.14: a real provider, Gmail in the reference deployment).
 * The service holds it behind this class so tests can fake `send` without
 * SMTP.
 */
export interface MailerOptions {
  host: string;
  port: number;
  /** Envelope sender of every message. */
  from: string;
  /** SMTP AUTH user; absent for Mailpit. */
  user?: string;
  /** SMTP AUTH password; absent for Mailpit and never logged. */
  password?: string;
  /** Implicit TLS (true for port 465, false for STARTTLS/plain). */
  secure?: boolean;
}

export interface SendEmailRequest {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface SentEmail {
  /** The provider's accept id (e.g. Mailpit's message id). */
  providerMessageId: string | undefined;
  accepted: readonly string[];
}

/**
 * SMTP sender. Mailpit speaks plain SMTP on 1025, so the local default has no
 * auth and no TLS. A configured user/password turns on SMTP AUTH and requires
 * STARTTLS on the submission port (Gmail 587); implicit TLS is selected with
 * `secure` (Gmail 465). Certificates are always verified: a real provider's
 * certificate is valid, and silently accepting any certificate would make the
 * OTP email interceptable.
 */
export class Mailer {
  private readonly transporter: Transporter;
  readonly from: string;

  constructor(options: MailerOptions) {
    this.from = options.from;
    const secure = options.secure ?? false;
    const auth =
      options.user !== undefined && options.password !== undefined
        ? { user: options.user, pass: options.password }
        : undefined;
    this.transporter = createTransport({
      host: options.host,
      port: options.port,
      secure,
      ...(auth === undefined ? {} : { auth }),
      // STARTTLS is mandatory whenever credentials are present and implicit
      // TLS is off; otherwise a downgrade would expose the app password.
      ...(secure || auth === undefined ? {} : { requireTLS: true }),
      tls: { rejectUnauthorized: true },
    });
  }

  async send(request: SendEmailRequest): Promise<SentEmail> {
    const info = await this.transporter.sendMail({
      from: this.from,
      to: request.to,
      subject: request.subject,
      text: request.text,
      html: request.html,
    });
    return {
      providerMessageId: info.messageId,
      accepted: info.accepted ?? [],
    };
  }

  /** Closes the underlying SMTP connection pool. */
  async close(): Promise<void> {
    this.transporter.close();
  }
}
