/**
 * Conversão explícita de valor vindo do banco.
 *
 * Linhas de PostgreSQL chegam à aplicação como `unknown` por construção: o
 * driver não conhece o schema. Converter com `String(x)` funciona para escalar
 * e produz silenciosamente `"[object Object]"` para uma coluna `jsonb` que
 * alguém passou a preencher com objeto.
 *
 * "[object Object]" gravado num campo de versão de leiaute fiscal, ou exibido
 * como valor monetário, é o tipo de defeito que sobrevive a revisão de código
 * porque não quebra nada — até quebrar na conferência da declaração.
 */
export function asText(value: unknown, field = 'valor'): string {
  if (value === null || value === undefined) {
    throw new TypeError(`${field}: esperado escalar, recebido ${value === null ? 'null' : 'undefined'}`);
  }
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
    return value.toString();
  }
  if (value instanceof Date) return value.toISOString();
  throw new TypeError(
    `${field}: esperado escalar, recebido ${typeof value} — converter objeto para texto ` +
      'produziria "[object Object]" em vez de falhar.',
  );
}

/** Como `asText`, mas devolve o default em vez de lançar quando ausente. */
export function asTextOr(value: unknown, fallback: string, field = 'valor'): string {
  if (value === null || value === undefined) return fallback;
  return asText(value, field);
}

/**
 * Versão para EXIBIÇÃO: nunca lança, e serializa o que não for escalar.
 *
 * Usada onde interromper a renderização seria pior que mostrar o dado
 * malformado — uma fila inteira não pode sumir por causa de um campo. O objeto
 * aparece como JSON, e não como "[object Object]", porque o operador precisa
 * ver o que está armazenado para decidir o que fazer.
 */
export function stringifyUnknown(value: unknown, empty = ''): string {
  if (value === null || value === undefined) return empty;
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'bigint':
    case 'boolean':
      return value.toString();
    case 'symbol':
      return value.description ?? 'Symbol()';
    case 'function':
      return '[função]';
    default:
      return JSON.stringify(value) ?? empty;
  }
}
