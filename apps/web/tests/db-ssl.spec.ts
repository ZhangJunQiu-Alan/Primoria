import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getDatabaseSsl, getNodePostgresConnectionOptions, getNodePostgresSsl } from "../src/lib/db/ssl";

const originalDatabaseSsl = process.env.DATABASE_SSL;
const originalCa = process.env.DATABASE_SSL_CA;
const originalCaFile = process.env.DATABASE_SSL_CA_FILE;
const CA_PATH = join(__dirname, "../../../docker/certs/supabase-prod-ca-2021.crt");
const CA_PEM = readFileSync(CA_PATH, "utf8").trim();

function restore(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function setDatabaseSsl(value: string | undefined) {
  if (value === undefined) {
    delete process.env.DATABASE_SSL;
  } else {
    process.env.DATABASE_SSL = value;
  }
}

afterEach(() => {
  setDatabaseSsl(originalDatabaseSsl);
  restore("DATABASE_SSL_CA", originalCa);
  restore("DATABASE_SSL_CA_FILE", originalCaFile);
});

describe("database SSL settings", () => {
  it("preserves the driver default when DATABASE_SSL is unset", () => {
    setDatabaseSsl(undefined);

    expect(getDatabaseSsl()).toBeUndefined();
    expect(getNodePostgresSsl()).toBeUndefined();
  });

  it("explicitly disables SSL with DATABASE_SSL=false", () => {
    setDatabaseSsl("false");

    expect(getDatabaseSsl()).toBe(false);
    expect(getNodePostgresSsl()).toBe(false);
  });

  it("enables required SSL with DATABASE_SSL=require", () => {
    setDatabaseSsl("require");

    expect(getDatabaseSsl()).toBe("require");
    expect(getNodePostgresSsl()).toEqual({ rejectUnauthorized: false });
  });

  it("verifies certificates with DATABASE_SSL=verify-full", () => {
    setDatabaseSsl("verify-full");
    delete process.env.DATABASE_SSL_CA;
    delete process.env.DATABASE_SSL_CA_FILE;

    expect(getDatabaseSsl()).toBe("verify-full");
    expect(getNodePostgresSsl()).toEqual({ rejectUnauthorized: true });
  });

  it("rejects invalid SSL modes", () => {
    setDatabaseSsl("invalid");

    expect(() => getDatabaseSsl()).toThrow(/DATABASE_SSL must be one of/);
  });

  it("pins the CA from DATABASE_SSL_CA for both drivers", () => {
    setDatabaseSsl("verify-full");
    process.env.DATABASE_SSL_CA = CA_PEM;

    expect(getDatabaseSsl()).toEqual({ ca: CA_PEM, rejectUnauthorized: true });
    expect(getNodePostgresSsl()).toEqual({ ca: CA_PEM, rejectUnauthorized: true });
  });

  it("accepts the CA with escaped newlines, base64, or from a file", () => {
    setDatabaseSsl("verify-full");
    process.env.DATABASE_SSL_CA = CA_PEM.replace(/\n/g, "\\n");
    expect(getDatabaseSsl()).toEqual({ ca: CA_PEM, rejectUnauthorized: true });

    process.env.DATABASE_SSL_CA = Buffer.from(CA_PEM).toString("base64");
    expect(getDatabaseSsl()).toEqual({ ca: CA_PEM, rejectUnauthorized: true });

    delete process.env.DATABASE_SSL_CA;
    process.env.DATABASE_SSL_CA_FILE = CA_PATH;
    expect(getDatabaseSsl()).toEqual({ ca: CA_PEM, rejectUnauthorized: true });
  });

  it("rejects a CA that is not a certificate", () => {
    setDatabaseSsl("verify-full");
    process.env.DATABASE_SSL_CA = "not a certificate";

    expect(() => getDatabaseSsl()).toThrow(/PEM certificate/);
  });

  it("ignores the CA outside verify-full", () => {
    setDatabaseSsl("require");
    process.env.DATABASE_SSL_CA = CA_PEM;

    expect(getDatabaseSsl()).toBe("require");
    expect(getNodePostgresSsl()).toEqual({ rejectUnauthorized: false });
  });

  it("strips URL SSL parameters so node-postgres honours DATABASE_SSL", () => {
    setDatabaseSsl("verify-full");
    process.env.DATABASE_SSL_CA = CA_PEM;
    const url = "postgresql://user:pass@db.example.com:6543/postgres?sslmode=verify-full&sslrootcert=/tmp/x.crt&application_name=web";

    const options = getNodePostgresConnectionOptions(url);
    expect(options.ssl).toEqual({ ca: CA_PEM, rejectUnauthorized: true });
    expect(options.connectionString).toBe("postgresql://user:pass@db.example.com:6543/postgres?application_name=web");
  });

  it("leaves the URL alone when DATABASE_SSL is unset", () => {
    setDatabaseSsl(undefined);
    const url = "postgresql://user:pass@db.example.com:6543/postgres?sslmode=verify-full";

    expect(getNodePostgresConnectionOptions(url)).toEqual({ connectionString: url });
  });
});
