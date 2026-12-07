const { mkdirSync, openSync, closeSync } = require("node:fs");
const { dirname } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { AppError } = require("./database.cjs");

const sources = new Set(["direct", "navigation", "hero", "features", "pilot", "workspace"]);
const emailPattern = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const messages = {
  received: "Request received. We’ll follow up at the email you provided.",
  "team-received": "Team setup request received. We’ll follow up with the owner.",
  invalid: "Enter a valid work email address.",
  "team-invalid": "Check the company name and email addresses, then try again.",
  "team-role-conflict": "The admin email can’t also be listed as an employee.",
  busy: "Too many requests. Wait a minute and try again.",
  error: "We couldn’t send your request. Please try again."
};
const escapeHtml = value => value.replace(/[&<>"']/g, char => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]
));

function landingConfig(env) {
  const { TEAM_CONNECT_LANDING_URL: url, TEAM_CONNECT_CONTACT_EMAIL: contact } = env;
  if (url) {
    let parsed;
    try { parsed = new URL(url); } catch {}
    if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash || !parsed.pathname.endsWith("/")) {
      throw new Error("TEAM_CONNECT_LANDING_URL must be the full HTTPS landing page URL with a trailing slash.");
    }
  }
  if (contact && (contact.length > 254 || !emailPattern.test(contact))) {
    throw new Error("TEAM_CONNECT_CONTACT_EMAIL must be a valid email address.");
  }
  return { url, contact };
}

function renderLanding(html, { url, contact, privacyDocuments, status }) {
  if (url) {
    const canonical = escapeHtml(url);
    html = html.replace("</head>", `  <link rel="canonical" href="${canonical}">\n  <meta property="og:url" content="${canonical}">\n</head>`);
  }
  if (contact) {
    const address = encodeURIComponent(contact).replace("%40", "@");
    html = html.replace("<!-- footer-contact-email -->", () => `<a href="mailto:${escapeHtml(address)}">${escapeHtml(contact)}</a>`);
  }
  if (privacyDocuments?.privacy) {
    const privacy = escapeHtml(privacyDocuments.privacy);
    html = html.replace('id="privacy-link" href="/privacy/"', () => `id="privacy-link" href="${privacy}"`);
  }
  if (privacyDocuments?.terms) {
    html = html.replace('id="terms-link" href="/terms/"', () => `id="terms-link" href="${escapeHtml(privacyDocuments.terms)}"`);
  }
  if (Object.hasOwn(messages, status)) {
    const marker = ["received", "team-received"].includes(status) ? 'id="form-success" role="status"' : 'id="form-error" role="alert"';
    html = html.replace(`${marker} hidden></p>`, `${marker}>${escapeHtml(messages[status])}</p>`);
  }
  return html;
}

function openLandingDatabase(filename, schema) {
  if (filename !== ":memory:") {
    mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    closeSync(openSync(filename, "a", 0o600));
  }
  const db = new DatabaseSync(filename);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec(schema);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

function createAccessRequests(filename, attempts = new Map(), clientAddress = request => request.socket.remoteAddress) {
  let db;

  function storage() {
    db ??= openLandingDatabase(filename, `
      CREATE TABLE IF NOT EXISTS access_requests (
        email TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        requested_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS team_setup_requests (
        id INTEGER PRIMARY KEY,
        team_name TEXT NOT NULL,
        admin_email TEXT NOT NULL,
        employee_emails TEXT NOT NULL,
        source TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        UNIQUE (team_name, admin_email, employee_emails)
      ) STRICT;
    `);
    return db;
  }

  function save(email, source) {
    storage().prepare(`
      INSERT INTO access_requests (email, source, requested_at) VALUES (?, ?, ?)
      ON CONFLICT(email) DO NOTHING
    `).run(email, source, new Date().toISOString());
  }

  async function submit(request, origin) {
    if (request.method !== "POST") throw new AppError(405, "Use POST to request access.");
    const expected = origin || "http://" + request.headers.host;
    if ((request.headers.origin && request.headers.origin !== expected) || request.headers["sec-fetch-site"] === "cross-site") {
      throw new AppError(403, "Send your request from the Team Connect landing page.");
    }

    const type = request.headers["content-type"]?.split(";")[0];
    const nativeForm = type === "application/x-www-form-urlencoded";
    if (!nativeForm && type !== "application/json") throw new AppError(415, "Unsupported form format.");

    const now = Date.now();
    for (const [ip, attempt] of attempts) if (attempt.until <= now) attempts.delete(ip);
    const ip = clientAddress(request);
    const attempt = attempts.get(ip) ?? { count: 0, until: now + 60000 };
    attempt.count += 1;
    attempts.set(ip, attempt);
    if (attempt.count > 20) return { nativeForm, status: 429, state: "busy" };

    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 24000) throw new AppError(413, "This request is too large.");
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    let fields;
    try {
      fields = nativeForm ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw);
    } catch {
      return { nativeForm, status: 400, state: "invalid" };
    }
    const email = typeof fields?.email === "string" ? fields.email.trim().toLowerCase() : "";
    const teamRequest = fields?.intent === "create-team";
    if (email.length > 254 || !emailPattern.test(email)) {
      return { nativeForm, status: 400, state: teamRequest ? "team-invalid" : "invalid" };
    }

    const source = sources.has(fields.source) ? fields.source : "direct";
    const teamName = typeof fields.teamName === "string" ? fields.teamName.trim() : "";
    const employees = typeof fields.employees === "string"
      ? [...new Set(fields.employees.split(/[,\r\n]+/).map(value => value.trim().toLowerCase()).filter(Boolean))].sort()
      : [];
    if (teamRequest) {
      if (!teamName || teamName.length > 80 || (fields.employees != null && typeof fields.employees !== "string") ||
          employees.length > 20 || employees.some(value => value.length > 254 || !emailPattern.test(value))) {
        return { nativeForm, status: 400, state: "team-invalid" };
      }
      if (employees.includes(email)) return { nativeForm, status: 400, state: "team-role-conflict" };
    }

    try {
      if (teamRequest) {
        storage().prepare(`
          INSERT INTO team_setup_requests (team_name, admin_email, employee_emails, source, requested_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(team_name, admin_email, employee_emails) DO NOTHING
        `).run(teamName, email, JSON.stringify(employees), source, new Date().toISOString());
      } else {
        save(email, source);
      }
    } catch (error) {
      console.error("Team Connect access request storage failed", error);
      return { nativeForm, status: 503, state: "error" };
    }
    return { nativeForm, status: 200, state: teamRequest ? "team-received" : "received" };
  }

  return { submit, close: () => db?.close() };
}

module.exports = { createAccessRequests, escapeHtml, landingConfig, openLandingDatabase, renderLanding, messages };
