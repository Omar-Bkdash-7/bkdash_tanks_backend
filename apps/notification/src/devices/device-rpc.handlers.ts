import {
  notificationDeviceRegisterMessageSchema,
  notificationDeviceRemoveMessageSchema,
  type NotificationDeviceRegisterResponse,
  type NotificationDeviceRemoveResponse,
} from '@bkdash/contracts';
import type { DeviceService } from './device.service.js';

/** RPC handlers of `notification.device.register` / `.remove` (P0.7). */
export class DeviceRpcHandlers {
  constructor(private readonly devices: DeviceService) {}

  async handleRegister(raw: unknown): Promise<NotificationDeviceRegisterResponse> {
    const message = notificationDeviceRegisterMessageSchema.parse(raw);
    const device = await this.devices.register(message);
    return { ok: true, device };
  }

  async handleRemove(raw: unknown): Promise<NotificationDeviceRemoveResponse> {
    const message = notificationDeviceRemoveMessageSchema.parse(raw);
    const removed = await this.devices.remove(message);
    return { ok: true, removed };
  }
}
