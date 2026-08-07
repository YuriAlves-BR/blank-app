import 'reflect-metadata';
import { writeFileSync } from 'node:fs';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { loadRootEnv } from '@imob/core';
import { AppModule } from './app.module.js';
import { loadConfig } from './config.js';
import { buildOpenApiConfig } from './openapi.js';

async function bootstrap(): Promise<void> {
  loadRootEnv();
  const config = loadConfig();
  const app = await NestFactory.create(AppModule, { cors: true });

  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.setGlobalPrefix('api');

  // §1.4: nenhuma fase fecha sem documentação OpenAPI atualizada. Gerar a
  // partir do código, e não à mão, é o que impede a documentação de descrever
  // uma API que não existe mais.
  const openapi = SwaggerModule.createDocument(app, buildOpenApiConfig(new DocumentBuilder()));
  SwaggerModule.setup('api/docs', app, openapi, {
    jsonDocumentUrl: 'api/docs.json',
    swaggerOptions: { persistAuthorization: true },
  });

  // Em CI o processo apenas EXPORTA o contrato e sai: o arquivo versionado
  // torna a quebra de contrato visível no diff do PR, que é onde ela custa
  // menos para ser percebida.
  if (process.env.OPENAPI_OUT) {
    writeFileSync(process.env.OPENAPI_OUT, `${JSON.stringify(openapi, null, 2)}\n`);
    await app.close();
    return;
  }

  await app.listen(config.port);

  const logger = new Logger('bootstrap');
  logger.log(`API em http://localhost:${config.port}/api`);
  logger.log(`provedores: ${JSON.stringify(config.providers)}`);
  if (config.authDevMode) {
    logger.warn('AUTH_DEV_MODE ligado — emissão de sessão sem MFA habilitada');
  }
}

void bootstrap();
