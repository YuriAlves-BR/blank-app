import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  Post,
  Req,
} from '@nestjs/common';
import { Database } from '@imob/db';
import { registry } from '@imob/core';
import { type AppConfig, loadConfig } from './config.js';
import {
  PORT_TOKENS,
  type IFiscalProvider,
  type IIndexProvider,
  type ILLMProvider,
  type IPaymentProvider,
  type ISignatureProvider,
  type IStatementParser,
} from './domain/ports/index.js';
import {
  FakeAntivirusScanner,
  FakeDocumentParser,
  FakeObjectStorage,
} from './infrastructure/providers/document-fakes.js';
import {
  FakeFiscalProvider,
  FakeIndexProvider,
  FakeLlmProvider,
  FakePaymentProvider,
  FakeSignatureProvider,
  FakeStatementParser,
} from './infrastructure/providers/fakes.js';
import {
  type RequestWithTenant,
  TenantMiddleware,
  hashToken,
  mintToken,
} from './infrastructure/http/tenant.js';
import { CalculationsController, CalculationsService } from './modules/calculations.controller.js';
import { PortfolioController, PortfolioService } from './modules/portfolio.controller.js';
import { ReadjustmentController, ReadjustmentService } from './modules/readjustment.service.js';
import { ContractsFsmController, ContractsService } from './modules/contracts.service.js';
import { DocumentsController, DocumentsService } from './modules/documents.service.js';
import { FinanceController, FinanceService } from './modules/finance.service.js';
import { IntelligenceController, IntelligenceService } from './modules/intelligence.service.js';
import {
  ReconciliationController,
  ReconciliationService,
} from './modules/reconciliation.service.js';
import { OperationsController, OperationsService } from './modules/operations.service.js';
import { TaxController, TaxService } from './modules/tax.service.js';
import { LifecycleController, LifecycleService } from './modules/lifecycle.service.js';
import { RegistryController, RegistryService } from './modules/registry.service.js';

const CONFIG = Symbol('AppConfig');

/**
 * §7.1: "indisponibilidade do provedor de LLM não impede nenhuma operação
 * central". O health expõe a capacidade de cada porta para que isso seja
 * observável, e não uma afirmação de documento.
 */
@Controller()
class HealthController {
  constructor(
    @Inject(PORT_TOKENS.index) private readonly index: IIndexProvider,
    @Inject(PORT_TOKENS.payment) private readonly payment: IPaymentProvider,
    @Inject(PORT_TOKENS.signature) private readonly signature: ISignatureProvider,
    @Inject(PORT_TOKENS.statement) private readonly statement: IStatementParser,
    @Inject(PORT_TOKENS.fiscal) private readonly fiscal: IFiscalProvider,
    @Inject(PORT_TOKENS.llm) private readonly llm: ILLMProvider,
    @Inject(Database) private readonly db: Database,
  ) {}

  @Get('health')
  async health(): Promise<unknown> {
    const ports = await Promise.all(
      [this.index, this.payment, this.signature, this.statement, this.fiscal, this.llm].map(
        async (p) => ({ name: p.name, ...(await p.capabilities()) }),
      ),
    );
    let database: 'up' | 'down' = 'up';
    try {
      await this.db.unsafeAdmin((tx) => tx.query('SELECT 1'));
    } catch {
      database = 'down';
    }
    return {
      status: database === 'up' ? 'ok' : 'degraded',
      database,
      ports,
      // A degradação de IA não degrada operação (§7.1) — declarado e verificável.
      coreOperationsDependOnLlm: false,
      formulaCatalog: registry.list().map((f) => `${f.key}@${f.version}`),
    };
  }
}

/**
 * Emissão de sessão para DESENVOLVIMENTO. Ligada apenas por `AUTH_DEV_MODE`, e
 * o boot recusa a combinação com `NODE_ENV=production` (config.ts).
 *
 * O fluxo real da §14.1 — senha Argon2id + TOTP — entra na Fase 0/1 do
 * roadmap revisado; este endpoint existe para que o front e os testes E2E
 * tenham sessão sem depender dele.
 */
@Controller('auth')
class DevAuthController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  @Post('dev-session')
  async devSession(@Body() body: { userId: string }): Promise<unknown> {
    if (!this.config.authDevMode) {
      throw new ForbiddenException('emissão de sessão de desenvolvimento desabilitada');
    }
    const token = mintToken();
    const row = await this.db.unsafeAdmin((tx) =>
      tx.one<{ session_id: string; organization_id: string }>(
        'SELECT * FROM app.issue_session($1, $2, now() + interval \'12 hours\', true, NULL, $3)',
        [body.userId, hashToken(token), 'dev-session'],
      ),
    );
    return { token, sessionId: row.session_id, organizationId: row.organization_id };
  }

  @Get('me')
  me(@Req() req: RequestWithTenant): unknown {
    return req.tenant ?? { authenticated: false };
  }
}

@Module({
  controllers: [
    HealthController,
    DevAuthController,
    CalculationsController,
    ReadjustmentController,
    PortfolioController,
    ContractsFsmController,
    DocumentsController,
    FinanceController,
    IntelligenceController,
    ReconciliationController,
    OperationsController,
    TaxController,
    LifecycleController,
    RegistryController,
  ],
  providers: [
    { provide: CONFIG, useFactory: () => loadConfig() },
    {
      provide: Database,
      useFactory: (config: AppConfig) => new Database({ connectionString: config.databaseUrl }),
      inject: [CONFIG],
    },
    // Seleção de implementação POR CONFIGURAÇÃO (§1.6). Nenhum `if` de provedor
    // aparece em código de negócio; a fábrica é o único lugar que conhece nomes.
    {
      provide: PORT_TOKENS.index,
      useFactory: (c: AppConfig) => selectProvider(c.providers.index, () => new FakeIndexProvider()),
      inject: [CONFIG],
    },
    {
      provide: PORT_TOKENS.payment,
      useFactory: (c: AppConfig) =>
        selectProvider(c.providers.payment, () => new FakePaymentProvider()),
      inject: [CONFIG],
    },
    {
      provide: PORT_TOKENS.signature,
      useFactory: (c: AppConfig) =>
        selectProvider(c.providers.signature, () => new FakeSignatureProvider()),
      inject: [CONFIG],
    },
    {
      provide: PORT_TOKENS.statement,
      useFactory: (c: AppConfig) =>
        selectProvider(c.providers.statement, () => new FakeStatementParser()),
      inject: [CONFIG],
    },
    {
      provide: PORT_TOKENS.fiscal,
      useFactory: (c: AppConfig) =>
        selectProvider(c.providers.fiscal, () => new FakeFiscalProvider()),
      inject: [CONFIG],
    },
    {
      provide: PORT_TOKENS.llm,
      useFactory: (c: AppConfig) => selectProvider(c.providers.llm, () => new FakeLlmProvider()),
      inject: [CONFIG],
    },
    {
      provide: PORT_TOKENS.storage,
      useFactory: (c: AppConfig) =>
        selectProvider(c.providers.storage, () => new FakeObjectStorage({ rootDir: c.storageDir })),
      inject: [CONFIG],
    },
    {
      provide: PORT_TOKENS.antivirus,
      useFactory: (c: AppConfig) =>
        selectProvider(c.providers.antivirus, () => new FakeAntivirusScanner()),
      inject: [CONFIG],
    },
    {
      provide: PORT_TOKENS.documentParser,
      useFactory: (c: AppConfig) =>
        selectProvider(c.providers.documentParser, () => new FakeDocumentParser()),
      inject: [CONFIG],
    },
    CalculationsService,
    ReadjustmentService,
    PortfolioService,
    ContractsService,
    DocumentsService,
    FinanceService,
    IntelligenceService,
    ReconciliationService,
    OperationsService,
    TaxService,
    LifecycleService,
    RegistryService,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(TenantMiddleware).forRoutes('*');
  }
}

function selectProvider<T>(name: string, fake: () => T): T {
  if (name === 'fake') return fake();
  // Adaptadores reais entram aqui conforme as fases 4 a 11 do roadmap revisado.
  // Falhar no boot é melhor que subir com um provedor silenciosamente ausente.
  throw new Error(
    `provedor "${name}" não implementado. Implementações reais são adicionadas por fase; ` +
      `use "fake" em desenvolvimento e teste (ADR-0006).`,
  );
}
