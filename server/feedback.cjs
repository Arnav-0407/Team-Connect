const { AppError } = require("./database.cjs");
const { escapeHtml, openLandingDatabase } = require("./landing.cjs");

const messages = {
  posted: "Your feedback has been posted.",
  invalid: "Enter feedback of up to 600 characters and a display name of up to 60 characters.",
  rating: "Choose a rating from 1 to 5 stars.",
  busy: "Too many submissions. Wait a minute and try again.",
  error: "Feedback couldn’t be posted. Try again in a moment."
};
const dateFormat = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" });

function createFeedback(filename, attempts = new Map(), clientAddress = request => request.socket.remoteAddress) {
  let db;

  function storage() {
    if (db) return db;
    const connection = openLandingDatabase(filename, `
      CREATE TABLE IF NOT EXISTS feedback (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        message TEXT NOT NULL,
        posted_at TEXT NOT NULL,
        rating INTEGER CHECK (rating BETWEEN 1 AND 5)
      ) STRICT;
    `);
    try {
      connection.exec("BEGIN IMMEDIATE");
      if (!connection.prepare("SELECT 1 FROM pragma_table_info('feedback') WHERE name = 'rating'").get()) {
        connection.exec("ALTER TABLE feedback ADD COLUMN rating INTEGER CHECK (rating BETWEEN 1 AND 5)");
      }
      connection.exec("COMMIT");
    } catch (error) {
      connection.close();
      throw error;
    }
    db = connection;
    return db;
  }

  function recent() {
    try {
      return storage().prepare("SELECT name, message, posted_at, rating FROM feedback ORDER BY id DESC LIMIT 5").all();
    } catch (error) {
      console.error("Team Connect feedback could not be loaded", error);
      return null;
    }
  }

  async function post(request, origin) {
    if (request.method !== "POST") throw new AppError(405, "Use POST to share feedback.");
    const expected = origin || "http://" + request.headers.host;
    if ((request.headers.origin && request.headers.origin !== expected) || request.headers["sec-fetch-site"] === "cross-site") {
      throw new AppError(403, "Post your feedback from the Team Connect landing page.");
    }
    if (request.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") {
      throw new AppError(415, "Unsupported feedback format.");
    }

    const now = Date.now();
    for (const [ip, attempt] of attempts) if (attempt.until <= now) attempts.delete(ip);
    const ip = clientAddress(request);
    const attempt = attempts.get(ip) ?? { count: 0, until: now + 60000 };
    attempt.count += 1;
    attempts.set(ip, attempt);
    if (attempt.count > 6) return "busy";

    let size = 0;
    const chunks = [];
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > 12000) return "invalid";
      chunks.push(chunk);
    }
    const fields = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
    const name = (fields.get("name") ?? "").trim();
    const message = (fields.get("message") ?? "").trim();
    const rating = fields.get("rating");
    if (name.length > 60 || !message || message.length > 600) return "invalid";
    if (!/^[1-5]$/.test(rating ?? "")) return "rating";

    try {
      storage().prepare("INSERT INTO feedback (name, message, posted_at, rating) VALUES (?, ?, ?, ?)")
        .run(name, message, new Date().toISOString(), Number(rating));
    } catch (error) {
      console.error("Team Connect feedback could not be saved", error);
      return "error";
    }
    return "posted";
  }

  return { recent, post, close: () => db?.close() };
}

function renderFeedback(html, entries, status) {
  if (Object.hasOwn(messages, status)) {
    const role = status === "posted" ? "status" : "alert";
    html = html.replace("<!-- feedback-status -->", `<p class="feedback-status" role="${role}">${escapeHtml(messages[status])}</p>`);
  }
  if (entries?.length) {
    const posts = entries.map(entry => {
      const date = dateFormat.format(new Date(entry.posted_at));
      const rating = entry.rating == null ? "" : `<span class="feedback-stars" role="img" aria-label="${entry.rating} out of 5 stars">${"★".repeat(entry.rating)}${"☆".repeat(5 - entry.rating)}</span>`;
      return `<li class="feedback-entry"><header><strong>${escapeHtml(entry.name || "Anonymous")}</strong> <time datetime="${escapeHtml(entry.posted_at)}">${date}</time></header>${rating}<p>${escapeHtml(entry.message)}</p></li>`;
    }).join("\n");
    return html.replace(/<!-- feedback-feed -->.*?<!-- \/feedback-feed -->/s, () => `<ol>${posts}</ol>`);
  }
  if (entries === null) {
    return html.replace("No feedback yet. Be the first to share yours.", "Feedback is temporarily unavailable.");
  }
  return html;
}

module.exports = { createFeedback, renderFeedback, feedbackMessages: messages };
