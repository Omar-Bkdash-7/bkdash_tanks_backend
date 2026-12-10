import { NestFactory } from '@nestjs/core';
import { AllExceptionsFilter, createLogger, loadConfig, PinoLoggerService } from '@bkdash/common';
import { loadFirebaseConfig } from '@bkdash/firebase';
import { AppModule } from './app.module.js';
import { loadNotificationConfig } from './config/notification.config.js';

async function bootstrap(): Promise<void> {
  // Fail fast BEFORE booting Nest: invalid environment never starts the app.
  const config = loadConfig();
  const notification = loadNotificationConfig();
  const firebase = loadFirebaseConfig();
  const logger = createLogger({ level: config.logLevel });
  if (notification.smtpCredentialsIncomplete) {
    logger.warn(
      'NOTIFICATION_SMTP_USER and NOTIFICATION_SMTP_PASSWORD must be set together; using Mailpit',
    );
  }
  logger.info(
    {
      smtpMode: notification.smtpMode,
      smtpHost: notification.smtpHost,
      smtpPort: notification.smtpPort,
    },
    'notification.smtp_transport',
  );

  const app = await NestFactory.create(
    AppModule.forRoot({
      config,
      logger,
      notification,
      rabbitUrl: notification.rabbitUrl,
      ...(firebase === undefined ? {} : { firebase }),
    }),
    { logger: new PinoLoggerService(logger) },
  );
  app.useGlobalFilters(new AllExceptionsFilter(logger));
  await app.listen(config.port);
  // Shutdown must stop the OTP consumer cleanly (OtpCommandRunner hook).
  app.enableShutdownHooks();
}

await bootstrap();
