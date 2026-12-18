import { readFileSync } from "node:fs";

// One place that turns DATABASE_SSL / DATABASE_SSL_CA into driver options for
// both postgres.js (web, agent run store, course store) and node-postgres (KG
// search pool, LangGraph checkpointer). Serverless hosts cannot rely on
// NODE_EXTRA_CA_CERTS (it is read once at process start from a file path), so
// the CA is passed to the TLS socket directly.
//
//   DATABASE_SSL        false | true | require | allow | prefer | verify-full
//   DATABASE_SSL_CA     PEM text (literal "\n" escapes accepted) or base64 PEM
//   DATABASE_SSL_CA_FILE path to a PEM file (local tools)

const SSL_DISABLED_VALUES = new Set(["0", "false", "disable", "disabled", "off", "none", "no"]);
const SSL_REQUIRED_VALUES = new Set(["1", "true", "enable", "enabled", "on", "yes", "require", "required"]);
const SSL_PASSTHROUGH_MODES = new Set(["allow", "prefer", "verify-full"]);
const PEM_MARKER = "-----BEGIN CERTIFICATE-----";
const URL_SSL_PARAMS = ["sslmode", "sslrootcert", "sslcert", "sslkey", "ssl", "uselibpqcompat"];

/** @param {NodeJS.ProcessEnv} [env] */
export function resolveDatabaseSslMode(env = process.env) {
  const configured = env.DATABASE_SSL?.trim().toLowerCase();
  if (!configured) return undefined;
  if (SSL_DISABLED_VALUES.has(configured)) return false;
  if (SSL_REQUIRED_VALUES.has(configured)) return "require";
  if (SSL_PASSTHROUGH_MODES.has(configured)) return /** @type {"allow" | "prefer" | "verify-full"} */ (configured);
  throw new Error("DATABASE_SSL must be one of: false, true, require, allow, prefer, verify-full.");
}

/** @param {string} raw */
function normalizePem(raw) {
  const trimmed = raw.trim();
  if (trimmed.includes(PEM_MARKER)) return trimmed.replace(/\\n/g, "\n");
  const decoded = Buffer.from(trimmed, "base64").toString("utf8").trim();
  if (decoded.includes(PEM_MARKER)) return decoded;
  throw new Error("DATABASE_SSL_CA must be a PEM certificate or base64-encoded PEM.");
}

/** @param {NodeJS.ProcessEnv} [env] */
export function resolveDatabaseSslCa(env = process.env) {
  const inline = env.DATABASE_SSL_CA?.trim();
  if (inline) return normalizePem(inline);
  const file = env.DATABASE_SSL_CA_FILE?.trim();
  if (file) return normalizePem(readFileSync(file, "utf8"));
  return undefined;
}

/**
 * `ssl` option for postgres.js. A CA only applies to verify-full; with no CA,
 * verify-full falls back to the runtime's trust store.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function postgresJsSslOption(env = process.env) {
  const mode = resolveDatabaseSslMode(env);
  if (mode !== "verify-full") return mode;
  const ca = resolveDatabaseSslCa(env);
  return ca ? { ca, rejectUnauthorized: true } : "verify-full";
}

/**
 * `ssl` option for node-postgres. `require`/`allow`/`prefer` encrypt without
 * verifying, matching postgres.js; verify-full verifies chain and hostname.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function nodePostgresSslOption(env = process.env) {
  const mode = resolveDatabaseSslMode(env);
  if (mode === undefined || mode === false) return mode;
  if (mode !== "verify-full") return { rejectUnauthorized: false };
  const ca = resolveDatabaseSslCa(env);
  return ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: true };
}

/**
 * Remove libpq SSL parameters from a connection URL. node-postgres lets URL
 * parameters override an explicit `ssl` option, so they must go whenever
 * DATABASE_SSL decides.
 * @param {string} databaseUrl
 */
export function stripUrlSslParams(databaseUrl) {
  let url;
  try {
    url = new URL(databaseUrl);
  } catch {
    return databaseUrl;
  }
  for (const key of URL_SSL_PARAMS) url.searchParams.delete(key);
  return url.toString();
}

/**
 * node-postgres pool/client options for a URL, with DATABASE_SSL applied.
 * @param {string} databaseUrl
 * @param {NodeJS.ProcessEnv} [env]
 */
export function nodePostgresConnectionOptions(databaseUrl, env = process.env) {
  const ssl = nodePostgresSslOption(env);
  if (ssl === undefined) return { connectionString: databaseUrl };
  return { connectionString: stripUrlSslParams(databaseUrl), ssl };
}
