import { Inject, Injectable, Optional } from '@nestjs/common';
import { LOGGER, pushSendFailuresTotal } from '@bkdash/common';
import type { Logger } from 'pino';
import type { Prisma } from './generated/prisma/client.js';
import { Mailer } from './mail/mailer.js';
import {
  renderNotification,
  TEMPLATE_NAMES,
  type Locale,
  type TemplateName,
} from './mail/templates.js';
import { PrismaService } from './prisma/prisma.service.js';
import {
  DisabledPushSender,
  isPermanentPushTokenError,
  PUSH_SENDER,
  type PushSender,
} from './push/push-sender.js';
import {
  renderPush,
  type PushTemplateName,
} from './push/push-templates.js';

/**
 * How long an error text may be (stored or logged): SMTP errors can echo
 * arbitrary server chatter, and neither the ledger nor the logs should
 * grow unbounded.
 */
const MAX_ERROR_TEXT = 500;

/**
 * The delivery engine of apps/notification (M1.3, docs/design/
 * 11-notification.md): it records every send in the `notifications` ledger
 * before touching SMTP, renders the Handlebars template for the row's
 * locale, and marks the row SENT or FAILED.
 *
 * Redaction contract (11-notification.md): the OTP code never reaches the
 * row, the logs or the outbox — it is interpolated into the rendered email
 * only. Log lines carry the correlation id as the trace key; the recipient
 * address is not logged either (it is live PII and is on the row).
 */
@Injectable()
export class NotificationService {
  constructor(
    private readonly db: PrismaService,
    private readonly mailer: Mailer,
    // pino's Logger is an interface — resolve it via the global LOGGER token.
    @Inject(LOGGER) private readonly logger: Logger,
    // P0.7: omitted in unit tests and Firebase-less deployments (push off).
    @Optional()
    @Inject(PUSH_SENDER)
    private readonly pushSender: PushSender = new DisabledPushSender(),
  ) {}

  /**
   * Delivers the ephemeral `notification.otp.send` command: the
   * `OTP_LOGIN` email whose params persist WITHOUT the code.
   */
  async deliverOtpLogin(command: {
    code: string;
    toAddress: string;
    locale: Locale;
    ttlSeconds: number;
    correlationId: string;
    sourceEventId?: string;
  }): Promise<void> {
    // Code-free by construction: the email shows the validity window, not
    // the secret. (The rendered body receives the code below.)
    return this.deliver({
      template: 'OTP_LOGIN',
      locale: command.locale,
      toAddress: command.toAddress,
      params: { ttlMinutes: ttlToMinutes(command.ttlSeconds) },
      sourceEventId: command.sourceEventId,
      correlationId: command.correlationId,
      // The code is handed to the renderer through this side channel only.
      secretPlaceholders: { code: command.code },
    });
  }

  /**
   * Records one notification row (or adopts the redelivered one), renders
   * the template and sends it. Throws on failure AFTER marking the row
   * FAILED, so callers decide the retry policy:
   *
   * - the OTP command consumer does NOT retry (ack + drop; the row keeps
   *   the failure for review — 12-events.md ephemeral rules);
   * - event-driven notifications ride the `EventConsumer` delay-queue
   *   backoff (M0.7.2), which re-runs this method per redelivery.
   *
   * Idempotency: the (sourceEventId, template, toAddress) unique key makes
   * an at-least-once redelivery of an already-SENT row a no-op.
   */
  async deliver(request: {
    template: TemplateName;
    locale: Locale;
    toAddress: string;
    params: Record<string, unknown>;
    sourceEventId?: string;
    correlationId?: string;
    /** Values the renderer needs but the row must not persist. */
    secretPlaceholders?: Record<string, unknown>;
  }): Promise<void> {
    const { template, locale, toAddress, sourceEventId, correlationId } =
      request;
    if (!TEMPLATE_NAMES.includes(template)) {
      throw new RangeError(`Unknown notification template: ${template}`);
    }
    if ('code' in request.params) {
      throw new Error(
        'notifications.params must never contain the OTP code ' +
          '(docs/design/11-notification.md)',
      );
    }

    // Dedup ONLY when a source event exists: the (sourceEventId, template,
    // toAddress) key is the design's at-least-once guard, and Postgres
    // treats NULLs as distinct, so ad-hoc sends (every OTP request) are
    // never deduplicated — two login requests are two emails, even to the
    // same address.
    let existing: { id: string; status: string } | null = null;
    if (sourceEventId) {
      existing = await this.db.notification.findFirst({
        where: { template, toAddress, sourceEventId },
        select: { id: true, status: true },
      });
      if (existing?.status === 'SENT') {
        this.logger.info(
          { correlationId, template },
          'notification.duplicate_skipped',
        );
        return;
      }
    }

    let notificationId: string;
    let attempts: number;
    if (existing) {
      const updated = await this.db.notification.update({
        where: { id: existing.id },
        data: {
          // Each broker redelivery is one more attempt of the same row.
          attempts: { increment: 1 },
          status: 'QUEUED',
          lastError: null,
        },
        select: { id: true, attempts: true },
      });
      notificationId = updated.id;
      attempts = updated.attempts;
    } else {
      const created = await this.db.notification.create({
        data: {
          channel: 'EMAIL',
          template,
          locale,
          toAddress,
          // Persisted template variables — never contains the code. The cast
          // narrows `Record<string, unknown>` to Prisma's JSON input type;
          // values must be JSON-serializable (ttlMinutes etc.) by contract.
          params: request.params as Prisma.InputJsonValue,
          status: 'QUEUED',
          attempts: 1,
          sourceEventId,
          correlationId,
        },
        select: { id: true, attempts: true },
      });
      notificationId = created.id;
      attempts = created.attempts;
    }

    try {
      const rendered = renderNotification(template, locale, {
        ...request.params,
        ...request.secretPlaceholders,
      });
      const sent = await this.mailer.send({
        to: toAddress,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
      });
      await this.db.notification.update({
        where: { id: notificationId },
        data: {
          status: 'SENT',
          sentAt: new Date(),
          providerMessageId: sent.providerMessageId?.slice(0, 120),
          lastError: null,
        },
      });
      this.logger.info(
        { correlationId, template, attempts },
        'notification.sent',
      );
    } catch (error) {
      const message = cap(error instanceof Error ? error.message : String(error));
      await this.db.notification.update({
        where: { id: notificationId },
        data: { status: 'FAILED', lastError: message },
      });
      this.logger.warn(
        { correlationId, template, attempts, err: message },
        'notification.failed',
      );
      throw error instanceof Error ? error : new Error(message);
    }
  }

  /**
   * P0.7: sends a push to every enabled device of ONE user. The ledger row's
   * `toAddress` is the device id (not the FCM token), so tokens never land in
   * the ledger or logs and rotation leaves old rows readable. Devices removed
   * or disabled are simply not selected — that IS the opt-out. Push is
   * best-effort: a provider failure marks that device's row FAILED without
   * blocking the e-mail channel or the source event.
   */
  async deliverPush(request: {
    template: PushTemplateName;
    userId: string;
    params?: Record<string, unknown>;
    /** Deep-link metadata (ids/type only); customer-linked data is rejected. */
    data: Record<string, string>;
    sourceEventId?: string;
    correlationId?: string;
  }): Promise<void> {
    const { template, userId, sourceEventId, correlationId } = request;
    const params = request.params ?? {};
    assertNoPii('params', params);
    assertNoPii('data', request.data);

    if (!this.pushSender.enabled) {
      this.logger.info(
        { correlationId, template },
        'notification.push_disabled',
      );
      return;
    }

    const devices = await this.db.device.findMany({
      where: { userId, pushEnabled: true },
      select: { id: true, token: true, locale: true },
    });
    if (devices.length === 0) {
      this.logger.info(
        { correlationId, template, userId },
        'notification.push_no_device',
      );
      return;
    }

    for (const device of devices) {
      const locale = device.locale as Locale;
      let existing: { id: string; status: string } | null = null;
      if (sourceEventId) {
        existing = await this.db.notification.findFirst({
          where: {
            channel: 'PUSH',
            template,
            toAddress: device.id,
            sourceEventId,
          },
          select: { id: true, status: true },
        });
        if (existing?.status === 'SENT') {
          this.logger.info(
            { correlationId, template, deviceId: device.id },
            'notification.duplicate_skipped',
          );
          continue;
        }
      }

      let notificationId: string;
      let attempts: number;
      if (existing) {
        const updated = await this.db.notification.update({
          where: { id: existing.id },
          data: {
            attempts: { increment: 1 },
            status: 'QUEUED',
            lastError: null,
          },
          select: { id: true, attempts: true },
        });
        notificationId = updated.id;
        attempts = updated.attempts;
      } else {
        const created = await this.db.notification.create({
          data: {
            channel: 'PUSH',
            template,
            locale,
            toAddress: device.id,
            toUserId: userId,
            params: params as Prisma.InputJsonValue,
            status: 'QUEUED',
            attempts: 1,
            sourceEventId,
            correlationId,
          },
          select: { id: true, attempts: true },
        });
        notificationId = created.id;
        attempts = created.attempts;
      }

      try {
        const rendered = renderPush(template, locale, params);
        const sent = await this.pushSender.send({
          token: device.token,
          title: rendered.title,
          body: rendered.body,
          data: request.data,
        });
        await this.db.notification.update({
          where: { id: notificationId },
          data: {
            status: 'SENT',
            sentAt: new Date(),
            providerMessageId: sent.providerMessageId?.slice(0, 120) ?? null,
            lastError: null,
          },
        });
        this.logger.info(
          { correlationId, template, attempts, deviceId: device.id },
          'notification.push_sent',
        );
      } catch (error) {
        const message = cap(
          error instanceof Error ? error.message : String(error),
        );
        await this.db.notification.update({
          where: { id: notificationId },
          data: { status: 'FAILED', lastError: message },
        });
        const permanentToken = isPermanentPushTokenError(error);
        pushSendFailuresTotal.inc({
          template,
          reason: permanentToken ? 'permanent_token' : 'provider_error',
        });
        this.logger.warn(
          { correlationId, template, attempts, deviceId: device.id, err: message },
          'notification.push_failed',
        );
        if (permanentToken) {
          await this.disableDeadDevice(device.id, correlationId);
        }
      }
    }
  }

  /**
   * Turns a permanently dead token off without deleting the row: the token
   * stays unique, re-registering the same token re-enables it if it ever
   * becomes valid again, and the maintenance sweep prunes rows that stay
   * disabled. A registry failure must not fail the best-effort delivery.
   */
  private async disableDeadDevice(
    deviceId: string,
    correlationId: string | undefined,
  ): Promise<void> {
    try {
      await this.db.device.updateMany({
        where: { id: deviceId },
        data: { pushEnabled: false },
      });
      this.logger.info(
        { correlationId, deviceId },
        'notification.push_device_disabled',
      );
    } catch (error) {
      this.logger.warn(
        {
          correlationId,
          deviceId,
          err: cap(error instanceof Error ? error.message : String(error)),
        },
        'notification.push_device_disable_failed',
      );
    }
  }
}

/** Keys whose values would put customer PII or customer-linked order data
 * into an OS push payload (docs/design/11-notification.md rule 6). */
const CUSTOMER_DATA_KEYS = new Set([
  'customerId',
  'customerName',
  'name',
  'fullName',
  'email',
  'phone',
  'address',
  'deliveryAddress',
  'deliveryContactName',
  'deliveryContactPhone',
  'contactName',
  'orderNo',
  'orderNumber',
  'total',
  'orderTotal',
  'subtotal',
  'currency',
  'token',
]);

function assertNoPii(
  label: string,
  record: Record<string, unknown>,
): void {
  for (const key of Object.keys(record)) {
    if (CUSTOMER_DATA_KEYS.has(key)) {
      throw new Error(
        `notification push ${label} must not contain customer-linked field "${key}" (P0.7)`,
      );
    }
  }
}

/** 90 s → 2 min (rounded), 45 s → 1 min: the email shows whole minutes. */
function ttlToMinutes(ttlSeconds: number): number {
  return Math.max(1, Math.round(ttlSeconds / 60));
}

function cap(text: string): string {
  return text.length > MAX_ERROR_TEXT ? `${text.slice(0, MAX_ERROR_TEXT)}…` : text;
}
