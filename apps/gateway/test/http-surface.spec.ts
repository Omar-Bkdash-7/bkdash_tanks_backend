import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  type INestApplication,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Request } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AllExceptionsFilter, createLogger } from '@bkdash/common';
import { configureGatewayApp, type GatewayHttpOptions } from '../src/gateway.setup.js';

/** Probe routes that stand in for the two uploads and one ordinary POST. */
@Controller()
class HttpSurfaceProbeController {
  @Post('items/images')
  @HttpCode(HttpStatus.CREATED)
  itemImage(@Body() body: { data?: string }): { bytes: number } {
    return { bytes: body.data?.length ?? 0 };
  }

  @Post('categories/images')
  @HttpCode(HttpStatus.CREATED)
  categoryImage(@Body() body: { data?: string }): { bytes: number } {
    return { bytes: body.data?.length ?? 0 };
  }

  @Post('probe')
  @HttpCode(HttpStatus.CREATED)
  probe(@Body() body: { data?: string }): { bytes: number } {
    return { bytes: body.data?.length ?? 0 };
  }

  @Get('probe/ip')
  ip(@Req() req: Request): { ip: string | undefined } {
    return { ip: req.ip };
  }
}

const logger = createLogger({ level: 'silent' });

async function buildApp(
  options: GatewayHttpOptions = {},
  cors: { enabled: boolean; origins: string[] } = {
    enabled: false,
    origins: [],
  },
): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    controllers: [HttpSurfaceProbeController],
  }).compile();
  // Same parser wiring as main.ts: Nest's default parsers stay off so the
  // limits under test are exactly the ones configureGatewayApp registers.
  const app = moduleRef.createNestApplication({ bodyParser: false });
  app.useGlobalFilters(new AllExceptionsFilter(logger));
  configureGatewayApp(app, cors, options);
  await app.init();
  return app;
}

describe('gateway HTTP surface (unit): proxy trust and body limits', () => {
  let directApp: INestApplication;
  let proxiedApp: INestApplication;

  beforeAll(async () => {
    directApp = await buildApp();
    proxiedApp = await buildApp(
      { trustProxyHops: 1 },
      { enabled: true, origins: ['https://client.example'] },
    );
  });

  afterAll(async () => {
    await proxiedApp?.close();
    await directApp?.close();
  });

  it('accepts a full-size image payload only on the two image-upload routes', async () => {
    // 7,000,000 characters covers the 5 MiB image limit as base64 (~6.7 MB);
    // the old global 8 MB parser accepted this on every route.
    const large = { data: 'a'.repeat(7_000_000) };

    for (const route of ['/v1/items/images', '/v1/categories/images']) {
      const uploaded = await request(proxiedApp.getHttpServer())
        .post(route)
        .send(large)
        .expect(201);
      expect(uploaded.body).toEqual({ bytes: 7_000_000 });
    }

    const rejected = await request(proxiedApp.getHttpServer())
      .post('/v1/probe')
      .set('Origin', 'https://client.example')
      .send(large);
    expect(rejected.status).toBe(413);
    // The parser error still passes through the global filter envelope and
    // carries the helmet and CORS headers applied before parsing.
    expect(rejected.headers['content-type']).toContain('application/json');
    expect(rejected.body).toMatchObject({ code: 'HTTP_413' });
    expect(rejected.body.correlationId).toEqual(expect.any(String));
    expect(rejected.headers['x-content-type-options']).toBe('nosniff');
    expect(rejected.headers['access-control-allow-origin']).toBe(
      'https://client.example',
    );
    expect(rejected.headers['x-powered-by']).toBeUndefined();
  });

  it('accepts an ordinary small body on non-upload routes', async () => {
    const response = await request(proxiedApp.getHttpServer())
      .post('/v1/probe')
      .send({ data: 'ok' })
      .expect(201);
    expect(response.body).toEqual({ bytes: 2 });
  });

  it('ignores X-Forwarded-For when no proxy hop is trusted (direct exposure)', async () => {
    const response = await request(directApp.getHttpServer())
      .get('/v1/probe/ip')
      .set('X-Forwarded-For', '203.0.113.10')
      .expect(200);
    expect(response.body.ip).toMatch(/127\.0\.0\.1|::1/);
    expect(response.body.ip).not.toBe('203.0.113.10');
  });

  it('resolves the client IP from one trusted proxy hop, ignoring a spoofed prefix', async () => {
    const response = await request(proxiedApp.getHttpServer())
      .get('/v1/probe/ip')
      .set('X-Forwarded-For', '198.51.100.5, 203.0.113.10')
      .expect(200);
    // With trust proxy = 1, Express takes the right-most entry (appended by
    // Envoy) and stops before the client-supplied prefix.
    expect(response.body.ip).toBe('203.0.113.10');
  });

  it('falls back to the socket address when the trusted proxy sends no header', async () => {
    const response = await request(proxiedApp.getHttpServer()).get('/v1/probe/ip').expect(200);
    expect(response.body.ip).toMatch(/127\.0\.0\.1|::1/);
  });
});
