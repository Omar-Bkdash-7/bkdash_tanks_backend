import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTransport } from 'nodemailer';
import { Mailer } from './mailer.js';

vi.mock('nodemailer', () => ({
  createTransport: vi.fn(() => ({
    sendMail: vi.fn(async () => ({
      messageId: '<message@test>',
      accepted: ['to@example.com'],
    })),
    close: vi.fn(),
  })),
}));

const createTransportMock = vi.mocked(createTransport);

function transportOptions(): Record<string, unknown> {
  const call = createTransportMock.mock.calls.at(-1);
  if (call === undefined) throw new Error('createTransport was not called');
  return call[0] as unknown as Record<string, unknown>;
}

describe('Mailer', () => {
  beforeEach(() => createTransportMock.mockClear());

  it('uses Mailpit without auth or TLS', () => {
    const mailer = new Mailer({
      host: 'localhost',
      port: 1025,
      from: 'no-reply@bkdash.local',
    });

    expect(mailer.from).toBe('no-reply@bkdash.local');
    expect(transportOptions()).toMatchObject({
      host: 'localhost',
      port: 1025,
      secure: false,
      tls: { rejectUnauthorized: true },
    });
    expect(transportOptions()).not.toHaveProperty('auth');
    expect(transportOptions()).not.toHaveProperty('requireTLS');
  });

  it('uses SMTP AUTH and mandatory STARTTLS on the Gmail submission port', () => {
    new Mailer({
      host: 'smtp.gmail.com',
      port: 587,
      from: 'notifications@example.com',
      user: 'notifications@example.com',
      password: 'app-password',
    });

    expect(transportOptions()).toMatchObject({
      host: 'smtp.gmail.com',
      port: 587,
      secure: false,
      auth: { user: 'notifications@example.com', pass: 'app-password' },
      requireTLS: true,
      tls: { rejectUnauthorized: true },
    });
  });

  it('uses implicit TLS without STARTTLS on port 465', () => {
    new Mailer({
      host: 'smtp.gmail.com',
      port: 465,
      from: 'notifications@example.com',
      user: 'notifications@example.com',
      password: 'app-password',
      secure: true,
    });

    expect(transportOptions()).toMatchObject({
      secure: true,
      auth: { user: 'notifications@example.com', pass: 'app-password' },
    });
    expect(transportOptions()).not.toHaveProperty('requireTLS');
  });

  it('sends the rendered message and reports the provider id', async () => {
    const mailer = new Mailer({
      host: 'localhost',
      port: 1025,
      from: 'no-reply@bkdash.local',
    });

    await expect(
      mailer.send({
        to: 'to@example.com',
        subject: 'Subject',
        html: '<p>Body</p>',
        text: 'Body',
      }),
    ).resolves.toEqual({
      providerMessageId: '<message@test>',
      accepted: ['to@example.com'],
    });
  });
});
