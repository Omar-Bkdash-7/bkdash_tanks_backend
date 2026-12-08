import { describe, it, expect } from 'vitest';
import { loadNotificationConfig } from './notification.config.js';

const valid = {
  NOTIFICATION_DATABASE_URL:
    'postgresql://bkdash_notification_user:pw@localhost:5434/bkdash_notification',
  NOTIFICATION_SMTP_HOST: 'localhost',
  NOTIFICATION_SMTP_PORT: '1025',
  NOTIFICATION_SMTP_FROM: 'no-reply@bkdash.local',
  NOTIFICATION_RABBITMQ_URL: 'amqp://admin:pw@localhost:5672',
};

describe('loadNotificationConfig', () => {
  it('parses the validated environment into the app-facing fields', () => {
    const config = loadNotificationConfig(valid);

    expect(config.databaseUrl).toContain('bkdash_notification');
    expect(config.smtpHost).toBe('localhost');
    expect(config.smtpPort).toBe(1025);
    expect(config.smtpFrom).toBe('no-reply@bkdash.local');
    expect(config.smtpUser).toBeUndefined();
    expect(config.smtpPassword).toBeUndefined();
    expect(config.smtpSecure).toBe(false);
    expect(config.rabbitUrl).toContain('amqp://');
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('applies the Mailpit defaults for SMTP', () => {
    const config = loadNotificationConfig({
      NOTIFICATION_DATABASE_URL: valid.NOTIFICATION_DATABASE_URL,
      NOTIFICATION_RABBITMQ_URL: valid.NOTIFICATION_RABBITMQ_URL,
    });

    expect(config.smtpHost).toBe('localhost');
    expect(config.smtpPort).toBe(1025);
    expect(config.smtpFrom).toBe('no-reply@bkdash.local');
    expect(config.smtpUser).toBeUndefined();
    expect(config.smtpSecure).toBe(false);
  });

  it('accepts SMTP AUTH for a real provider', () => {
    const config = loadNotificationConfig({
      ...valid,
      NOTIFICATION_SMTP_HOST: 'smtp.gmail.com',
      NOTIFICATION_SMTP_PORT: '587',
      NOTIFICATION_SMTP_FROM: 'notifications@example.com',
      NOTIFICATION_SMTP_USER: 'notifications@example.com',
      NOTIFICATION_SMTP_PASSWORD: 'test-app-password',
    });

    expect(config.smtpHost).toBe('smtp.gmail.com');
    expect(config.smtpPort).toBe(587);
    expect(config.smtpUser).toBe('notifications@example.com');
    expect(config.smtpPassword).toBe('test-app-password');
    expect(config.smtpSecure).toBe(false);
  });

  it('treats empty compose variables as absent credentials', () => {
    const config = loadNotificationConfig({
      ...valid,
      NOTIFICATION_SMTP_USER: '',
      NOTIFICATION_SMTP_PASSWORD: '',
    });

    expect(config.smtpUser).toBeUndefined();
    expect(config.smtpPassword).toBeUndefined();
  });

  it('reads implicit TLS for port 465', () => {
    const config = loadNotificationConfig({
      ...valid,
      NOTIFICATION_SMTP_SECURE: 'TRUE',
    });

    expect(config.smtpSecure).toBe(true);
  });

  it('refuses half of an SMTP credential pair', () => {
    expect(() =>
      loadNotificationConfig({
        ...valid,
        NOTIFICATION_SMTP_USER: 'notifications@example.com',
      }),
    ).toThrow(/NOTIFICATION_SMTP_PASSWORD/);
    expect(() =>
      loadNotificationConfig({
        ...valid,
        NOTIFICATION_SMTP_PASSWORD: 'app-password',
      }),
    ).toThrow(/NOTIFICATION_SMTP_USER/);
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
