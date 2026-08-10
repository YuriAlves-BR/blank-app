import { NextResponse } from 'next/server';
import { ApiError, api } from '@/lib/api';

/**
 * Proxy do navegador para a API.
 *
 * A sessão é **server-side opaca** (§3.1): o token nunca chega ao cliente. Sem
 * este intermediário, a única forma de um componente interativo chamar a API
 * seria embarcar o token no HTML — e um token no HTML é um token no histórico
 * do navegador, no cache do CDN e no relatório de erro de terceiros.
 *
 * O proxy repassa o caminho e o corpo, e devolve o status original. Ele NÃO
 * decide nada: autorização, RLS e alçadas continuam sendo do backend, que é
 * onde valem mesmo quando alguém chama a API diretamente.
 */

async function forward(
  request: Request,
  path: string[],
  method: 'GET' | 'POST',
): Promise<NextResponse> {
  const target = `/${path.join('/')}${new URL(request.url).search}`;
  try {
    const body = method === 'POST' ? await request.text() : undefined;
    const result = await api<unknown>(target, {
      method,
      ...(body ? { body } : {}),
    });
    return NextResponse.json(result ?? {});
  } catch (err) {
    if (err instanceof ApiError) {
      // O corpo do erro do backend é preservado: é ele que carrega o `code`, a
      // guarda que bloqueou e a lista de pendências que a tela precisa mostrar.
      return NextResponse.json(err.body ?? { message: err.message }, { status: err.status });
    }
    return NextResponse.json({ message: 'falha ao contatar a API' }, { status: 502 });
  }
}

export async function GET(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
): Promise<NextResponse> {
  const { path } = await context.params;
  return forward(request, path, 'GET');
}

export async function POST(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
): Promise<NextResponse> {
  const { path } = await context.params;
  return forward(request, path, 'POST');
}
