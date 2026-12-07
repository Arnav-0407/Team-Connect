const { access, mkdtemp, readFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { backup, DatabaseSync } = require("node:sqlite");
const { createPostgresPool } = require("../server/vercel-storage.cjs");

const project = resolve(__dirname, "..");
const data = join(project, ".data");

async function snapshot(source, destination, required = false) {
  try {
    await access(source);
  } catch (error) {
    if (error.code === "ENOENT" && !required) return null;
    throw error;
  }
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const row = db.prepare("PRAGMA quick_check").get();
    if (row.quick_check !== "ok") throw new Error("SQLite integrity check failed.");
    await backup(db, destination);
    return await readFile(destination);
  } finally {
    db.close();
  }
}

async function main() {
  try { process.loadEnvFile(join(project, ".env")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const connection = process.env.TEAM_CONNECT_MIGRATION_DATABASE_URL;
  if (!connection) throw new Error("Set TEAM_CONNECT_MIGRATION_DATABASE_URL to the target Supabase connection URI.");
  const target = new URL(connection);
  const sourceRef = process.env.SUPABASE_URL && new URL(process.env.SUPABASE_URL).hostname.split(".")[0];
  if (sourceRef && target.hostname !== `db.${sourceRef}.supabase.co` &&
    !(target.hostname.endsWith(".pooler.supabase.com") && target.username.endsWith("." + sourceRef))) {
    throw new Error("The database URI must match the Supabase project in SUPABASE_URL.");
  }

  const directory = await mkdtemp(join(tmpdir(), "team-connect-migration-"));
  const pool = createPostgresPool(connection);
  try {
    const workspace = await snapshot(process.env.TEAM_CONNECT_DB || join(data, "team-connect.sqlite"), join(directory, "workspace"), true);
    const accessRequests = await snapshot(process.env.TEAM_CONNECT_ACCESS_DB || join(data, "access-requests.sqlite"), join(directory, "access"));
    const feedback = await snapshot(process.env.TEAM_CONNECT_FEEDBACK_DB || join(data, "feedback.sqlite"), join(directory, "feedback"));
    const result = await pool.query(
      `UPDATE team_connect_storage.state SET workspace = $1, access_requests = $2, feedback = $3
       WHERE id = 1 AND workspace IS NULL AND access_requests IS NULL AND feedback IS NULL`,
      [workspace, accessRequests, feedback]
    );
    if (result.rowCount !== 1) throw new Error("Initialize the storage schema first, or the destination already contains data.");
    console.log("Imported workspace, access requests, and feedback into Supabase. Missing optional files will start empty.");
  } finally {
    await pool.end();
    await rm(directory, { recursive: true, force: true });
  }
}

main().catch(error => {
  const safeMessage = error.code ? "Database import failed (" + error.code + ")." : error.message;
  console.error(safeMessage);
  process.exitCode = 1;
});
