import { z } from 'zod';

/**
 * Validated SMTP/broker configuration for apps/notification (M1.3,
 * docs/design/11-notification.md).
 *
 * The transport is selected by the credentials (M1.14, revised): when both
 * `NOTIFICATION_SMTP_USER` and `NOTIFICATION_SMTP_PASSWORD` are non-empty the
 * service sends through SMTP with Gmail's submission defaults
 * (`smtp.gmail.com:587`, sender = the account). In every other case —
 * including empty Compose values and an incomplete pair — it sends through
 * Mailpit (`localhost:1025`, `no-reply@bkdash.local`). The host, port, sender
 * and implicit-TLS variables remain optional overrides for other providers.
 */
export interface NotificationConfig {
  /** Postgres connection string of the `notifications` ledger. */
  databaseUrl: string;
  /** Which transport the configured credentials selected. */
  smtpMode: 'smtp' | 'mailpit';
  /** SMTP server (Mailpit by default, Gmail when credentials are set). */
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
  /** True when exactly one credential was set and the pair was ignored. */
  smtpCredentialsIncomplete: boolean;
  /** RabbitMQ that carries the ephemeral `notification.otp.send` command. */
  rabbitUrl: string;
}

/** An empty value is absent: Compose and k8s produce empty strings for keys. */
const emptyToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const optionalText = z.preprocess(emptyToUndefined, z.string().trim().min(1).optional());

const optionalEmail = z.preprocess(emptyToUndefined, z.email().optional());

const optionalPort = z.preprocess(
  emptyToUndefined,
  z.coerce.number().int().min(1).max(65535).optional(),
);

const optionalBoolean = z
  .preprocess(
    (value) => {
      if (typeof value !== 'string') return value;
      const normalized = value.trim().toLowerCase();
      return normalized === '' ? undefined : normalized;
    },
    z.enum(['true', 'false']).default('false'),
  )
  .transform((value) => value === 'true');

export const notificationConfigSchema = z.object({
  NOTIFICATION_DATABASE_URL: z
    .string()
    .trim()
    .refine(
      (value) => /^postgres(ql)?:\/\//.test(value),
      'must be a postgres:// (or postgresql://) connection string',
    )
    .describe('Connection string of the notifications ledger database'),
  NOTIFICATION_SMTP_HOST: optionalText.describe(
    'SMTP host; defaults to smtp.gmail.com with credentials, localhost without',
  ),
  NOTIFICATION_SMTP_PORT: optionalPort.describe(
    'SMTP port; defaults to 587 with credentials, 1025 without',
  ),
  NOTIFICATION_SMTP_FROM: optionalEmail.describe(
    'Sender; defaults to NOTIFICATION_SMTP_USER with credentials, no-reply@bkdash.local without',
  ),
  NOTIFICATION_SMTP_SECURE: optionalBoolean.describe(
    'Use implicit TLS (true for port 465); defaults to false',
  ),
  NOTIFICATION_SMTP_USER: optionalEmail.describe(
    'SMTP AUTH user; set together with NOTIFICATION_SMTP_PASSWORD to use SMTP instead of Mailpit',
  ),
  NOTIFICATION_SMTP_PASSWORD: optionalText.describe(
    'SMTP AUTH password; never logged or persisted',
  ),
  NOTIFICATION_MAILPIT_HOST: optionalText.describe(
    'Mailpit host when SMTP credentials are absent; defaults to localhost',
  ),
  NOTIFICATION_RABBITMQ_URL: z
    .string()
    .trim()
    .min(1, 'amqp://user:password@host:port')
    .describe('RabbitMQ URL carrying the ephemeral notification.otp.send command'),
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
  const smtpUser = env2.NOTIFICATION_SMTP_USER;
  const smtpPassword = env2.NOTIFICATION_SMTP_PASSWORD;
  const useSmtp = smtpUser !== undefined && smtpPassword !== undefined;
  const smtpAuth =
    smtpUser !== undefined && smtpPassword !== undefined ? { smtpUser, smtpPassword } : {};
  const smtpHost = useSmtp
    ? (env2.NOTIFICATION_SMTP_HOST ?? 'smtp.gmail.com')
    : (env2.NOTIFICATION_MAILPIT_HOST ?? env2.NOTIFICATION_SMTP_HOST ?? 'localhost');
  const smtpPort = env2.NOTIFICATION_SMTP_PORT ?? (useSmtp ? 587 : 1025);
  const smtpFrom =
    env2.NOTIFICATION_SMTP_FROM ??
    (useSmtp && smtpUser !== undefined ? smtpUser : 'no-reply@bkdash.local');

  return Object.freeze({
    databaseUrl: env2.NOTIFICATION_DATABASE_URL,
    smtpMode: useSmtp ? 'smtp' : 'mailpit',
    smtpHost,
    smtpPort,
    smtpFrom,
    ...smtpAuth,
    smtpSecure: env2.NOTIFICATION_SMTP_SECURE,
    smtpCredentialsIncomplete: (smtpUser === undefined) !== (smtpPassword === undefined),
    rabbitUrl: env2.NOTIFICATION_RABBITMQ_URL,
  } satisfies NotificationConfig);
}
