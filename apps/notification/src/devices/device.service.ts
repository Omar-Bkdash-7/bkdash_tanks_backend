import { Injectable } from '@nestjs/common';
import type {
  NotificationDeviceRegisterMessage,
  NotificationDeviceRemoveMessage,
  DeviceSnapshot,
} from '@bkdash/contracts';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * The P0.7 device registry: register (upsert by token), remove (scoped to the
 * authenticated owner). The table lives in the notification database because
 * that service is the only push sender; no foreign key reaches into auth.
 */
@Injectable()
export class DeviceService {
  constructor(private readonly db: PrismaService) {}

  async register(
    message: NotificationDeviceRegisterMessage,
  ): Promise<DeviceSnapshot> {
    const device = await this.db.device.upsert({
      where: { token: message.token },
      update: {
        userId: message.userId,
        platform: message.platform,
        ...(message.locale === undefined ? {} : { locale: message.locale }),
        // Re-registering is an explicit opt-in again.
        pushEnabled: true,
      },
      create: {
        userId: message.userId,
        token: message.token,
        platform: message.platform,
        locale: message.locale ?? 'ar',
      },
    });
    return {
      id: device.id,
      platform: device.platform,
      locale: device.locale,
      createdAt: device.createdAt.toISOString(),
    };
  }

  /** Idempotent: a device already gone (or another user's) returns false. */
  async remove(message: NotificationDeviceRemoveMessage): Promise<boolean> {
    const result = await this.db.device.deleteMany({
      where: { id: message.deviceId, userId: message.userId },
    });
    return result.count > 0;
  }
}
