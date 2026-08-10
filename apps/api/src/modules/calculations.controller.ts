import {
  Controller,
  Get,
  Inject,
  Injectable,
  NotFoundException,
  Param,
  Query,
  Req,
} from '@nestjs/common';
import { CalculationRepository, Database, type DerivationRibbon } from '@imob/db';
import { type RequestWithTenant, requireTenant } from '../infrastructure/http/tenant.js';

/**
 * A fita de derivação (§8.2, V-01).
 *
 * O endpoint LÊ a Calculation persistida; não recalcula nada. Recalcular na
 * leitura exibiria um número potencialmente diferente do que foi cobrado —
 * exatamente a falha que o produto existe para resolver.
 */
@Injectable()
export class CalculationsService {
  private readonly repo = new CalculationRepository();

  constructor(@Inject(Database) private readonly db: Database) {}

  async ribbon(req: RequestWithTenant, id: string): Promise<DerivationRibbon> {
    const tenant = requireTenant(req);
    const ribbon = await this.db.withTenant(tenant, (tx) => this.repo.ribbon(tx, id));
    if (!ribbon) throw new NotFoundException(`Calculation ${id} não encontrada`);
    return ribbon;
  }

  /** Todas as derivações de um assunto — a aba "Histórico" da entidade (§8.4). */
  async bySubject(
    req: RequestWithTenant,
    subjectType: string,
    subjectId: string,
  ): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT id, computed_at, formula_key, formula_version, output_cents, output_unit,
                competence, supersedes_id
           FROM app.calculation
          WHERE subject_type = $1 AND subject_id = $2
          ORDER BY computed_at DESC
          LIMIT 200`,
        [subjectType, subjectId],
      ),
    );
  }
}

@Controller('calculations')
export class CalculationsController {
  constructor(@Inject(CalculationsService) private readonly service: CalculationsService) {}

  @Get(':id')
  ribbon(@Req() req: RequestWithTenant, @Param('id') id: string): Promise<DerivationRibbon> {
    return this.service.ribbon(req, id);
  }

  @Get()
  bySubject(
    @Req() req: RequestWithTenant,
    @Query('subjectType') subjectType: string,
    @Query('subjectId') subjectId: string,
  ): Promise<unknown[]> {
    return this.service.bySubject(req, subjectType, subjectId);
  }
}
