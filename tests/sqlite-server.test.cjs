const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { once } = require("node:events");
const { DatabaseSync } = require("node:sqlite");
const { openDatabase, accounts } = require("../server/database.cjs");
const { backendConfig, createTeamConnectServer } = require("../server/index.cjs");

const [admin, arnav, parth] = accounts;
const change = (kind, id, after, before = null) => ({ kind, id, before, after });
const time = "2026-11-24T10:00:00.000Z";
const message = (person, text) => ({
  authorId: person.id, authorName: person.name, text, serverId: "launch", channelId: "general", createdAt: time
});
const testPassword = "sqlite-test-password";

test("SQLite serves live updates and keeps authorized chat history across a restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "team-connect-test-"));
  const filename = join(dir, "workspace.sqlite");
  const db = openDatabase(filename);
  try {
    for (const person of accounts) await db.setPassword(person.id, testPassword);
  } finally {
    db.close();
  }
  const fixture = new DatabaseSync(filename);
  try {
    fixture.prepare("INSERT INTO direct_messages VALUES (?, ?, ?, ?, ?)").run("private-dm", arnav.id, parth.id, "A private message", time);
  } finally {
    fixture.close();
  }
  let server;
  let origin;
  async function start() {
    server = createTeamConnectServer({ filename });
    const ready = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await ready;
    origin = "http://127.0.0.1:" + server.address().port;
  }
  async function stop() {
    if (!server?.listening) return;
    const closed = once(server, "close");
    server.closeLiveStreams();
    server.close();
    await closed;
  }
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  await start();

  async function call(path, { cookie, body, requestOrigin } = {}) {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (requestOrigin) headers.Origin = requestOrigin;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(origin + path, {
      method: body === undefined ? "GET" : "POST", headers, body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000)
    });
    return response;
  }

  async function login(person) {
    const response = await call("/api/sign-in", { body: { email: person.email, password: testPassword } });
    assert.equal(response.status, 200);
    const cookie = response.headers.get("set-cookie");
    assert.match(cookie, /HttpOnly; SameSite=Lax/);
    assert.doesNotMatch(cookie, /(?:Max-Age|Expires)=/i);
    assert.equal((await response.json()).session.user.id, person.id);
    return cookie.split(";")[0];
  }

  const commit = (cookie, ...changes) => call("/api/changes", { cookie, body: { changes } });
  const snapshot = async cookie => (await call("/api/workspace", { cookie })).json();
  const config = await call("/js/backendConfig.js");
  assert.match(await config.text(), /"backend":"sqlite"/);
  assert.equal((await call("/.data/team-connect.sqlite")).status, 404);
  assert.equal((await call("/api/workspace")).status, 401);
  assert.equal((await call("/api/sign-in", { requestOrigin: "https://other.example", body: {} })).status, 403);
  assert.equal((await call("/api/sign-in", { body: { email: admin.email, password: "wrong" } })).status, 401);
  const adminCookie = await login(admin);
  const legacyCookie = adminCookie.replace(/^[^=]+/, "team_connect_session");
  assert.equal((await call("/api/workspace", { cookie: legacyCookie })).status, 401);
  const employeeCookie = await login(arnav);
  const otherCookie = await login(parth);
  assert.equal((await commit(employeeCookie, change("profile", arnav.id, { name: "Sam Patel", email: "different@example.test" }))).status, 200);
  assert.equal((await commit(otherCookie, change("profile", parth.id, { name: "Sam Patel" }))).status, 200);
  const searchPeople = (cookie, query) => call("/api/direct-message-search", { cookie, body: { query } });
  const arnavMatch = { id: arnav.id, name: "Sam Patel", email: arnav.email };
  const parthMatch = { id: parth.id, name: "Sam Patel", email: parth.email };
  assert.equal((await searchPeople(undefined, "Sam")).status, 401);
  assert.deepEqual(await (await searchPeople(adminCookie, " SAM ")).json(), { people: [arnavMatch, parthMatch] });
  assert.deepEqual(await (await searchPeople(employeeCookie, "sam")).json(), { people: [parthMatch] });
  assert.deepEqual(await (await searchPeople(adminCookie, arnav.email.toUpperCase())).json(), { people: [arnavMatch] });
  assert.deepEqual(await (await searchPeople(adminCookie, "different@example.test")).json(), { people: [] });
  const directMessage = { id: "private-dm", authorId: arnav.id, authorName: arnav.name, recipientId: parth.id, text: "A private message", createdAt: time };
  assert.deepEqual((await snapshot(adminCookie)).directMessages, []);
  assert.deepEqual((await snapshot(employeeCookie)).directMessages, [directMessage]);
  assert.deepEqual((await snapshot(otherCookie)).directMessages, [directMessage]);
  const sendDirect = (cookie, body) => call("/api/direct-messages", { cookie, body });
  const incoming = { id: "live-direct", senderId: arnav.id, recipientId: parth.id, text: "  Live private update  " };
  assert.equal((await sendDirect(undefined, incoming)).status, 401);
  assert.equal((await sendDirect(adminCookie, incoming)).status, 403);
  assert.equal((await sendDirect(employeeCookie, { ...incoming, recipientId: arnav.id })).status, 400);
  assert.equal((await sendDirect(employeeCookie, { ...incoming, text: " \n " })).status, 400);
  const directStream = (await call("/api/live", { cookie: otherCookie })).body.getReader();
  const decoder = new TextDecoder();
  await directStream.read();
  const initialRevisions = await Promise.all([adminCookie, employeeCookie, otherCookie].map(async cookie => (await snapshot(cookie)).revision));
  const sent = await sendDirect(employeeCookie, incoming);
  assert.equal(sent.status, 200);
  const { message: savedDirect } = await sent.json();
  assert.equal(savedDirect.text, "Live private update");
  assert.equal(savedDirect.authorId, arnav.id);
  assert.match(decoder.decode((await directStream.read()).value), /data: \d+/);
  await directStream.cancel();
  const retry = await sendDirect(employeeCookie, incoming);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { message: savedDirect });
  assert.equal((await sendDirect(employeeCookie, { ...incoming, text: "Different message" })).status, 409);
  const [outsider, sender, recipient] = await Promise.all([adminCookie, employeeCookie, otherCookie].map(snapshot));
  assert.deepEqual([outsider.revision, sender.revision, recipient.revision], initialRevisions.map((value, i) => i ? value + 1 : value));
  assert.deepEqual(outsider.directMessages, []);
  for (const account of [sender, recipient]) {
    assert.deepEqual(account.directMessages.filter(message => message.id === incoming.id), [savedDirect]);
  }
  const project = { name: "Launch", memberIds: [admin.id, arnav.id] };
  const channel = { name: "general", serverId: "launch", archived: false };
  assert.equal((await commit(adminCookie, change("server", "launch", project), change("channel", "general", channel))).status, 200);
  assert.equal((await snapshot(otherCookie)).records.every(record => record.kind === "profile"), true);
  assert.equal((await commit(otherCookie, change("message", "forbidden", message(parth, "No access")))).status, 403);

  const live = await call("/api/live", { cookie: employeeCookie });
  assert.match(live.headers.get("content-type"), /text\/event-stream/);
  const stream = live.body.getReader();
  const decode = new TextDecoder();
  assert.match(decode.decode((await stream.read()).value), /data: \d+/);

  const employeeMessage = message(arnav, "Hello @Admin");
  const adminMessage = message(admin, "Hello from Admin");
  const results = await Promise.all([
    commit(adminCookie, change("message", "admin", adminMessage)),
    commit(employeeCookie, change("message", "arnav", employeeMessage))
  ]);
  assert.deepEqual(results.map(response => response.status), [200, 200]);
  assert.match(decode.decode((await stream.read()).value), /data: \d+/);
  assert.equal((await snapshot(adminCookie)).records.filter(record => record.kind === "message").length, 2);
  assert.equal((await snapshot(adminCookie)).records.some(record => record.kind === "event"), true);

  const draft = { text: "private draft", owner: arnav.id, channelId: "general", serverId: "launch" };
  assert.equal((await commit(employeeCookie, change("draft", arnav.id + ":general", draft))).status, 200);
  assert.equal((await snapshot(adminCookie)).records.some(record => record.kind === "draft"), false);
  assert.equal((await snapshot(employeeCookie)).records.some(record => record.kind === "draft"), true);
  assert.equal((await commit(employeeCookie, change("message", "admin", { ...adminMessage, text: "Forged" }, adminMessage))).status, 403);
  const edited = { ...employeeMessage, text: "Edited", editedAt: time };
  assert.equal((await commit(employeeCookie, change("message", "arnav", edited, employeeMessage))).status, 200);
  assert.equal((await commit(employeeCookie, change("message", "arnav", { ...edited, text: "Stale edit" }, employeeMessage))).status, 409);
  await stream.cancel();

  await stop();
  await start();
  const freshCookie = await login(arnav);
  assert.ok((await snapshot(freshCookie)).directMessages.some(message => message.id === incoming.id));
  const saved = (await snapshot(freshCookie)).records;
  assert.deepEqual(saved.find(record => record.id === "arnav").data, edited);
  assert.equal(saved.find(record => record.kind === "draft").data.text, draft.text);
  assert.equal((await commit(adminCookie, change("server", "launch", { ...project, memberIds: [admin.id] }, project))).status, 200);
  assert.equal((await snapshot(freshCookie)).records.every(record => record.kind === "profile"), true);
  const removeLog = (cookie, serverId) => call("/api/delete-activity-log", { cookie, body: { serverId } });
  const retired = { name: "Retired", memberIds: [admin.id] };
  const retiredEvent = { actor: admin.name, action: "Created server", category: "Servers",
    serverId: "retired", server: retired.name, time, read: false };
  assert.equal((await commit(adminCookie, change("server", "retired", retired), change("event", "retired-event", retiredEvent))).status, 200);
  assert.equal((await removeLog(adminCookie, "retired")).status, 403);
  assert.equal((await commit(adminCookie, change("server", "retired", null, retired))).status, 200);
  assert.deepEqual((await snapshot(adminCookie)).deletedServerIds, ["retired"]);
  assert.equal((await removeLog(freshCookie, "retired")).status, 403);
  assert.equal((await removeLog(adminCookie, "never-existed")).status, 403);
  assert.equal((await removeLog(adminCookie, "retired")).status, 200);
  assert.equal((await removeLog(adminCookie, "retired")).status, 200);
  const afterRemoval = await snapshot(adminCookie);
  assert.deepEqual(afterRemoval.deletedServerIds, []);
  assert.deepEqual(afterRemoval.records.filter(record => record.kind === "event").map(record => record.data.serverId), ["launch"]);
  const signedOut = await call("/api/sign-out", { cookie: freshCookie, body: {} });
  assert.equal(signedOut.status, 200);
  assert.match(signedOut.headers.get("set-cookie"), /; Max-Age=0/);
  assert.equal((await call("/api/workspace", { cookie: freshCookie })).status, 401);
  const employeePasswordCookie = await login(arnav);
  const passwordUpdate = { email: arnav.email, oldPassword: testPassword, newPassword: "employee-new-password" };
  assert.equal((await call("/api/password", { cookie: employeePasswordCookie, body: { ...passwordUpdate, oldPassword: "wrong" } })).status, 403);
  assert.equal((await call("/api/password", { cookie: employeePasswordCookie, body: { ...passwordUpdate, email: admin.email } })).status, 409);
  assert.equal((await call("/api/password", { cookie: employeePasswordCookie, body: passwordUpdate })).status, 200);
  assert.equal((await call("/api/workspace", { cookie: employeePasswordCookie })).status, 401);
  assert.equal((await call("/api/sign-in", { body: { email: arnav.email, password: testPassword } })).status, 401);
  assert.equal((await call("/api/sign-in", { body: { email: arnav.email, password: passwordUpdate.newPassword } })).status, 200);
  assert.ok(await login(admin));
});

test("SQLite recognizes earlier server deletions from retained activity when upgrading", async t => {
  const dir = await mkdtemp(join(tmpdir(), "team-connect-activity-upgrade-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filename = join(dir, "workspace.sqlite");
  const previous = new DatabaseSync(filename);
  try {
    previous.exec("CREATE TABLE records (kind TEXT, id TEXT, data TEXT, PRIMARY KEY (kind, id)) STRICT");
    const event = { actor: admin.name, category: "Servers", action: "Deleted server", server: "Old server", time, read: false };
    const insert = previous.prepare("INSERT INTO records VALUES (?, ?, ?)");
    insert.run("event", "earlier", JSON.stringify({ ...event, serverId: "gone" }));
    insert.run("event", "unrelated", JSON.stringify({ ...event, serverId: "unknown", action: "Created server" }));
  } finally {
    previous.close();
  }
  const upgraded = openDatabase(filename);
  try {
    assert.deepEqual(upgraded.snapshot(admin).deletedServerIds, ["gone"]);
    assert.throws(() => upgraded.deleteActivityLog(admin, "unknown"), { status: 403 });
    assert.ok(upgraded.deleteActivityLog(admin, "gone").has(admin.id));
    assert.deepEqual(upgraded.snapshot(admin).records.map(record => record.id), ["unrelated"]);
  } finally {
    upgraded.close();
  }
});

test("SQLite enforces channel access for snapshots, writes, and updates", () => {
  const db = openDatabase(":memory:");
  try {
    const project = { name: "Launch", memberIds: [admin.id, arnav.id, parth.id] };
    const channel = { name: "general", serverId: "launch", archived: false };
    const planning = { ...channel, name: "planning" };
    db.commit(admin, [change("server", "launch", project), change("channel", "general", channel), change("channel", "planning", planning)]);
    const original = message(arnav, "Previously shared");
    const draft = { text: "private draft", owner: arnav.id, channelId: "general", serverId: "launch" };
    db.commit(arnav, [change("message", "shared", original), change("draft", arnav.id + ":general", draft)]);
    const locked = { ...channel, deniedMemberIds: [arnav.id] };
    const denied = { status: 403 };
    assert.throws(() => db.commit(arnav, [change("channel", "general", locked, channel)]), denied);
    assert.throws(() => db.commit(admin, [change("channel", "general", { ...channel, deniedMemberIds: [admin.id] }, channel)]), { status: 400 });
    assert.ok(db.commit(admin, [change("channel", "general", locked, channel)]).has(arnav.id));

    const employee = db.snapshot(arnav);
    assert.deepEqual(employee.records.find(record => record.id === "general").data, { ...channel, locked: true });
    assert.deepEqual(employee.records.find(record => record.id === "planning").data, planning);
    assert.equal(employee.records.some(record => ["message", "draft"].includes(record.kind)), false);
    assert.deepEqual(db.snapshot(admin).records.find(record => record.id === "general").data, locked);
    assert.deepEqual(db.snapshot(parth).records.find(record => record.id === "general").data, channel);
    assert.deepEqual(db.snapshot(parth).records.find(record => record.id === "shared").data, original);

    assert.throws(() => db.commit(arnav, [change("message", "shared", { ...original, text: "Edit" }, original)]), denied);
    assert.throws(() => db.commit(arnav, [change("message", "shared", null, original)]), denied);
    assert.throws(() => db.commit(arnav, [change("draft", arnav.id + ":general", { ...draft, text: "Later" }, draft)]), denied);
    assert.throws(() => db.commit(arnav, [change("message", "new", message(arnav, "New"))]), denied);
    assert.equal(db.commit(admin, [change("message", "still-shared", message(admin, "Allowed access"))]).has(arnav.id), false);
    assert.equal(db.snapshot(arnav).revision, employee.revision);
    assert.ok(db.commit(arnav, [change("message", "other-channel", { ...message(arnav, "Still accessible"), channelId: "planning" })]).has(arnav.id));

    assert.ok(db.commit(admin, [change("channel", "general", channel, locked)]).has(arnav.id));
    const restored = db.snapshot(arnav).records;
    assert.deepEqual(restored.find(record => record.id === "general").data, channel);
    assert.deepEqual(restored.find(record => record.id === "shared").data, original);
    assert.deepEqual(restored.find(record => record.kind === "draft").data, draft);
  } finally {
    db.close();
  }
});

test("browser export import preserves history and rejects conflicting copies", async t => {
  const { writeFile } = require("node:fs/promises");
  const { spawnSync } = require("node:child_process");
  const dir = await mkdtemp(join(tmpdir(), "team-connect-import-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filename = join(dir, "workspace.sqlite");
  const source = join(dir, "export.json");
  const savedMessage = { ...message(arnav, "History with apostrophes ' and emoji 💬"), id: "historical", editedAt: time };
  const workspace = {
    version: 1, servers: [{
      id: "launch", name: "Launch", memberIds: [admin.id, arnav.id],
      channels: [{ id: "general", name: "general", messages: [savedMessage], draft: "Keep draft" }]
    }]
  };
  const writeExport = () => writeFile(source, JSON.stringify({
    "teamconnect.workspace.v1": JSON.stringify(workspace),
    "teamconnect.password.v1": "excluded"
  }));
  const runImport = () => spawnSync(process.execPath, ["scripts/prepare-history-import.cjs", source], {
    encoding: "utf8", env: { ...process.env, TEAM_CONNECT_DB: filename }
  });
  await writeExport();
  assert.equal(runImport().status, 0);
  assert.equal(runImport().status, 0);
  const db = openDatabase(filename);
  try {
    const records = db.snapshot(admin).records;
    assert.deepEqual(records.map(record => record.kind).sort(), ["channel", "draft", "message", "server"]);
    assert.equal(records.find(record => record.kind === "message").data.text, savedMessage.text);
    assert.equal(records.find(record => record.kind === "message").data.editedAt, time);
  } finally {
    db.close();
  }
  savedMessage.text = "Conflicting history";
  await writeExport();
  const conflict = runImport();
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /Import conflicts/);
});

test("Supabase mode serves the browser SDK and public config without starting the SQLite API", async t => {
  const env = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_PUBLISHABLE_KEY: "sb_publishable_example_key_for_test",
    SUPABASE_SECRET_KEY: "private-test-key"
  };
  const config = backendConfig(env);
  assert.deepEqual(config, { backend: "supabase", url: env.SUPABASE_URL, publishableKey: env.SUPABASE_PUBLISHABLE_KEY });
  assert.deepEqual(backendConfig({ ...env, TEAM_CONNECT_BACKEND: "sqlite" }), { backend: "sqlite" });
  assert.deepEqual(backendConfig({ ...env, TEAM_CONNECT_TERMS_URL: "https://example.test/terms", TEAM_CONNECT_PRIVACY_URL: "https://example.test/privacy" }).privacyDocuments,
    { terms: "https://example.test/terms", privacy: "https://example.test/privacy" });
  assert.throws(() => backendConfig({ ...env, TEAM_CONNECT_TERMS_URL: "javascript:alert(1)" }), /HTTPS URL/);
  assert.throws(() => backendConfig({ ...env, SUPABASE_URL: "https://example.invalid" }), /Supabase project URL/);
  const server = createTeamConnectServer({ config });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = "http://127.0.0.1:" + server.address().port;
  const options = { signal: AbortSignal.timeout(5000) };
  const [configResponse, sdk, sqlite] = await Promise.all([
    fetch(origin + "/js/backendConfig.js", options),
    fetch(origin + "/js/supabase-sdk.js", { ...options, method: "HEAD" }),
    fetch(origin + "/api/session", options)
  ]);
  const source = await configResponse.text();
  assert.match(source, /"backend":"supabase"/);
  assert.match(source, /sb_publishable_example_key_for_test/);
  assert.doesNotMatch(source, /private-test-key/);
  assert.equal(sdk.status, 200);
  assert.equal(sqlite.status, 404);
});
