import {
  nodePostgresConnectionOptions,
  nodePostgresSslOption,
  postgresJsSslOption,
  type DatabaseSslMode,
} from "@primoria/contracts/database-ssl";

export type { DatabaseSslMode };

/** `ssl` option for postgres.js clients (DATABASE_SSL + DATABASE_SSL_CA). */
export function getDatabaseSsl() {
  return postgresJsSslOption();
}

/** `ssl` option for node-postgres clients (DATABASE_SSL + DATABASE_SSL_CA). */
export function getNodePostgresSsl() {
  return nodePostgresSslOption();
}

/** node-postgres connection options with URL SSL parameters reconciled. */
export function getNodePostgresConnectionOptions(databaseUrl: string) {
  return nodePostgresConnectionOptions(databaseUrl);
}
