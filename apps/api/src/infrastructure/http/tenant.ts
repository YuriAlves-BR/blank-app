import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable, UnauthorizedException, type NestMiddleware } from '@nestjs/common';
import { Database, type TenantContext } from '@imob/db';
import type { NextFunction, Request, Response } from 'express';

/**
 * Resolução de identidade e contexto de tenant (§3.1, §3.3.7).
 *
 * Sessão server-side OPACA: o token vive no cliente, mas o banco guarda apenas
 * o sha256 dele. Vazamento da tabela de sessões não permite personificar
 * ninguém, e a revogação é imediata (um UPDATE), sem a janela de um JWT de
 * longa vida.
 */

export interface RequestWithTenant extends Request {
  tenant?: TenantContext & { sessionId: string; mfaSatisfied: boolean };
}

export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

export function mintToken(): string {
  return randomBytes(32).toString('base64url');
}

@Injectable()
export class TenantMiddleware implements NestMiddleware {
  constructor(@Inject(Database) private readonly db: Database) {}

  async use(req: RequestWithTenant, _res: Response, next: NextFunction): Promise<void> {
    const header = req.header('authorization');
    if (!header?.startsWith('Bearer ')) {
      // Rotas públicas decidem por si; aqui apenas não há contexto, e a RLS
      // garante que a ausência de contexto veja vazio, não tudo (§3.3.7).
      next();
      return;
    }

    const token = header.slice('Bearer '.length).trim();
    // A busca roda sem contexto de tenant porque é ela que o produz. O único
    // caminho é `app.resolve_session` (migration 0009): função SECURITY DEFINER
    // de superfície mínima, que devolve no máximo uma linha e exige que o
    // chamador já possua o token. Não existe SELECT livre sobre `app.session`
    // fora de um contexto de organização.
    const session = await this.db.unsafeAdmin((tx) =>
      tx.maybeOne<{
        session_id: string;
        organization_id: string;
        user_id: string;
        mfa_satisfied: boolean;
      }>('SELECT * FROM app.resolve_session($1)', [hashToken(token)]),
    );

    if (!session) throw new UnauthorizedException('sessão inválida ou expirada');

    req.tenant = {
      organizationId: session.organization_id,
      userId: session.user_id,
      actorKind: 'user',
      requestId: req.header('x-request-id') ?? null,
      sessionId: session.session_id,
      mfaSatisfied: session.mfa_satisfied,
    };
    next();
  }
}

export function requireTenant(req: RequestWithTenant): TenantContext {
  if (!req.tenant) throw new UnauthorizedException('autenticação exigida');
  return req.tenant;
}
