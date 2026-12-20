import {
  Body,
  Controller,
  Delete,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import {
  NOTIFICATION_DEVICE_REGISTER_RPC,
  NOTIFICATION_DEVICE_REMOVE_RPC,
  notificationDeviceRegisterMessageSchema,
  notificationDeviceRegisterResponseSchema,
  notificationDeviceRemoveMessageSchema,
  notificationDeviceRemoveResponseSchema,
  deviceResponseSchema,
  registerDeviceBodySchema,
  type AccessTokenClaims,
  type DeviceResponse,
  type NotificationDeviceRegisterResponse,
  type NotificationDeviceRemoveResponse,
  type RegisterDeviceBody,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { zodBodySchema } from '../http/api-schema.js';

const deviceIdSchema = z.uuid();

/**
 * P0.7 push device registry: `/v1/devices`.
 *
 * Any signed-in account (customer or staff) can register its own device and
 * remove it again. The owner is ALWAYS the verified token's `sub` — no body
 * or path field can name another account, which is what keeps a token from
 * being attached to somebody else's notifications. Removing is idempotent and
 * is the opt-out/logout path: after it, no further push is sent to the device.
 */
@ApiTags('devices')
@ApiBearerAuth('authAccessToken')
@Controller('devices')
export class DevicesController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Register this device for push notifications',
    description:
      'Upserts by FCM token: re-registering refreshes the token, locale and ' +
      'enables push again; registering a token owned by another user moves it ' +
      'to the caller. The owner is the access token subject.',
  })
  @ApiBody({ schema: zodBodySchema(registerDeviceBodySchema) })
  @ApiResponse({
    status: 201,
    description: 'The registered device',
    schema: zodBodySchema(deviceResponseSchema),
  })
  @ApiResponse({ status: 400, description: 'Body failed schema validation' })
  @ApiResponse({ status: 401, description: 'Missing, invalid or revoked access token' })
  @ApiResponse({ status: 502, description: 'The notification service did not answer' })
  async register(
    @Body(new ZodValidationPipe(registerDeviceBodySchema))
    body: RegisterDeviceBody,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<DeviceResponse> {
    if (claims === undefined) {
      throw new UnauthorizedException({
        code: 'missing_token',
        message: 'Missing bearer token',
      });
    }
    const response = await this.rpc.call<NotificationDeviceRegisterResponse>({
      queue: NOTIFICATION_DEVICE_REGISTER_RPC,
      request: notificationDeviceRegisterMessageSchema,
      payload: {
        userId: claims.sub,
        token: body.token,
        platform: body.platform,
        ...(body.locale === undefined ? {} : { locale: body.locale }),
      },
      response: notificationDeviceRegisterResponseSchema,
    });
    return { device: response.device };
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Remove a device from push notifications (opt-out/logout)',
    description:
      'Deletes the device only when it belongs to the caller. Removing an ' +
      'already-removed or foreign id answers `{ removed: false }` — never a ' +
      'hint about another account’s device.',
  })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiResponse({
    status: 200,
    description: 'Whether a device owned by the caller was removed',
    schema: {
      type: 'object',
      required: ['removed'],
      properties: { removed: { type: 'boolean' } },
    },
  })
  @ApiResponse({ status: 400, description: 'The id is not a UUID' })
  @ApiResponse({ status: 401, description: 'Missing, invalid or revoked access token' })
  @ApiResponse({ status: 502, description: 'The notification service did not answer' })
  async remove(
    @Param('id', new ZodValidationPipe(deviceIdSchema)) id: string,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ removed: boolean }> {
    if (claims === undefined) {
      throw new UnauthorizedException({
        code: 'missing_token',
        message: 'Missing bearer token',
      });
    }
    const response = await this.rpc.call<NotificationDeviceRemoveResponse>({
      queue: NOTIFICATION_DEVICE_REMOVE_RPC,
      request: notificationDeviceRemoveMessageSchema,
      payload: { userId: claims.sub, deviceId: id },
      response: notificationDeviceRemoveResponseSchema,
    });
    return { removed: response.removed };
  }
}
