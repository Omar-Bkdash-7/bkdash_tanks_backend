import { describe, expect, it } from 'vitest';
import { loadFirebaseConfig } from './firebase.config.js';

const privateKey =
  '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\n';

const normalizedPrivateKey = privateKey.trim();

const account = {
  type: 'service_account',
  project_id: 'bkdash-tanks',
  client_email: 'firebase-adminsdk-fbsvc@bkdash-tanks.iam.gserviceaccount.com',
  private_key: privateKey,
};

const accountJson = JSON.stringify(account);

describe('loadFirebaseConfig', () => {
  it('is off when no Firebase variable is set', () => {
    expect(loadFirebaseConfig({})).toBeUndefined();
    expect(loadFirebaseConfig({ DATABASE_URL: 'postgres://localhost/x' })).toBeUndefined();
  });

  it('treats empty variables as absent', () => {
    expect(
      loadFirebaseConfig({
        FIREBASE_PROJECT_ID: '',
        FIREBASE_SERVICE_ACCOUNT_JSON: '  ',
        FIREBASE_PRIVATE_KEY: '',
      }),
    ).toBeUndefined();
  });

  it('parses inline service-account JSON and takes its project', () => {
    const config = loadFirebaseConfig({ FIREBASE_SERVICE_ACCOUNT_JSON: accountJson });
    expect(config).toEqual({
      projectId: 'bkdash-tanks',
      credential: {
        kind: 'service-account',
        projectId: 'bkdash-tanks',
        clientEmail: account.client_email,
        privateKey: normalizedPrivateKey,
      },
    });
  });

  it('parses base64 service-account JSON', () => {
    const config = loadFirebaseConfig({
      FIREBASE_SERVICE_ACCOUNT_JSON: Buffer.from(accountJson).toString('base64'),
    });
    expect(config?.credential.kind).toBe('service-account');
    expect(config?.projectId).toBe('bkdash-tanks');
  });

  it('reads a service-account file through the injected reader', () => {
    const paths: string[] = [];
    const config = loadFirebaseConfig(
      { FIREBASE_SERVICE_ACCOUNT_PATH: '/run/secrets/firebase.json' },
      {
        readFile: (path) => {
          paths.push(path);
          return accountJson;
        },
      },
    );
    expect(paths).toEqual(['/run/secrets/firebase.json']);
    expect(config?.projectId).toBe('bkdash-tanks');
  });

  it('reports an unreadable credential file', () => {
    expect(() =>
      loadFirebaseConfig(
        { FIREBASE_SERVICE_ACCOUNT_PATH: '/missing.json' },
        { readFile: () => { throw new Error('ENOENT'); } },
      ),
    ).toThrow(/could not be read: \/missing\.json \(ENOENT\)/);
  });

  it('rejects a project id that disagrees with the service account', () => {
    expect(() =>
      loadFirebaseConfig({
        FIREBASE_SERVICE_ACCOUNT_JSON: accountJson,
        FIREBASE_PROJECT_ID: 'another-project',
      }),
    ).toThrow(/does not match the service account/);
  });

  it('accepts split credentials and unescapes a one-line private key', () => {
    const config = loadFirebaseConfig({
      FIREBASE_PROJECT_ID: 'bkdash-tanks',
      FIREBASE_CLIENT_EMAIL: account.client_email,
      FIREBASE_PRIVATE_KEY: privateKey.replace(/\n/g, '\\n'),
    });
    expect(config).toEqual({
      projectId: 'bkdash-tanks',
      credential: {
        kind: 'service-account',
        projectId: 'bkdash-tanks',
        clientEmail: account.client_email,
        privateKey: normalizedPrivateKey,
      },
    });
  });

  it('requires both halves of the split credential', () => {
    expect(() =>
      loadFirebaseConfig({ FIREBASE_CLIENT_EMAIL: account.client_email }),
    ).toThrow(/must be set together/);
  });

  it('requires a project id with split credentials', () => {
    expect(() =>
      loadFirebaseConfig({
        FIREBASE_CLIENT_EMAIL: account.client_email,
        FIREBASE_PRIVATE_KEY: privateKey,
      }),
    ).toThrow(/FIREBASE_PROJECT_ID is required/);
  });

  it('rejects two credential sources at once', () => {
    expect(() =>
      loadFirebaseConfig({
        FIREBASE_SERVICE_ACCOUNT_JSON: accountJson,
        FIREBASE_SERVICE_ACCOUNT_PATH: '/run/secrets/firebase.json',
      }),
    ).toThrow(/exactly one credential source/);
  });

  it('falls back to Application Default Credentials with only a project id', () => {
    expect(loadFirebaseConfig({ FIREBASE_PROJECT_ID: 'bkdash-tanks' })).toEqual({
      projectId: 'bkdash-tanks',
      credential: { kind: 'application-default' },
    });
  });

  it('uses Application Default Credentials when only the standard path is set', () => {
    expect(
      loadFirebaseConfig({ GOOGLE_APPLICATION_CREDENTIALS: '/gcp/creds.json' }),
    ).toEqual({ credential: { kind: 'application-default' } });
  });

  it('names invalid JSON instead of failing later in the SDK', () => {
    expect(() =>
      loadFirebaseConfig({ FIREBASE_SERVICE_ACCOUNT_JSON: '{not json' }),
    ).toThrow(/FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON/);
  });

  it('rejects a JSON document that is not a service-account key', () => {
    expect(() =>
      loadFirebaseConfig({
        FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({ type: 'authorized_user' }),
      }),
    ).toThrow(/type must be "service_account"/);
  });

  it('rejects a private key that is not PEM', () => {
    expect(() =>
      loadFirebaseConfig({
        FIREBASE_CLIENT_EMAIL: account.client_email,
        FIREBASE_PRIVATE_KEY: 'not-a-key',
        FIREBASE_PROJECT_ID: 'bkdash-tanks',
      }),
    ).toThrow(/not a PEM private key/);
  });

  it('reports every malformed variable in one error', () => {
    expect(() =>
      loadFirebaseConfig({
        FIREBASE_CLIENT_EMAIL: 'not-an-email',
        FIREBASE_PROJECT_ID: ' ',
      }),
    ).toThrow(/Invalid Firebase environment configuration/);
  });
});
