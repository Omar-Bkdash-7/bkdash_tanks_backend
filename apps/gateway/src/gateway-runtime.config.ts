import { z } from 'zod';

/**
 * The gateway's M1.8 runtime: the broker that carries `auth.session.revoked`,
 * the access-token lifetime that sizes every revocation key, and the rate
 * limits of the shared Redis store (docs/tasks/m1.md M1.8; docs/design/
 * 04-auth.md Redis keys — `rl:{scope}:{key}`, `revoked:sid:{sid}`).
 *
 * Everything has a DEFAULT so a bare boot (M1.7's unit/e2e specs) stays
 * valid; production fails fast only on garbage VALUES, not absence.
 */
export interface GatewayRuntimeConfig {
  /**
   * `amqp://…` — consumed for `auth.session.revoked` (M1.5's outbox publishes
   * it). Absent = brokerless boot: the revocation consumer simply never
   * starts (the M1.7 bare boots and every test without a broker).
   */
  readonly rabbitUrl?: string;
  /**
   * Number of trusted reverse-proxy hops in front of the gateway (Express
   * `trust proxy`): 0 = direct, `X-Forwarded-For` ignored; 1 = one ingress
   * proxy (Envoy Gateway in the Kubernetes manifests). Without it every
   * anonymous client behind the proxy shares one per-IP rate-limit bucket and
   * every audit row records the proxy pod's IP.
   */
  readonly trustProxyHops: number;
  /**
   * The lifetime of an auth access token (docs/design/04-auth.md rule 4:
   * 10-15 minutes; auth's `AUTH_TOKEN_TTL_SECONDS`). The TTL of every
   * revocation key — a key living exactly this long covers the remaining
   * validity of any token minted before the revocation.
   */
  readonly accessTokenTtlSeconds: number;
  /**
   * The minimum seconds between two OTP sends to the same identity — auth's
   * `AUTH_OTP_RESEND_INTERVAL_SECONDS` (docs/design/04-auth.md rule 1). It is
   * published in `GET /v1/config` so the client counts down exactly the
   * seconds the server enforces: a second default on the client told the user
   * "resend now" while auth still refused with a 429.
   *
   * The gateway reads the `AUTH_*` name rather than a `GATEWAY_*` copy on
   * purpose: one variable, one value, in both services of a deployment.
   */
  readonly otpResendIntervalSeconds: number;
  /** The rate limits, keyed per scope (`rl:{scope}:{key}`). */
  readonly rateLimit: GatewayRateLimitConfig;
  /**
   * The percentage beyond which a document's exchange rate is flagged against
   * the official one (M5.6's warning header). Zero flags every difference.
   */
  readonly rateDeviationWarnPercent: number;
}

export interface GatewayRateLimitConfig {
  /**
   * The GENERAL window limit per IP (unauthenticated requests — Swagger
   * probing, the M1.9 OTP routes — and everything not keyed to a user).
   */
  readonly ipLimit: number;
  /**
   * The GENERAL window limit per USER (the token's `sub`): the tracker of
   * every authenticated request. One limit for both scopes' window.
   */
  readonly userLimit: number;
  /** The window (seconds) of the general limits. */
  readonly windowSeconds: number;
  /**
   * The STRICTER limit on OTP routes (the `@OtpRoute` marker; M1.9 hangs it
   * on `/v1/auth/*` OTP paths). Independent counter, keyed per IP — OTP
   * routes are unauthenticated.
   */
  readonly otpLimit: number;
  /** The window (seconds) of the OTP limit. */
  readonly otpWindowSeconds: number;
  /**
   * The STRICTER limit on item-image uploads (the `@ImageUploadRoute` marker
   * on `POST /v1/items/images`). Independent counter, keyed per user for the
   * authenticated route.
   */
  readonly imageUploadLimit: number;
  /** The window (seconds) of the image-upload limit. */
  readonly imageUploadWindowSeconds: number;
}

const gatewayRuntimeSchema = z.object({
  GATEWAY_RABBITMQ_URL: z
    .string()
    .trim()
    .min(1, 'amqp://user:password@host:port')
    .optional()
    .describe(
      'RabbitMQ consumed for auth.session.revoked; absent = brokerless boot',
    ),
  GATEWAY_TRUST_PROXY_HOPS: z.coerce
    .number()
    .int()
    .min(0)
    .max(10)
    .default(0)
    .describe(
      'Trusted reverse-proxy hops (0 = direct; 1 = Envoy Gateway in k8s)',
    ),
  GATEWAY_ACCESS_TOKEN_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(10)
    .max(3_600)
    .default(900)
    .describe(
      'Auth access-token lifetime (rule 4: 600-900s) — the TTL of revocation keys',
    ),
  // auth's own variable, not a `GATEWAY_*` copy: the number the client reads
  // from `/v1/config` has to be the number auth enforces, and a second name
  // with its own default is how the two drift apart.
  AUTH_OTP_RESEND_INTERVAL_SECONDS: z.coerce
    .number()
    .int()
    .min(1)
    .max(86_400)
    .default(60)
    .describe(
      'Minimum seconds between two OTP sends (rule 1), published in /v1/config',
    ),
  GATEWAY_RATE_LIMIT_IP: z.coerce
    .number()
    .int()
    .min(1)
    .max(1_000_000)
    .default(120)
    .describe('General window limit per IP'),
  GATEWAY_RATE_LIMIT_USER: z.coerce
    .number()
    .int()
    .min(1)
    .max(1_000_000)
    .default(60)
    .describe('General window limit per user (the token sub)'),
  GATEWAY_RATE_LIMIT_WINDOW_SECONDS: z.coerce
    .number()
    .int()
    .min(1)
    .max(86_400)
    .default(60)
    .describe('Window of the general limits'),
  GATEWAY_RATE_LIMIT_OTP: z.coerce
    .number()
    .int()
    .min(1)
    .max(1_000_000)
    .default(10)
    .describe('The stricter limit on OTP routes (per IP)'),
  GATEWAY_RATE_LIMIT_OTP_WINDOW_SECONDS: z.coerce
    .number()
    .int()
    .min(1)
    .max(86_400)
    .default(60)
    .describe('Window of the OTP limit'),
  GATEWAY_RATE_LIMIT_IMAGE_UPLOAD: z.coerce
    .number()
    .int()
    .min(1)
    .max(1_000_000)
    .default(10)
    .describe('The stricter limit on item-image uploads (per user)'),
  GATEWAY_RATE_LIMIT_IMAGE_UPLOAD_WINDOW_SECONDS: z.coerce
    .number()
    .int()
    .min(1)
    .max(86_400)
    .default(60)
    .describe('Window of the item-image upload limit'),
  GATEWAY_RATE_DEVIATION_WARN_PERCENT: z.coerce
    .number()
    .min(0)
    .max(1_000)
    .default(5)
    .describe(
      'Deviation from the official exchange rate that triggers the warning ' +
        'header (M5.6)',
    ),
});

/**
 * Parses and validates the `GATEWAY_*` runtime environment with the same
 * aggregated fail-fast pass as every loader (all offending variables in one
 * error). Every value has a default; only garbage values fail.
 */
export function loadGatewayRuntimeConfig(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): GatewayRuntimeConfig {
  const parsed = gatewayRuntimeSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map(
        (issue) =>
          `  - ${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
      )
      .join('\n');
    throw new Error(
      `Invalid gateway runtime configuration, fix before boot:\n${issues}`,
    );
  }
  const variables = parsed.data;
  return Object.freeze({
    ...(variables.GATEWAY_RABBITMQ_URL
      ? { rabbitUrl: variables.GATEWAY_RABBITMQ_URL }
      : {}),
    trustProxyHops: variables.GATEWAY_TRUST_PROXY_HOPS,
    accessTokenTtlSeconds: variables.GATEWAY_ACCESS_TOKEN_TTL_SECONDS,
    otpResendIntervalSeconds: variables.AUTH_OTP_RESEND_INTERVAL_SECONDS,
    rateLimit: Object.freeze({
      ipLimit: variables.GATEWAY_RATE_LIMIT_IP,
      userLimit: variables.GATEWAY_RATE_LIMIT_USER,
      windowSeconds: variables.GATEWAY_RATE_LIMIT_WINDOW_SECONDS,
      otpLimit: variables.GATEWAY_RATE_LIMIT_OTP,
      otpWindowSeconds: variables.GATEWAY_RATE_LIMIT_OTP_WINDOW_SECONDS,
      imageUploadLimit: variables.GATEWAY_RATE_LIMIT_IMAGE_UPLOAD,
      imageUploadWindowSeconds:
        variables.GATEWAY_RATE_LIMIT_IMAGE_UPLOAD_WINDOW_SECONDS,
    } satisfies GatewayRateLimitConfig),
    rateDeviationWarnPercent: variables.GATEWAY_RATE_DEVIATION_WARN_PERCENT,
  } satisfies GatewayRuntimeConfig);
}
