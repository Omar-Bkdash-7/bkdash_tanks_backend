import {
  AUTH_USERS_BY_PERMISSION_RPC,
  AUTH_USERS_BY_ROLE_RPC,
  type AuthUsersByPermissionResponse,
  type AuthUsersByRoleResponse,
} from '@bkdash/contracts';
import type { RpcClient } from '@bkdash/messaging';

/** One staff recipient: e-mail for the mail channel, id for push (P0.7). */
export interface StaffUser {
  userId: string;
  email: string;
  locale: 'ar' | 'en';
}

/**
 * Who a staff alert goes to (docs/design/11-notification.md rule 3): the
 * people holding a permission, asked from auth rather than configured as a
 * mailing list, so hiring and role changes need no deployment. Auth returns
 * the e-mail addresses (mail) and auth user ids/locales (push, P0.7).
 */
export interface StaffRecipients {
  emails(permission: string): Promise<string[]>;
  /** Optional for older callers/tests: without it alerts fall back to e-mail only. */
  users?(permission: string): Promise<StaffUser[]>;
  /** ACTIVE customer accounts with push devices; optional for older fakes. */
  customers?(): Promise<StaffUser[]>;
}

/** `auth.users.by-permission` over the broker. */
export class AuthStaffRecipients implements StaffRecipients {
  private readonly client: RpcClient;

  constructor(options: { client: RpcClient }) {
    this.client = options.client;
  }

  async emails(permission: string): Promise<string[]> {
    const response = await this.request(permission);
    return response.ok ? response.emails : [];
  }

  async users(permission: string): Promise<StaffUser[]> {
    const response = await this.request(permission);
    return response.ok ? (response.users ?? []) : [];
  }

  async customers(): Promise<StaffUser[]> {
    const response = await this.client.request<AuthUsersByRoleResponse>(
      '',
      AUTH_USERS_BY_ROLE_RPC,
      { role: 'CUSTOMER' },
    );
    return response.ok ? response.users : [];
  }

  private async request(
    permission: string,
  ): Promise<AuthUsersByPermissionResponse> {
    return this.client.request<AuthUsersByPermissionResponse>(
      '',
      AUTH_USERS_BY_PERMISSION_RPC,
      { permission },
    );
  }
}
