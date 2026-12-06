const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { once } = require("node:events");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createTeamConnectServer } = require("../server/index.cjs");

test("the landing page and access requests work independently of workspace authentication", async t => {
  const directory = await mkdtemp(join(tmpdir(), "team-connect-landing-"));
  const accessFilename = join(directory, "access.sqlite");
  const feedbackFilename = join(directory, "feedback.sqlite");
  const legacy = new DatabaseSync(feedbackFilename);
  legacy.exec(`
    CREATE TABLE feedback (id INTEGER PRIMARY KEY, name TEXT NOT NULL, message TEXT NOT NULL, posted_at TEXT NOT NULL) STRICT;
    INSERT INTO feedback (name, message, posted_at) VALUES ('Early visitor', 'Saved before star ratings.', '2026-11-29T10:00:00.000Z');
  `);
  legacy.close();
  const server = createTeamConnectServer({
    config: { backend: "supabase", privacyDocuments: { privacy: "https://example.test/privacy" } },
    landing: { url: "https://example.test/", contact: "team@example.test" },
    accessFilename,
    feedbackFilename
  });
  t.after(async () => {
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
    await rm(directory, { recursive: true, force: true });
  });
  const ready = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await ready;
  const base = "http://127.0.0.1:" + server.address().port;
  const request = (pathname, options) => fetch(base + pathname, options);
  const submit = (body, headers = {}) => request("/api/access-requests", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body)
  });

  assert.match(await (await request("/sign-in/")).text(), /Workspace sign in/);
  assert.equal((await request("/landing/", { redirect: "manual" })).headers.get("location"), "/");
  const landing = await (await request("/")).text();
  assert.match(landing, /Give every project <em>a home\.<\/em>/);
  assert.match(landing, /href="\/sign-in\/">Sign in<\/a>/);
  assert.match(landing, /href="#feedback">Feedbacks<\/a>/);
  assert.match(landing, /id="open-feedback">Add Feedback<\/button>/);
  assert.match(landing, /href="\/request-access\/" data-source="navigation">Request access<\/a>/);
  const main = landing.match(/<main[\s\S]+?<\/main>/)[0];
  assert.match(main, /<h2 id="faq-title">FAQ<\/h2>/);
  assert.match(main, /id="faq"[\s\S]+id="feedback"[\s\S]+Recent feedback/);
  assert.match(main, /Saved before star ratings\./);
  assert.doesNotMatch(main, /class="feedback-stars"|<form/);
  assert.match(main, /Sam Taylor[\s\S]+Riley Morgan[\s\S]+<figcaption>Workspace Area · Team Connect<\/figcaption>/);
  assert.doesNotMatch(main, /href="\/request-access\/"|id="showcase"|id="pricing"|id="access"/);
  assert.match(await (await request("/workspace-preview/")).text(), /<body><\/body>/);
  const access = await (await request("/request-access/")).text();
  assert.match(access, /<form class="access-form" action="\/api\/access-requests"/);
  assert.match(access, /href="https:\/\/example.test\/privacy" data-privacy/);
  assert.match(landing, /<link rel="canonical" href="https:\/\/example\.test\/">/);
  assert.match(landing, /mailto:team@example\.test/);
  assert.match(landing, /id="privacy-link" href="https:\/\/example\.test\/privacy"/);
  assert.match((await request("/landing/styles.css")).headers.get("content-type"), /^text\/css/);
  assert.equal((await request("/.data/access-requests.sqlite")).status, 404);
  assert.equal((await request("/.data/feedback.sqlite")).status, 404);

  const postFeedback = (body, headers = {}) => request("/api/feedback", {
    method: "POST", body: new URLSearchParams(body), headers
  });
  assert.equal((await postFeedback({ message: "Nope" }, { Origin: "https://other.example" })).status, 403);
  assert.match((await postFeedback({ message: "   " })).url, /feedback=invalid/);
  assert.equal((await postFeedback({ message: "No rating", rating: "6" }, { Accept: "application/json" })).status, 400);
  const posted = await postFeedback({ name: "A & B", message: "Keep the <general> channel easy to find.", rating: "4" });
  assert.match(posted.url, /feedback=posted/);
  assert.match(await posted.text(), /role="status">Your feedback has been posted\./);
  const feed = await (await request("/")).text();
  assert.match(feed, /A &amp; B/);
  assert.match(feed, /Keep the &lt;general&gt; channel easy to find\./);
  assert.match(feed, /aria-label="4 out of 5 stars">★★★★☆/);
  assert.match(feed, /Saved before star ratings\./);
  const newer = new DatabaseSync(feedbackFilename);
  try {
    const insert = newer.prepare("INSERT INTO feedback (name, message, posted_at, rating) VALUES (?, ?, ?, ?)");
    for (let rating = 1; rating <= 4; rating += 1) insert.run("Visitor", "New feedback " + rating, "2026-12-06T10:00:00.000Z", rating);
  } finally {
    newer.close();
  }
  const limitedFeed = await (await request("/")).text();
  assert.equal(limitedFeed.match(/class="feedback-entry"/g).length, 5);
  assert.doesNotMatch(limitedFeed, /Saved before star ratings/);

  assert.equal((await submit({ email: "broken@example" })).status, 400);
  assert.equal((await submit({ email: "blocked@example.test" }, { Origin: "https://other.example" })).status, 403);
  const response = await submit({ email: " Pilot@Example.test ", source: "pilot" });
  assert.equal(response.status, 200);
  assert.match((await response.json()).message, /Request received/);
  assert.equal((await submit({ email: "pilot@example.test", source: "hero" })).status, 200);
  const native = await request("/api/access-requests", {
    method: "POST",
    body: new URLSearchParams({ email: "team@example.test", source: "workspace" })
  });
  assert.match(native.url, /\/request-access\/\?access=received/);
  assert.match(await native.text(), /id="form-success" role="status">Request received/);
  const db = new DatabaseSync(accessFilename);
  try {
    assert.deepEqual(
      db.prepare("SELECT email, source FROM access_requests ORDER BY email").all().map(row => [row.email, row.source]),
      [["pilot@example.test", "pilot"], ["team@example.test", "workspace"]]
    );
  } finally {
    db.close();
  }
});
