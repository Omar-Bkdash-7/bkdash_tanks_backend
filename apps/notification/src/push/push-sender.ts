import { type Provider } from '@nestjs/common';
import type { Messaging } from 'firebase-admin/messaging';
import { FirebaseService } from '@bkdash/firebase';

/** DI token for the push provider adapter (FCM in production, fake in tests). */
export const PUSH_SENDER = Symbol('bkdash.notification.push.sender');

export interface PushMessage {
  /** FCM registration token; never logged or persisted in the ledger. */
  token: string;
  title: string;
  body: string;
  /** Deep-link metadata only (ids/types) — never PII. */
  data: Record<string, string>;
}

export interface PushSendResult {
  providerMessageId?: string;
}

/**
 * The push provider seam (P0.7). `enabled: false` lets a deployment without
 * Firebase credentials skip push quietly while e-mail keeps working; tests
 * inject a fake implementation with `enabled: true` and inspect the calls.
 */
export interface PushSender {
  readonly enabled: boolean;
  send(message: PushMessage): Promise<PushSendResult>;
}

/**
 * FCM errors that mean the registration token itself can never work again:
 * the app was uninstalled, the token was rotated, or it was never valid for
 * this Firebase project. Any other failure (network, quota, auth) leaves the
 * device registered so a later delivery can succeed.
 */
const PERMANENT_TOKEN_ERROR_CODES = new Set([
  'registration-token-not-registered',
  'invalid-registration-token',
]);

export function isPermanentPushTokenError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') {
    const normalized = code.startsWith('messaging/')
      ? code.slice('messaging/'.length)
      : code;
    if (PERMANENT_TOKEN_ERROR_CODES.has(normalized)) return true;
  }
  // Test doubles and wrapped errors sometimes carry only the Firebase code
  // string as their message. Match the exact code tokens, never a token value.
  const message = (error as { message?: unknown }).message;
  if (typeof message === 'string') {
    for (const permanent of PERMANENT_TOKEN_ERROR_CODES) {
      if (
        message.includes(`messaging/${permanent}`) ||
        message.includes(permanent)
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Used when Firebase is not configured: push is opt-in and best-effort. */
export class DisabledPushSender implements PushSender {
  readonly enabled = false;

  async send(): Promise<PushSendResult> {
    throw new Error('Push provider is not configured');
  }
}

/** Fake-provider-friendly FCM adapter backed by the existing FirebaseService. */
export class FirebasePushSender implements PushSender {
  readonly enabled = true;

  constructor(private readonly firebase: FirebaseService) {}

  async send(message: PushMessage): Promise<PushSendResult> {
    const providerMessageId = await this.firebase.messaging.send(toAdminMessage(message));
    return { providerMessageId };
  }
}

/** Android channel the app creates with high importance for heads-up alerts. */
export const PUSH_ANDROID_CHANNEL_ID = 'bkdash_notifications';

/** High-priority FCM message: heads-up when backgrounded, notification payload for the OS tray. */
function toAdminMessage(message: PushMessage) {
  return {
    token: message.token,
    notification: { title: message.title, body: message.body },
    data: message.data,
    android: {
      priority: 'high' as const,
      notification: {
        channelId: PUSH_ANDROID_CHANNEL_ID,
        sound: 'default',
      },
    },
    apns: {
      headers: { 'apns-priority': '10' },
      payload: { aps: { sound: 'default' } },
    },
  };
}

/**
 * Builds the push provider from a Messaging surface. Exported so a unit test
 * can exercise the adapter with a fake `send` without credentials.
 */
export function firebasePushSender(messaging: Pick<Messaging, 'send'>): PushSender {
  return {
    enabled: true,
    async send(message) {
      const providerMessageId = await messaging.send(toAdminMessage(message));
      return { providerMessageId };
    },
  };
}

/** Nest provider wiring for the adapter; see AppModule for the conditional. */
export function pushSenderProvider(firebase?: FirebaseService): Provider {
  if (firebase === undefined) {
    return { provide: PUSH_SENDER, useValue: new DisabledPushSender() };
  }
  return {
    provide: PUSH_SENDER,
    useValue: new FirebasePushSender(firebase),
  };
}
