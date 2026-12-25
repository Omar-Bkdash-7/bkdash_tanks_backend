import { describe, it, expect } from 'vitest';
import { loadGatewayRuntimeConfig } from './gateway-runtime.config.js';

describe('loadGatewayRuntimeConfig (M1.8)', () => {
  it('parses nothing into the secure defaults', () => {
    const config = loadGatewayRuntimeConfig({});

    // Brokerless by default (bare boots are legitimate).
    expect(config.rabbitUrl).toBeUndefined();
    // Direct exposure by default: an unconfigured deployment must not trust
    // a client-supplied X-Forwarded-For header.
    expect(config.trustProxyHops).toBe(0);
    // Rule 4's upper bound: the revocation keys outlive any token.
    expect(config.accessTokenTtlSeconds).toBe(900);
    // Rule 1: the default matches auth's own default, one number.
    expect(config.otpResendIntervalSeconds).toBe(60);
    expect(config.rateLimit).toEqual({
      ipLimit: 120,
      userLimit: 60,
      windowSeconds: 60,
      otpLimit: 10,
      otpWindowSeconds: 60,
      imageUploadLimit: 10,
      imageUploadWindowSeconds: 60,
    });
  });

  it('parses the full environment, including the broker', () => {
    const config = loadGatewayRuntimeConfig({
      GATEWAY_RABBITMQ_URL: 'amqp://gateway:pw@rabbit:5672',
      GATEWAY_TRUST_PROXY_HOPS: '1',
      GATEWAY_ACCESS_TOKEN_TTL_SECONDS: '600',
      GATEWAY_RATE_LIMIT_IP: '200',
      GATEWAY_RATE_LIMIT_USER: '100',
      GATEWAY_RATE_LIMIT_WINDOW_SECONDS: '30',
      GATEWAY_RATE_LIMIT_OTP: '5',
      GATEWAY_RATE_LIMIT_OTP_WINDOW_SECONDS: '120',
      GATEWAY_RATE_LIMIT_IMAGE_UPLOAD: '4',
      GATEWAY_RATE_LIMIT_IMAGE_UPLOAD_WINDOW_SECONDS: '300',
      AUTH_OTP_RESEND_INTERVAL_SECONDS: '45',
    });

    expect(config.rabbitUrl).toBe('amqp://gateway:pw@rabbit:5672');
    expect(config.trustProxyHops).toBe(1);
    expect(config.accessTokenTtlSeconds).toBe(600);
    expect(config.otpResendIntervalSeconds).toBe(45);
    expect(config.rateLimit).toEqual({
      ipLimit: 200,
      userLimit: 100,
      windowSeconds: 30,
      otpLimit: 5,
      otpWindowSeconds: 120,
      imageUploadLimit: 4,
      imageUploadWindowSeconds: 300,
    });
  });

  it('fails fast naming every offending variable', () => {
    expect(() =>
      loadGatewayRuntimeConfig({ GATEWAY_RATE_LIMIT_IP: '-1' }),
    ).toThrow(/GATEWAY_RATE_LIMIT_IP/);
    expect(() =>
      loadGatewayRuntimeConfig({ GATEWAY_ACCESS_TOKEN_TTL_SECONDS: '3' }),
    ).toThrow(/GATEWAY_ACCESS_TOKEN_TTL_SECONDS/);
    expect(() =>
      loadGatewayRuntimeConfig({ GATEWAY_RATE_LIMIT_WINDOW_SECONDS: 'huge' }),
    ).toThrow(/GATEWAY_RATE_LIMIT_WINDOW_SECONDS/);
    expect(() =>
      loadGatewayRuntimeConfig({ GATEWAY_RATE_LIMIT_IMAGE_UPLOAD: '0' }),
    ).toThrow(/GATEWAY_RATE_LIMIT_IMAGE_UPLOAD/);
    expect(() =>
      loadGatewayRuntimeConfig({
        GATEWAY_RATE_LIMIT_IMAGE_UPLOAD_WINDOW_SECONDS: '0',
      }),
    ).toThrow(/GATEWAY_RATE_LIMIT_IMAGE_UPLOAD_WINDOW_SECONDS/);
    // A cooldown of zero would tell every client to resend at once.
    expect(() =>
      loadGatewayRuntimeConfig({ AUTH_OTP_RESEND_INTERVAL_SECONDS: '0' }),
    ).toThrow(/AUTH_OTP_RESEND_INTERVAL_SECONDS/);
    // An empty broker URL is garbage, not "absent".
    expect(() =>
      loadGatewayRuntimeConfig({ GATEWAY_RABBITMQ_URL: '   ' }),
    ).toThrow(/GATEWAY_RABBITMQ_URL/);
    // Negative or fractional hop counts are not valid proxy configurations.
    expect(() =>
      loadGatewayRuntimeConfig({ GATEWAY_TRUST_PROXY_HOPS: '-1' }),
    ).toThrow(/GATEWAY_TRUST_PROXY_HOPS/);
    expect(() =>
      loadGatewayRuntimeConfig({ GATEWAY_TRUST_PROXY_HOPS: '1.5' }),
    ).toThrow(/GATEWAY_TRUST_PROXY_HOPS/);
  });
});
