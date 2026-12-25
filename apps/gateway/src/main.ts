import { NestFactory } from '@nestjs/core';
import {
  AllExceptionsFilter,
  createLogger,
  loadConfig,
  PinoLoggerService,
} from '@bkdash/common';
import { AppModule } from './app.module.js';
import { loadGatewayAuthConfig } from './auth/gateway-auth.config.js';
import { loadGatewayRuntimeConfig } from './gateway-runtime.config.js';
import { configureGatewayApp } from './gateway.setup.js';

async function bootstrap(): Promise<void> {
  // Fail fast BEFORE booting Nest: invalid environment never starts the app.
  const config = loadConfig();
  const auth = loadGatewayAuthConfig();
  const runtime = loadGatewayRuntimeConfig();
  const logger = createLogger({ level: config.logLevel });

  const app = await NestFactory.create(
    AppModule.forRoot({ config, logger, auth, runtime }),
    // configureGatewayApp registers the route-scoped image-upload parser and
    // the small default parsers; Nest's default JSON parser (100 kB) would
    // otherwise also be mounted ahead of them.
    { logger: new PinoLoggerService(logger), bodyParser: false },
  );
  app.useGlobalFilters(new AllExceptionsFilter(logger));
  // Clean shutdown cancels the revocation consumer and closes the broker
  // and Redis connections (SessionRevocationRunner.onApplicationShutdown).
  app.enableShutdownHooks();
  configureGatewayApp(app, auth.cors, {
    trustProxyHops: runtime.trustProxyHops,
  });
  await app.listen(config.port);
}

await bootstrap();
