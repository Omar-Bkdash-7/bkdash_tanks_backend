import { describe, it, expect } from 'vitest';
import { loadNotificationConfig } from './notification.config.js';

const valid = {
  NOTIFICATION_DATABASE_URL:
    'postgresql://bkdash_notification_user:pw@localhost:5434/bkdash_notification',
  NOTIFICATION_RABBITMQ_URL: 'amqp://admin:pw@localhost:5672',
};

describe('loadNotificationConfig', () => {
  it('defaults to Mailpit when no SMTP credentials are configured', () => {
    const config = loadNotificationConfig(valid);

    expect(config.databaseUrl).toContain('bkdash_notification');
    expect(config.smtpMode).toBe('mailpit');
    expect(config.smtpHost).toBe('localhost');
    expect(config.smtpPort).toBe(1025);
    expect(config.smtpFrom).toBe('no-reply@bkdash.local');
    expect(config.smtpUser).toBeUndefined();
    expect(config.smtpPassword).toBeUndefined();
    expect(config.smtpSecure).toBe(false);
    expect(config.smtpCredentialsIncomplete).toBe(false);
    expect(config.rabbitUrl).toContain('amqp://');
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('uses a deployment Mailpit host without changing the other defaults', () => {
    const config = loadNotificationConfig({
      ...valid,
      NOTIFICATION_MAILPIT_HOST: 'mailpit',
    });

    expect(config.smtpMode).toBe('mailpit');
    expect(config.smtpHost).toBe('mailpit');
    expect(config.smtpPort).toBe(1025);
    expect(config.smtpFrom).toBe('no-reply@bkdash.local');
  });

  it('accepts explicit Mailpit overrides', () => {
    const config = loadNotificationConfig({
      ...valid,
      NOTIFICATION_SMTP_HOST: 'mailpit.test',
      NOTIFICATION_SMTP_PORT: '2525',
      NOTIFICATION_SMTP_FROM: 'dev@example.com',
    });

    expect(config.smtpMode).toBe('mailpit');
    expect(config.smtpHost).toBe('mailpit.test');
    expect(config.smtpPort).toBe(2525);
    expect(config.smtpFrom).toBe('dev@example.com');
  });

  it('selects SMTP with Gmail defaults from the credential pair alone', () => {
    const config = loadNotificationConfig({
      ...valid,
      NOTIFICATION_MAILPIT_HOST: 'mailpit',
      NOTIFICATION_SMTP_USER: 'notifications@example.com',
      NOTIFICATION_SMTP_PASSWORD: 'test-app-password',
    });

    expect(config.smtpMode).toBe('smtp');
    expect(config.smtpHost).toBe('smtp.gmail.com');
    expect(config.smtpPort).toBe(587);
    expect(config.smtpFrom).toBe('notifications@example.com');
    expect(config.smtpUser).toBe('notifications@example.com');
    expect(config.smtpPassword).toBe('test-app-password');
    expect(config.smtpSecure).toBe(false);
    expect(config.smtpCredentialsIncomplete).toBe(false);
  });

  it('honours explicit SMTP overrides for another provider', () => {
    const config = loadNotificationConfig({
      ...valid,
      NOTIFICATION_SMTP_HOST: 'smtp.example.com',
      NOTIFICATION_SMTP_PORT: '465',
      NOTIFICATION_SMTP_SECURE: 'TRUE',
      NOTIFICATION_SMTP_FROM: 'alerts@example.com',
      NOTIFICATION_SMTP_USER: 'notifications@example.com',
      NOTIFICATION_SMTP_PASSWORD: 'test-app-password',
    });

    expect(config.smtpMode).toBe('smtp');
    expect(config.smtpHost).toBe('smtp.example.com');
    expect(config.smtpPort).toBe(465);
    expect(config.smtpFrom).toBe('alerts@example.com');
    expect(config.smtpSecure).toBe(true);
  });

  it('falls back to Mailpit when the credential pair is incomplete', () => {
    const withUser = loadNotificationConfig({
      ...valid,
      NOTIFICATION_SMTP_USER: 'notifications@example.com',
    });
    expect(withUser.smtpMode).toBe('mailpit');
    expect(withUser.smtpUser).toBeUndefined();
    expect(withUser.smtpCredentialsIncomplete).toBe(true);

    const withPassword = loadNotificationConfig({
      ...valid,
      NOTIFICATION_SMTP_PASSWORD: 'test-app-password',
    });
    expect(withPassword.smtpMode).toBe('mailpit');
    expect(withPassword.smtpPassword).toBeUndefined();
    expect(withPassword.smtpCredentialsIncomplete).toBe(true);
  });

  it('treats empty compose variables as absent', () => {
    const config = loadNotificationConfig({
      ...valid,
      NOTIFICATION_SMTP_HOST: '',
      NOTIFICATION_SMTP_PORT: '',
      NOTIFICATION_SMTP_FROM: '',
      NOTIFICATION_SMTP_SECURE: '',
      NOTIFICATION_SMTP_USER: '',
      NOTIFICATION_SMTP_PASSWORD: '',
    });

    expect(config.smtpMode).toBe('mailpit');
    expect(config.smtpHost).toBe('localhost');
    expect(config.smtpPort).toBe(1025);
    expect(config.smtpFrom).toBe('no-reply@bkdash.local');
    expect(config.smtpUser).toBeUndefined();
    expect(config.smtpPassword).toBeUndefined();
    expect(config.smtpSecure).toBe(false);
    expect(config.smtpCredentialsIncomplete).toBe(false);
  });

  it('accepts both postgres:// and postgresql:// schemes for the database URL', () => {
    const config = loadNotificationConfig({
      NOTIFICATION_DATABASE_URL:
        'postgres://bkdash_notification_user:pw@localhost:5434/bkdash_notification',
      NOTIFICATION_RABBITMQ_URL: valid.NOTIFICATION_RABBITMQ_URL,
    });
    expect(config.databaseUrl).toContain('bkdash_notification');
  });

  it('fails fast listing every offending variable at once', () => {
    expect(() =>
      loadNotificationConfig({
        NOTIFICATION_DATABASE_URL: 'mysql://nope',
        NOTIFICATION_SMTP_PORT: '99999',
        NOTIFICATION_SMTP_FROM: 'nope',
        NOTIFICATION_SMTP_SECURE: 'maybe',
        NOTIFICATION_RABBITMQ_URL: undefined,
      }),
    ).toThrow(/Invalid notification environment/);
  });

  it('requires the broker URL — the OTP command has nowhere to arrive', () => {
    const { NOTIFICATION_RABBITMQ_URL: _dropped, ...noBroker } = valid;
    expect(() => loadNotificationConfig(noBroker)).toThrow(/NOTIFICATION_RABBITMQ_URL/);
  });
});
