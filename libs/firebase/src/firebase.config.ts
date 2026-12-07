import { readFileSync } from 'node:fs';
import { z } from 'zod';

/**
 * Firebase Admin SDK configuration (P0.7).
 *
 * Firebase is optional: when none of its variables are present,
 * `loadFirebaseConfig` returns `undefined` and a service boots without FCM.
 * When any is present, every value is validated before Nest starts, exactly
 * like `loadConfig` validates the core environment — a half-configured
 * credential fails at boot, never on the first push.
 */
export interface FirebaseServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

/** DI token carrying the validated, frozen {@link FirebaseConfig}. */
export const FIREBASE_CONFIG = Symbol('bkdash.firebase.config');

export type FirebaseCredential =
  | ({ readonly kind: 'service-account' } & FirebaseServiceAccount)
  | { readonly kind: 'application-default' };

export interface FirebaseConfig {
  /** Project id to route against; omitted only for ADC without an override. */
  readonly projectId?: string;
  readonly credential: FirebaseCredential;
}

/**
 * An empty variable is treated as absent: compose and Kubernetes produce
 * empty strings for optional keys, and that must mean "feature off", not
 * "invalid credential".
 */
const optionalText = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional(),
);

const optionalEmail = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.email().optional(),
);

const envSchema = z.object({
  FIREBASE_PROJECT_ID: optionalText,
  /** Path to a service-account JSON file, local or mounted from a Secret. */
  FIREBASE_SERVICE_ACCOUNT_PATH: optionalText,
  /** Raw JSON or base64-encoded JSON, for platforms without secret files. */
  FIREBASE_SERVICE_ACCOUNT_JSON: optionalText,
  /** Split credentials, the shape most secret managers prefer. */
  FIREBASE_CLIENT_EMAIL: optionalEmail,
  FIREBASE_PRIVATE_KEY: optionalText,
  /** The standard Application Default Credentials input. */
  GOOGLE_APPLICATION_CREDENTIALS: optionalText,
});

export type FirebaseEnv = z.infer<typeof envSchema>;

/** The variables that turn the feature on; `PROJECT_ID` alone selects ADC. */
const firebaseKeys = [
  'FIREBASE_PROJECT_ID',
  'FIREBASE_SERVICE_ACCOUNT_PATH',
  'FIREBASE_SERVICE_ACCOUNT_JSON',
  'FIREBASE_CLIENT_EMAIL',
  'FIREBASE_PRIVATE_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
] as const;

/** Reads a service-account file; injectable so the parser is unit-testable. */
export type ReadFile = (path: string) => string;

const defaultReadFile: ReadFile = (path) => readFileSync(path, 'utf8');

/**
 * Parses the Firebase environment.
 *
 * Returns `undefined` when no Firebase variable is set (the feature is off).
 * Throws one aggregated error when a variable is malformed or two credential
 * sources are mixed, so a bad deployment fails before a single message is
 * sent.
 */
export function loadFirebaseConfig(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
  options: { readFile?: ReadFile } = {},
): FirebaseConfig | undefined {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid Firebase environment configuration:\n${issues}`);
  }
  const values = parsed.data;

  const configured = firebaseKeys.some((key) => values[key] !== undefined);
  if (!configured) return undefined;

  const inlineJson = values.FIREBASE_SERVICE_ACCOUNT_JSON;
  const filePath = values.FIREBASE_SERVICE_ACCOUNT_PATH;
  const split =
    values.FIREBASE_CLIENT_EMAIL !== undefined ||
    values.FIREBASE_PRIVATE_KEY !== undefined;
  const sources = [inlineJson, filePath, split ? 'split' : undefined].filter(
    (source) => source !== undefined,
  );
  if (sources.length > 1) {
    throw new Error(
      'Invalid Firebase environment configuration:\n' +
        '  - use exactly one credential source: FIREBASE_SERVICE_ACCOUNT_JSON, ' +
        'FIREBASE_SERVICE_ACCOUNT_PATH, or FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY',
    );
  }

  const projectId = values.FIREBASE_PROJECT_ID;
  const readFile = options.readFile ?? defaultReadFile;

  if (inlineJson !== undefined) {
    const document = decodeServiceAccountJson(inlineJson);
    const account = serviceAccount(document, 'FIREBASE_SERVICE_ACCOUNT_JSON');
    return freezeConfig(account, projectId);
  }

  if (filePath !== undefined) {
    let contents: string;
    try {
      contents = readFile(filePath);
    } catch (error) {
      throw new Error(
        `Invalid Firebase environment configuration:\n` +
          `  - FIREBASE_SERVICE_ACCOUNT_PATH could not be read: ${filePath} ` +
          `(${error instanceof Error ? error.message : String(error)})`,
      );
    }
    const account = serviceAccount(
      parseJson(contents, filePath),
      'FIREBASE_SERVICE_ACCOUNT_PATH',
    );
    return freezeConfig(account, projectId);
  }

  if (split) {
    if (
      values.FIREBASE_CLIENT_EMAIL === undefined ||
      values.FIREBASE_PRIVATE_KEY === undefined
    ) {
      throw new Error(
        'Invalid Firebase environment configuration:\n' +
          '  - FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY must be set together',
      );
    }
    if (projectId === undefined) {
      throw new Error(
        'Invalid Firebase environment configuration:\n' +
          '  - FIREBASE_PROJECT_ID is required with split credentials',
      );
    }
    return Object.freeze({
      projectId,
      credential: Object.freeze({
        kind: 'service-account' as const,
        projectId,
        clientEmail: values.FIREBASE_CLIENT_EMAIL,
        privateKey: normalizePrivateKey(values.FIREBASE_PRIVATE_KEY),
      }),
    });
  }

  // No explicit credential: Application Default Credentials (the metadata
  // server, workload identity, or GOOGLE_APPLICATION_CREDENTIALS).
  return Object.freeze({
    ...(projectId === undefined ? {} : { projectId }),
    credential: Object.freeze({ kind: 'application-default' as const }),
  });
}

function freezeConfig(
  account: FirebaseServiceAccount,
  projectId: string | undefined,
): FirebaseConfig {
  if (projectId !== undefined && projectId !== account.projectId) {
    throw new Error(
      'Invalid Firebase environment configuration:\n' +
        `  - FIREBASE_PROJECT_ID (${projectId}) does not match the service account's ` +
        `project_id (${account.projectId})`,
    );
  }
  return Object.freeze({
    projectId: projectId ?? account.projectId,
    credential: Object.freeze({ kind: 'service-account' as const, ...account }),
  });
}

function decodeServiceAccountJson(value: string): unknown {
  if (value.trimStart().startsWith('{')) {
    return parseJson(value, 'FIREBASE_SERVICE_ACCOUNT_JSON');
  }
  const decoded = Buffer.from(value, 'base64').toString('utf8');
  return parseJson(decoded, 'FIREBASE_SERVICE_ACCOUNT_JSON (base64)');
}

function parseJson(value: string, label: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch (error) {
    throw new Error(
      `Invalid Firebase environment configuration:\n` +
        `  - ${label} is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

function serviceAccount(
  document: unknown,
  label: string,
): FirebaseServiceAccount {
  if (
    typeof document !== 'object' ||
    document === null ||
    Array.isArray(document)
  ) {
    throw new Error(
      `Invalid Firebase environment configuration:\n  - ${label} must contain a JSON object`,
    );
  }
  const record = document as Record<string, unknown>;
  if (record['type'] !== 'service_account') {
    throw new Error(
      `Invalid Firebase environment configuration:\n` +
        `  - ${label} is not a service-account key (type must be "service_account")`,
    );
  }
  const projectId = requiredString(record, 'project_id', label);
  const clientEmail = requiredString(record, 'client_email', label);
  const privateKey = normalizePrivateKey(
    requiredString(record, 'private_key', label),
  );
  return { projectId, clientEmail, privateKey };
}

function requiredString(
  record: Record<string, unknown>,
  field: string,
  label: string,
): string {
  const value = record[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(
      `Invalid Firebase environment configuration:\n  - ${label} has no ${field}`,
    );
  }
  return value.trim();
}

function normalizePrivateKey(value: string): string {
  const decoded = value.startsWith('base64:')
    ? Buffer.from(value.slice('base64:'.length), 'base64').toString('utf8')
    : value;
  // A shell or secret manager often stores the PEM on one line with literal
  // \n sequences; the SDK needs real newlines.
  const key = decoded.replace(/\\n/g, '\n').trim();
  if (!key.includes('-----BEGIN') || !key.includes('PRIVATE KEY-----')) {
    throw new Error(
      'Invalid Firebase environment configuration:\n  - the private key is not a PEM private key',
    );
  }
  return key;
}
