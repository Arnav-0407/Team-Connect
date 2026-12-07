const { mkdtempSync, readFileSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const project = resolve(__dirname, "..");
const data = join(project, ".data");
const sources = [
  [resolve(process.env.TEAM_CONNECT_DB || join(data, "team-connect.sqlite")),
    ["accounts", "workspaces", "sessions", "direct_messages", "workspace_invitations", "records", "deleted_servers"]],
  [resolve(process.env.TEAM_CONNECT_ACCESS_DB || join(data, "access-requests.sqlite")),
    ["access_requests", "team_setup_requests"]],
  [resolve(process.env.TEAM_CONNECT_FEEDBACK_DB || join(data, "feedback.sqlite")), ["feedback"]]
];
const optionalTables = new Set(["team_setup_requests"]);
const identityTables = new Set(["team_setup_requests", "feedback"]);

function quoteIdentifier(name) {
  return '"' + name.replaceAll('"', '""') + '"';
}

function sqlValue(value) {
  if (value === null) return "NULL";
  if (typeof value === "bigint") return String(value);
  if (typeof value !== "string" || value.includes("\0")) {
    throw new Error("A source value cannot be represented in Postgres text.");
  }
  return "convert_from(decode('" + Buffer.from(value, "utf8").toString("hex") + "', 'hex'), 'UTF8')";
}

function exportDatabase(filename, tables, statements, counts) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000; BEGIN");
    const found = new Set(db.prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*'"
    ).all().map(({ name }) => name));
    for (const name of found) {
      if (!tables.includes(name)) throw new Error("Unexpected SQLite table: " + name);
    }

    for (const name of tables) {
      if (!found.has(name) && !optionalTables.has(name)) throw new Error("Missing SQLite table: " + name);
      const table = quoteIdentifier(name);
      let count = 0;
      if (found.has(name)) {
        const read = db.prepare("SELECT * FROM " + table);
        read.setReadBigInts(true);
        const columns = read.columns().map(({ name: column }) => quoteIdentifier(column));
        for (const row of read.iterate()) {
          const values = Object.values(row).map(sqlValue);
          statements.push(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${values.join(", ")});`);
          count += 1;
        }
      }
      if (identityTables.has(name)) {
        statements.push(`SELECT setval(pg_get_serial_sequence('${name}', 'id'), GREATEST(COALESCE(MAX(id), 0), 1), COALESCE(MAX(id), 0) >= 1) FROM ${table};`);
      }
      statements.push(`DO $$ BEGIN IF (SELECT count(*) FROM ${table}) <> ${count} THEN RAISE EXCEPTION 'Row count mismatch in ${name}'; END IF; END $$;`);
      counts.push([name, count]);
    }
  } finally {
    db.close();
  }
}

const schema = readFileSync(join(project, "deploy", "supabase", "sqlite-schema.sql"), "utf8");
const statements = ["BEGIN;", schema];
const counts = [];
for (const [filename, tables] of sources) exportDatabase(filename, tables, statements, counts);
statements.push("COMMIT;");

const destination = join(mkdtempSync(join(data, "supabase-migration-")), "import.sql");
writeFileSync(destination, statements.join("\n") + "\n", { mode: 0o600, flag: "wx" });
for (const [table, count] of counts) console.log(`${table}: ${count}`);
console.log("Private import file: " + destination);
