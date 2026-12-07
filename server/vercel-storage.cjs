const { readFileSync } = require("node:fs");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { Pool } = require("pg");

const files = {
  workspace: "team-connect.sqlite",
  access_requests: "access-requests.sqlite",
  feedback: "feedback.sqlite"
};
const limitGroups = ["login", "access", "feedback"];

function createPostgresPool(connectionString) {
  if (!connectionString) throw new Error("Team Connect needs a Supabase Postgres connection URL.");
  const endpoint = new URL(connectionString);
  if (!["postgres:", "postgresql:"].includes(endpoint.protocol)) throw new Error("Invalid Postgres connection URL.");
  // Require and verify TLS even if the integration URL requests a weaker mode.
  for (const key of ["sslmode", "ssl", "uselibpqcompat"]) endpoint.searchParams.delete(key);
  const usesSupabase = endpoint.hostname.endsWith(".supabase.co") || endpoint.hostname.endsWith(".pooler.supabase.com");
  const ca = usesSupabase ? readFileSync(join(__dirname, "../deploy/supabase/prod-ca-2021.crt")) : undefined;
  const pool = new Pool({
    connectionString: endpoint.href,
    ssl: { ca, rejectUnauthorized: true },
    max: 2,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 10000
  });
  pool.on("error", error => console.error("Team Connect lost an idle PostgreSQL connection:", error.code ?? error.name));
  return pool;
}

async function readOptional(path) {
  try {
    return await readFile(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

async function withDatabaseFiles(pool, writable, run) {
  const db = await pool.connect();
  let dir;
  let failedRollback;
  try {
    await db.query("BEGIN");
    await db.query("SET LOCAL lock_timeout = '5s'");
    const { rows: [state] } = await db.query(
      "SELECT workspace, access_requests, feedback, rate_limits FROM team_connect_storage.state WHERE id = 1"
        + (writable ? " FOR UPDATE" : "")
    );
    if (!state) throw new Error("Initialize the Team Connect storage schema in Supabase.");

    dir = await mkdtemp(join(tmpdir(), "team-connect-"));
    const paths = Object.fromEntries(Object.entries(files).map(([key, file]) => [key, join(dir, file)]));
    await Promise.all(Object.keys(paths).map(key => {
      if (state[key]) return writeFile(paths[key], state[key], { mode: 0o600 });
    }));
    const rateLimits = Object.fromEntries(limitGroups.map(key => [key, new Map(state.rate_limits[key] ?? [])]));
    const result = await run(paths, rateLimits);

    if (writable && result.status < 500) {
      const databases = await Promise.all(Object.values(paths).map(readOptional));
      const now = Date.now();
      const limits = Object.fromEntries(limitGroups.map(key => [
        key, [...rateLimits[key]].filter(([, value]) => value.until > now)
      ]));
      await db.query(
        "UPDATE team_connect_storage.state SET workspace = $1, access_requests = $2, feedback = $3, rate_limits = $4 WHERE id = 1",
        [...databases, JSON.stringify(limits)]
      );
    }
    await db.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await db.query("ROLLBACK");
    } catch (rollbackError) {
      failedRollback = rollbackError;
    }
    throw error;
  } finally {
    db.release(failedRollback);
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {
      console.error("Team Connect could not remove temporary database files.");
    });
  }
}

module.exports = { createPostgresPool, withDatabaseFiles };
