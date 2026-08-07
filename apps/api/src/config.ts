/**
 * Configuração por ambiente (§1.6: implementação de porta selecionada por
 * configuração, nunca por `if` no código de negócio).
 */
export interface AppConfig {
  readonly port: number;
  readonly databaseUrl: string;
  readonly semanticUrl: string;
  readonly providers: {
    readonly index: string;
    readonly payment: string;
    readonly signature: string;
    readonly statement: string;
    readonly fiscal: string;
    readonly llm: string;
    readonly storage: string;
    readonly antivirus: string;
    readonly documentParser: string;
  };
  readonly storageDir: string;
  /**
   * Modo de desenvolvimento para emissão de sessão sem MFA. Desligado por
   * padrão; ligá-lo em produção é defeito de configuração, e o boot avisa.
   */
  readonly authDevMode: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const authDevMode = env.AUTH_DEV_MODE === 'true';
  if (authDevMode && env.NODE_ENV === 'production') {
    throw new Error('AUTH_DEV_MODE não pode estar ligado em produção');
  }
  return {
    port: Number(env.PORT ?? 3333),
    databaseUrl: env.DATABASE_URL ?? 'postgres://app_rw:dev@127.0.0.1:5432/imob',
    semanticUrl: env.DATABASE_SEMANTIC_URL ?? 'postgres://app_ro_semantic:dev@127.0.0.1:5432/imob',
    providers: {
      index: env.PROVIDER_INDEX ?? 'fake',
      payment: env.PROVIDER_PAYMENT ?? 'fake',
      signature: env.PROVIDER_SIGNATURE ?? 'fake',
      statement: env.PROVIDER_STATEMENT ?? 'fake',
      fiscal: env.PROVIDER_FISCAL ?? 'fake',
      llm: env.PROVIDER_LLM ?? 'fake',
      storage: env.PROVIDER_STORAGE ?? 'fake',
      antivirus: env.PROVIDER_ANTIVIRUS ?? 'fake',
      documentParser: env.PROVIDER_DOCUMENTS ?? 'fake',
    },
    storageDir: env.STORAGE_DIR ?? '/tmp/imob-storage',
    authDevMode,
  };
}
