import 'reflect-metadata';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { loadConfig } from './config.js';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const app = await NestFactory.create(AppModule, { cors: true });

  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.setGlobalPrefix('api');

  await app.listen(config.port);

  const logger = new Logger('bootstrap');
  logger.log(`API em http://localhost:${config.port}/api`);
  logger.log(`provedores: ${JSON.stringify(config.providers)}`);
  if (config.authDevMode) {
    logger.warn('AUTH_DEV_MODE ligado — emissão de sessão sem MFA habilitada');
  }
}

void bootstrap();
