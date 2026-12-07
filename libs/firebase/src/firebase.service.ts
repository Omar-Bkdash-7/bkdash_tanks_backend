import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import {
  applicationDefault,
  cert,
  deleteApp,
  getApps,
  initializeApp,
  type App,
  type AppOptions,
} from 'firebase-admin/app';
import { getMessaging, type Messaging } from 'firebase-admin/messaging';
import { FIREBASE_CONFIG, type FirebaseConfig } from './firebase.config.js';

/**
 * The name the backend gives its Admin app. A named app keeps the backend
 * independent from anything else in the process that may initialise the
 * default app (the e2e harness, a future sidecar) and lets shutdown delete
 * exactly this instance.
 */
export const FIREBASE_APP_NAME = 'bkdash-admin';

/**
 * The initialised Firebase Admin SDK, behind the library boundary.
 *
 * Nothing else imports `firebase-admin` directly: services inject this class,
 * so the credential handling stays in one tested place and a unit test can
 * provide a fake without credentials.
 */
@Injectable()
export class FirebaseService implements OnApplicationShutdown {
  readonly app: App;
  private readonly owned: boolean;

  constructor(@Inject(FIREBASE_CONFIG) config: FirebaseConfig) {
    const existing = getApps().find((app) => app.name === FIREBASE_APP_NAME);
    this.app = existing ?? initializeApp(appOptions(config), FIREBASE_APP_NAME);
    this.owned = existing === undefined;
  }

  /** The project every operation targets (a service account always names one). */
  get projectId(): string | undefined {
    return this.app.options.projectId;
  }

  /** Cloud Messaging; the SDK reuses the initialised app. */
  get messaging(): Messaging {
    return getMessaging(this.app);
  }

  /** Deletes only the app this service created, never another initialiser's. */
  async onApplicationShutdown(): Promise<void> {
    if (this.owned) {
      await deleteApp(this.app).catch(() => undefined);
    }
  }
}

/** Builds `initializeApp` options from a validated config. */
export function appOptions(config: FirebaseConfig): AppOptions {
  return {
    ...(config.projectId === undefined
      ? {}
      : { projectId: config.projectId }),
    credential:
      config.credential.kind === 'service-account'
        ? cert({
            projectId: config.credential.projectId,
            clientEmail: config.credential.clientEmail,
            privateKey: config.credential.privateKey,
          })
        : applicationDefault(),
  };
}
