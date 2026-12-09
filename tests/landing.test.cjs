const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { readFileSync } = require("node:fs");
const { once } = require("node:events");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const vm = require("node:vm");
const { createTeamConnectServer } = require("../server/index.cjs");

test("successful invitation confirmation shows workspace details before sign-in", async () => {
  const invitationId = "aa7cf432-b857-4f03-a363-318ab9639542";
  const site = "https://example.test";
  const access = readFileSync("landing/access.js", "utf8");
  const confirmationScript = readFileSync("landing/invitation-confirmed.js", "utf8");
  const confirmation = { email: "new@example.test", ownerName: "Team Owner", workspaceName: "Example Team" };
  for (const scenario of ["pending", "existing", "confirmed", "immediate"]) {
    const callback = scenario === "confirmed";
    const location = new URL(`${site}/request-access/${callback ? "#access_token=test" : `?join=${invitationId}`}`);
    const routes = [];
    const redirects = [];
    const elements = new Map();
    const values = new Map();
    const sessionStorage = { setItem: (key, value) => values.set(key, value), getItem: key => values.get(key) };
    function querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, {
        value: "", querySelector, closest: querySelector, setAttribute() {},
        listeners: {}, addEventListener(type, listener) { this.listeners[type] = listener; }
      });
      return elements.get(selector);
    }
    location.replace = url => redirects.push(new URL(url));
    const session = { access_token: "test", user: { user_metadata: { team_connect_invitation: invitationId } } };
    vm.runInNewContext(access, {
      URL, URLSearchParams, location, sessionStorage,
      document: { querySelector, addEventListener() {}, createElement: () => ({}), head: { append: element => element.onload() } },
      teamConnectConfig: { backend: "sqlite", invitationAuth: { url: "https://example.supabase.co", publishableKey: "test" } },
      fetch: async (path, options) => {
        routes.push(path);
        assert.equal(JSON.parse(options.body).invitationId, invitationId);
        return Response.json(path.endsWith("-accept") ? confirmation : {});
      },
      supabase: { createClient: () => ({ auth: {
        async signUp({ email, password, options }) {
          assert.equal(email, "new@example.test");
          assert.equal(password, "test password");
          assert.equal(options.emailRedirectTo, `${site}/request-access/`);
          return { data: { session: scenario === "immediate" ? session : null, user: { identities: scenario === "existing" ? [] : [{}] } } };
        },
        getSession: async () => ({ data: { session } })
      } }) }
    });
    if (!callback) {
      querySelector("#work-email").value = "new@example.test";
      querySelector("#team-password").value = "test password";
      await querySelector("#team-account-form").listeners.submit({ preventDefault() {} });
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(routes, [
      ...(!callback ? ["/api/team-invitation-check"] : []),
      ...(callback || scenario === "immediate" ? ["/api/team-invitation-accept"] : [])
    ]);
    assert.equal(redirects.length, 1);
    if (callback || scenario === "immediate") {
      assert.equal(redirects[0].href, `${site}/invitation-confirmed/`);
      vm.runInNewContext(confirmationScript, { sessionStorage, document: { querySelector } });
      assert.match(querySelector("#confirmation-title").textContent, /confirmed/);
      assert.equal(querySelector("#confirmation-details").textContent,
        "Use new@example.test and the password you set to sign in to Example Team, the workspace created by Team Owner.");
    } else {
      assert.equal(redirects[0].pathname, "/sign-in/");
      assert.equal(redirects[0].searchParams.get("invite"), scenario === "pending" ? "confirm-email" : "existing");
      assert.equal(redirects[0].searchParams.get("join"), invitationId);
      assert.equal(values.size, 0);
    }
  }
});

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
  const confirmationPage = await request("/invitation-confirmed/");
  assert.equal(confirmationPage.status, 200);
  assert.equal(confirmationPage.headers.get("cache-control"), "no-store");
  assert.match(await confirmationPage.text(), /href="\/sign-in\/">Continue to sign-in<\/a>/);
  assert.equal((await request("/landing/invitation-confirmed.js")).status, 200);
  assert.equal((await request("/landing/", { redirect: "manual" })).headers.get("location"), "/");
  const landing = await (await request("/")).text();
  assert.match(landing, /Give every project <em>a home\.<\/em>/);
  assert.match(landing, /href="\/sign-in\/">Sign in<\/a>/);
  assert.match(landing, /href="#feedback">Feedbacks<\/a>/);
  assert.match(landing, /id="open-feedback">Add Feedback<\/button>/);
  const header = landing.match(/<header[\s\S]+?<\/header>/)[0];
  assert.match(header, /href="\/request-access\/" data-source="navigation">Manage Teams<\/a>/);
  assert.match(header, /href="\/sign-in\/">Login<\/a>/);
  const main = landing.match(/<main[\s\S]+?<\/main>/)[0];
  assert.match(main, /<h2 id="faq-title">FAQ<\/h2>/);
  assert.match(main, /id="faq"[\s\S]+id="feedback"[\s\S]+Recent feedback/);
  assert.match(main, /Saved before star ratings\./);
  assert.doesNotMatch(main, /class="feedback-stars"|<form/);
  assert.match(main, /Arnav Shaw[\s\S]+Parth Singhal[\s\S]+<figcaption>Workspace Area · Team Connect<\/figcaption>/);
  assert.doesNotMatch(main, /href="\/request-access\/"|id="showcase"|id="pricing"|id="access"/);
  assert.match(await (await request("/workspace-preview/")).text(), /<body><\/body>/);
  const access = await (await request("/request-access/")).text();
  assert.match(access, /<form class="access-form" id="team-account-form" method="post">/);
  assert.match(access, /Create New Workspace For Your Company/);
  assert.match(access, /Company Name[\s\S]+Owner Email[\s\S]+id="team-password" type="password"[\s\S]+Start Team Setup/);
  assert.doesNotMatch(access, /name="employees"|id="form-note"/);
  assert.match(access, /id="team-dashboard"[\s\S]+Team members[\s\S]+Add a person/);
  assert.match(access, /Manage Teams · <span id="team-company-name">/);
  assert.doesNotMatch(access, /Open chat|<h2[^>]*>Team members<\/h2>/);
  assert.match(landing, /<link rel="canonical" href="https:\/\/example\.test\/">/);
  assert.match(landing, /mailto:team@example\.test/);
  assert.match(landing, /id="privacy-link" href="https:\/\/example\.test\/privacy"/);
  assert.match(landing, /id="terms-link" href="\/terms\/" target="_blank"/);
  for (const [path, heading] of [["/privacy/", "Privacy Policy"], ["/terms/", "Terms"]]) {
    const document = await request(path);
    assert.equal(document.status, 200);
    assert.match(await document.text(), new RegExp("<h1>" + heading + "</h1>"));
  }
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
  const team = { intent: "create-team", teamName: "Pilot Team", email: " Admin@example.test ", employees: "one@example.test, Two@example.test\none@example.test" };
  assert.equal((await submit({ ...team, employees: "Admin@example.test" })).status, 400);
  assert.equal((await submit({ ...team, employees: "broken" })).status, 400);
  assert.equal((await submit(team)).status, 200);
  const nativeTeam = await request("/api/access-requests", {
    method: "POST",
    body: new URLSearchParams({ ...team, employees: "two@example.test,one@example.test" })
  });
  assert.match(await nativeTeam.text(), /id="form-success" role="status">Team setup request received/);
  const company = await submit({ intent: "create-team", teamName: "Acme", email: "owner@example.test" });
  assert.equal(company.status, 200);
  assert.match((await company.json()).message, /follow up with the owner/);
  const db = new DatabaseSync(accessFilename);
  try {
    assert.deepEqual(
      db.prepare("SELECT email, source FROM access_requests ORDER BY email").all().map(row => [row.email, row.source]),
      [["pilot@example.test", "pilot"], ["team@example.test", "workspace"]]
    );
    const teams = db.prepare("SELECT team_name, admin_email, employee_emails FROM team_setup_requests ORDER BY id").all();
    assert.equal(teams.length, 2);
    assert.equal(teams[0].team_name, "Pilot Team");
    assert.equal(teams[0].admin_email, "admin@example.test");
    assert.deepEqual(JSON.parse(teams[0].employee_emails), ["one@example.test", "two@example.test"]);
    assert.equal(teams[1].admin_email, "owner@example.test");
    assert.deepEqual(JSON.parse(teams[1].employee_emails), []);
  } finally {
    db.close();
  }
});
