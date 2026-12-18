export type DatabaseSslMode = false | "require" | "allow" | "prefer" | "verify-full";
export type TlsVerifyOptions = { ca?: string; rejectUnauthorized: boolean };

export function resolveDatabaseSslMode(env?: NodeJS.ProcessEnv): DatabaseSslMode | undefined;
export function resolveDatabaseSslCa(env?: NodeJS.ProcessEnv): string | undefined;
export function postgresJsSslOption(env?: NodeJS.ProcessEnv): DatabaseSslMode | { ca: string; rejectUnauthorized: true } | undefined;
export function nodePostgresSslOption(env?: NodeJS.ProcessEnv): false | TlsVerifyOptions | undefined;
export function stripUrlSslParams(databaseUrl: string): string;
export function nodePostgresConnectionOptions(
  databaseUrl: string,
  env?: NodeJS.ProcessEnv,
): { connectionString: string; ssl?: false | TlsVerifyOptions };
