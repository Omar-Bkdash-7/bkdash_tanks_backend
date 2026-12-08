import { z } from 'zod';

/**
 * Validated SMTP/broker configuration for apps/notification (M1.3,
 * docs/design/11-notification.md): Mailpit as the local default, an
 * envelope sender, and the RabbitMQ URL that carries the ephemeral
 * `notification.otp.send` command. NOTIFICATION_DATABASE_URL is validated
 * by the Prisma tooling, not here.
 *
 * M1.14 adds real SMTP delivery: `NOTIFICATION_SMTP_USER` and
 * `NOTIFICATION_SMTP_PASSWORD` turn on SMTP AUTH (Gmail app password in the
 * reference deployment), and `NOTIFICATION_SMTP_SECURE` selects implicit TLS
 * (port 465). STARTTLS is required whenever credentials are configured and
 * implicit TLS is off, which is Gmail's submission port 587.
 */
export interface NotificationConfig {
  /** Postgres connection string of the `notifications` ledger. */
  databaseUrl: string;
  /** SMTP server (Mailpit in development, Gmail in the reference deployment). */
  smtpHost: string;
  smtpPort: number;
  /** Envelope sender of every outgoing email. */
  smtpFrom: string;
  /** SMTP AUTH user; absent for Mailpit. */
  smtpUser?: string;
  /** SMTP AUTH password; absent for Mailpit and never logged. */
  smtpPassword?: string;
  /** Implicit TLS (true for port 465, false for STARTTLS/plain). */
  smtpSecure: boolean;
  /** RabbitMQ that carries the ephemeral `notification.otp.send` command. */
  rabbitUrl: string;
}

/** A trimmed value, with an empty string treated as "not configured". */
const optionalText = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value === undefined || value === '' ? undefined : value));

export const notificationConfigSchema = z
  .object({
    NOTIFICATION_DATABASE_URL: z
      .string()
      .trim()
      .refine(
        (value) => /^postgres(ql)?:\/\//.test(value),
        'must be a postgres:// (or postgresql://) connection string',
      )
      .describe('Connection string of the notifications ledger database'),
    NOTIFICATION_SMTP_HOST: z
      .string()
      .trim()
      .min(1)
      .default('localhost')
      .describe('SMTP server host (Mailpit in development)'),
    NOTIFICATION_SMTP_PORT: z.coerce
      .number()
      .int()
      .min(1)
      .max(65535)
      .default(1025)
      .describe('SMTP server port'),
    NOTIFICATION_SMTP_FROM: z
      .email()
      .default('no-reply@bkdash.local')
      .describe('Envelope sender of every outgoing notification email'),
    NOTIFICATION_SMTP_SECURE: z
      .string()
      .trim()
      .toLowerCase()
      .pipe(z.enum(['true', 'false']))
      .default('false')
      .transform((value) => value === 'true')
      .describe('Use implicit TLS (true for port 465)'),
    NOTIFICATION_SMTP_USER: optionalText.describe(
      'SMTP AUTH user; set together with NOTIFICATION_SMTP_PASSWORD',
    ),
    NOTIFICATION_SMTP_PASSWORD: optionalText.describe(
      'SMTP AUTH password; never logged or persisted',
    ),
    NOTIFICATION_RABBITMQ_URL: z
      .string()
      .trim()
      .min(1, 'amqp://user:password@host:port')
      .describe('RabbitMQ URL carrying the ephemeral notification.otp.send command'),
  })
  .superRefine((value, ctx) => {
    const hasUser = value.NOTIFICATION_SMTP_USER !== undefined;
    const hasPassword = value.NOTIFICATION_SMTP_PASSWORD !== undefined;
    if (hasUser === hasPassword) return;
    ctx.addIssue({
      code: 'custom',
      path: [hasUser ? 'NOTIFICATION_SMTP_PASSWORD' : 'NOTIFICATION_SMTP_USER'],
      message: 'SMTP user and password must be configured together',
    });
  });

/**
 * Parses and validates raw environment values (aggregated fail-fast like
 * `loadConfig`): one pass, every problem reported, none applied silently.
 */
export function loadNotificationConfig(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): NotificationConfig {
  const parsed = notificationConfigSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid notification environment configuration, fix before boot:\n${issues}`);
  }
  const env2 = parsed.data;
  return Object.freeze({
    databaseUrl: env2.NOTIFICATION_DATABASE_URL,
    smtpHost: env2.NOTIFICATION_SMTP_HOST,
    smtpPort: env2.NOTIFICATION_SMTP_PORT,
    smtpFrom: env2.NOTIFICATION_SMTP_FROM,
    ...(env2.NOTIFICATION_SMTP_USER === undefined ? {} : { smtpUser: env2.NOTIFICATION_SMTP_USER }),
    ...(env2.NOTIFICATION_SMTP_PASSWORD === undefined
      ? {}
      : { smtpPassword: env2.NOTIFICATION_SMTP_PASSWORD }),
    smtpSecure: env2.NOTIFICATION_SMTP_SECURE,
    rabbitUrl: env2.NOTIFICATION_RABBITMQ_URL,
  } satisfies NotificationConfig);
}
