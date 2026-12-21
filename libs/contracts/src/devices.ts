import { z } from 'zod';

/**
 * P0.7 (push notifications): the device registry HTTP contract and the
 * notification service's RPC messages. A device belongs to ONE authenticated
 * user and stores the FCM registration token; registration is an upsert by
 * token (a reinstall or a switch of accounts moves the token to the new
 * owner), and removing the device is the opt-out/logout path that stops all
 * further pushes to it.
 */

export const devicePlatformSchema = z.enum(['ANDROID', 'IOS', 'WEB']);
export type DevicePlatform = z.infer<typeof devicePlatformSchema>;

/** The public device row returned by `POST /v1/devices`. */
export const deviceSnapshotSchema = z
  .object({
    id: z.uuid(),
    platform: devicePlatformSchema,
    locale: z.enum(['ar', 'en']),
    createdAt: z.iso.datetime(),
  })
  .strict();

export type DeviceSnapshot = z.infer<typeof deviceSnapshotSchema>;

/** Body of `POST /v1/devices`; the user id comes from the access token. */
export const registerDeviceBodySchema = z
  .object({
    token: z.string().trim().min(1).max(512),
    platform: devicePlatformSchema,
    locale: z.enum(['ar', 'en']).optional(),
  })
  .strict();

export type RegisterDeviceBody = z.infer<typeof registerDeviceBodySchema>;

/** HTTP response of `POST /v1/devices`. */
export const deviceResponseSchema = z
  .object({ device: deviceSnapshotSchema })
  .strict();

export type DeviceResponse = z.infer<typeof deviceResponseSchema>;

/** `notification.device.register` RPC message. */
export const notificationDeviceRegisterMessageSchema = z
  .object({
    userId: z.uuid(),
    token: z.string().trim().min(1).max(512),
    platform: devicePlatformSchema,
    locale: z.enum(['ar', 'en']).optional(),
  })
  .strict();

export type NotificationDeviceRegisterMessage = z.infer<
  typeof notificationDeviceRegisterMessageSchema
>;

export const notificationDeviceRegisterResponseSchema = z
  .object({ ok: z.literal(true), device: deviceSnapshotSchema })
  .strict();

export type NotificationDeviceRegisterResponse = z.infer<
  typeof notificationDeviceRegisterResponseSchema
>;

/** `notification.device.remove` RPC message. */
export const notificationDeviceRemoveMessageSchema = z
  .object({ userId: z.uuid(), deviceId: z.uuid() })
  .strict();

export type NotificationDeviceRemoveMessage = z.infer<
  typeof notificationDeviceRemoveMessageSchema
>;

/** `removed: false` is the idempotent case (already gone or another user's). */
export const notificationDeviceRemoveResponseSchema = z
  .object({ ok: z.literal(true), removed: z.boolean() })
  .strict();

export type NotificationDeviceRemoveResponse = z.infer<
  typeof notificationDeviceRemoveResponseSchema
>;
