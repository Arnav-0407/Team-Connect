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

test("SQLite signs up owners and invited employees and isolates their company workspaces", async t => {
  const dir = await mkdtemp(join(tmpdir(), "team-connect-company-test-"));
  const filename = join(dir, "workspace.sqlite");
  const server = createTeamConnectServer({ filename, accessFilename: ":memory:", feedbackFilename: ":memory:" });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    await closed;
    await rm(dir, { recursive: true, force: true });
  });
  const base = "http://127.0.0.1:" + server.address().port;
  function call(path, cookie, body) {
    const headers = { ...(cookie && { Cookie: cookie }) };
    if (body === undefined) return fetch(base + path, { headers });
    return fetch(base + path, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json", Origin: base }, body: JSON.stringify(body)
    });
  }
  async function register(fields) {
    const response = await call("/api/team-sign-up", null, { ...fields, password: testPassword });
    assert.equal(response.status, 201);
    assert.match(response.headers.get("set-cookie"), /HttpOnly/);
    return { ...(await response.json()).session.user, cookie: response.headers.get("set-cookie").split(";")[0] };
  }
  assert.equal((await call("/api/team")).status, 401);
  const first = await register({ companyName: "First Company", email: "first@example.test" });
  const second = await register({ companyName: "Second Company", email: "second@example.test" });
  const team = async user => (await call("/api/team", user.cookie)).json();
  assert.equal((await team(first)).name, "First Company");
  assert.deepEqual((await team(second)).members.map(person => person.id), [second.id]);
  assert.equal((await team(first)).members[0].owner, true);
  const login = await call("/api/sign-in", null, { email: "first@example.test", password: testPassword });
  assert.equal(login.status, 200);
  assert.equal((await login.json()).session.user.id, first.id);

  const makeServer = user => change("server", "same-id", { name: user.id, memberIds: [user.id] });
  for (const user of [first, second]) {
    assert.equal((await call("/api/changes", user.cookie, { changes: [makeServer(user)] })).status, 200);
    const snapshot = await (await call("/api/workspace", user.cookie)).json();
    assert.deepEqual(Object.keys(snapshot.accounts), [user.id]);
    assert.equal(snapshot.records[0].data.name, user.id);
  }
  const crossCompany = change("server", "cross-company", { name: "Invalid", memberIds: [first.id, second.id] });
  assert.equal((await call("/api/changes", first.cookie, { changes: [crossCompany] })).status, 400);
  assert.equal((await call("/api/direct-messages", first.cookie, {
    id: "cross-company", senderId: first.id, recipientId: second.id, text: "Outside the company"
  })).status, 400);

  const fields = { accountId: first.id, name: "New employee", email: "employee@example.test", role: "Employee", jobTitle: " Designer " };
  const invitation = await call("/api/team-invitations", first.cookie, fields);
  assert.equal(invitation.status, 201);
  const { id } = await invitation.json();
  assert.equal((await team(first)).invitations[0].jobTitle, "Designer");
  assert.deepEqual((await team(second)).invitations, []);
  assert.equal((await call("/api/team-sign-up", null, {
    invitationId: id, email: "different@example.test", password: testPassword
  })).status, 403);
  const employee = await register({ invitationId: id, email: fields.email });
  assert.equal((await team(employee)).canManage, false);
  assert.equal((await team(employee)).members.find(person => person.owner).email, null);
  assert.equal((await call("/api/team-invitations", employee.cookie, { ...fields, accountId: employee.id })).status, 403);
  assert.deepEqual((await team(first)).invitations, []);
  assert.equal((await team(first)).members.find(person => person.id === employee.id).name, "New employee");
  assert.equal((await team(first)).members.find(person => person.id === employee.id).jobTitle, "Designer");
  const updateProfile = (user, fields) => call("/api/team/profile", user.cookie, { accountId: user.id, ...fields });
  assert.equal((await updateProfile(employee, { accountId: first.id, name: "Wrong account", jobTitle: "" })).status, 409);
  assert.equal((await updateProfile(first, { name: "  ", jobTitle: "Owner" })).status, 400);
  const savedProfile = { name: "Old Owner", presence: "busy" };
  assert.equal((await call("/api/changes", first.cookie, { changes: [change("profile", first.id, savedProfile)] })).status, 200);
  const edited = await updateProfile(first, { name: "  New Owner  ", jobTitle: "  Product Lead  " });
  assert.equal(edited.status, 200);
  const owner = (await edited.json()).members.find(person => person.id === first.id);
  assert.deepEqual([owner.name, owner.jobTitle, owner.owner], ["New Owner", "Product Lead", true]);
  const employeeSnapshot = await (await call("/api/workspace", employee.cookie)).json();
  assert.deepEqual(employeeSnapshot.records.find(record => record.kind === "profile" && record.id === first.id).data,
    { name: "New Owner", designation: "Product Lead", presence: "busy" });
  assert.equal((await updateProfile(first, { name: "New Owner", jobTitle: "" })).status, 200);
  assert.equal((await team(employee)).members.find(person => person.id === first.id).jobTitle, "");
  const revokedFields = { ...fields, email: "revoked@example.test" };
  const revocable = await call("/api/team-invitations", first.cookie, revokedFields);
  assert.equal(revocable.status, 201);
  const revokedId = (await revocable.json()).id;
  const invitationPath = "/request-access/?join=" + revokedId;
  const revoke = user => call("/api/team-invitations/revoke", user.cookie, { accountId: user.id, invitationId: revokedId });
  assert.equal((await revoke(second)).status, 404);
  assert.equal((await revoke(employee)).status, 403);
  assert.equal((await call(invitationPath)).status, 200);
  assert.equal((await revoke(first)).status, 200);
  assert.equal((await revoke(first)).status, 404);
  const unavailable = await call(invitationPath);
  assert.equal(unavailable.status, 404);
  assert.equal(unavailable.headers.get("cache-control"), "no-store");
  assert.match(await unavailable.text(), /<h1>Invitation unavailable<\/h1>/);
  assert.equal((await fetch(base + invitationPath, { method: "HEAD" })).status, 404);
  const rejected = await call("/api/team-sign-up", null, {
    invitationId: revokedId, email: revokedFields.email, password: testPassword
  });
  assert.equal(rejected.status, 404);
  assert.equal((await rejected.json()).code, "invitation_unavailable");
  assert.deepEqual((await team(first)).invitations, []);
  const replacement = await call("/api/team-invitations", first.cookie, revokedFields);
  assert.equal(replacement.status, 201);
  assert.notEqual((await replacement.json()).id, revokedId);
  assert.equal((await call(invitationPath)).status, 404);
  assert.ok((await team(first)).members.some(person => person.id === employee.id));

  const directFields = { ...fields, name: "Direct employee", email: "direct@example.test", password: testPassword };
  assert.equal((await call("/api/team-invitations", employee.cookie, { ...directFields, accountId: employee.id })).status, 403);
  const pending = await call("/api/team-invitations", first.cookie, { ...directFields, password: undefined });
  assert.equal(pending.status, 201);
  const previousInvite = (await pending.json()).id;
  const directResponse = await call("/api/team-invitations", first.cookie, directFields);
  assert.equal(directResponse.status, 201);
  const direct = await directResponse.json();
  assert.deepEqual(Object.keys(direct).sort(), ["id", "signIn"]);
  assert.equal(direct.signIn, true);
  assert(!(await team(first)).invitations.some(invitation => invitation.id === previousInvite));
  assert((await team(first)).members.some(person => person.id === direct.id && person.role === "Employee"));
  assert.equal((await call("/api/team-invitations", first.cookie, directFields)).status, 409);
  const directLogin = await call("/api/sign-in", null, { email: directFields.email, password: testPassword });
  assert.equal(directLogin.status, 200);
  assert.equal((await directLogin.json()).session.user.id, direct.id);
  const removeMember = (user, memberId) => call("/api/team-members/remove", user.cookie, { accountId: user.id, memberId });
  assert.equal((await removeMember(employee, direct.id)).status, 403);
  assert.equal((await removeMember(second, direct.id)).status, 404);
  assert.equal((await removeMember(first, first.id)).status, 403);
  const sharedServer = { kind: "server", id: "same-id", before: { name: first.id, memberIds: [first.id] },
    after: { name: first.id, memberIds: [first.id, direct.id] } };
  assert.equal((await call("/api/changes", first.cookie, { changes: [sharedServer] })).status, 200);
  assert.equal((await call("/api/direct-messages", first.cookie, {
    id: "before-removal", senderId: first.id, recipientId: direct.id, text: "Earlier conversation"
  })).status, 200);
  const database = new DatabaseSync(filename, { readOnly: true });
  try {
    const saved = database.prepare("SELECT salt, password_hash FROM accounts WHERE id = ?").get(first.id);
    assert.match(saved.salt, /^[0-9a-f]{32}$/);
    assert.match(saved.password_hash, /^[0-9a-f]{128}$/);
    assert.notEqual(saved.password_hash, testPassword);
    const employeeCredentials = database.prepare("SELECT password_hash, auth_user_id FROM accounts WHERE id = ?").get(direct.id);
    assert.match(employeeCredentials.password_hash, /^[0-9a-f]{128}$/);
    assert.equal(employeeCredentials.auth_user_id, null);
  } finally {
    database.close();
  }
  assert.equal((await removeMember(first, direct.id)).status, 200);
  assert.equal((await removeMember(first, direct.id)).status, 404);
  const formerMemberCookie = directLogin.headers.get("set-cookie").split(";")[0];
  assert.equal((await call("/api/workspace", formerMemberCookie)).status, 401);
  assert.equal((await call("/api/sign-in", null, { email: directFields.email, password: testPassword })).status, 401);
  assert(!(await team(first)).members.some(person => person.id === direct.id));
  const afterRemoval = await (await call("/api/workspace", first.cookie)).json();
  assert.deepEqual(afterRemoval.records.find(record => record.id === "same-id").data.memberIds, [first.id]);
  assert.equal(afterRemoval.directMessages.find(message => message.id === "before-removal").text, "Earlier conversation");
  const outstanding = await call("/api/team-invitations", first.cookie, { ...directFields, password: undefined });
  assert.equal(outstanding.status, 201);
  const outstandingPath = "/request-access/?join=" + (await outstanding.json()).id;
  assert.equal((await call(outstandingPath)).status, 200);
  const adminInvite = await call("/api/team-invitations", first.cookie, {
    ...fields, email: "team-admin@example.test", role: "Workspace Admin"
  });
  assert.equal(adminInvite.status, 201);
  const adminMember = await register({ invitationId: (await adminInvite.json()).id, email: "team-admin@example.test" });

  const deleteTeam = (user, confirmation, accountId = user.id) => call("/api/team/delete", user.cookie, { accountId, confirmation });
  assert.equal((await deleteTeam(employee, "First Company")).status, 403);
  assert.equal((await deleteTeam(adminMember, "First Company")).status, 403);
  assert.equal((await deleteTeam(second, "First Company", first.id)).status, 409);
  assert.equal((await deleteTeam(first, "Wrong name")).status, 400);
  const deleted = await deleteTeam(first, "First Company");
  assert.equal(deleted.status, 200);
  assert.match(deleted.headers.get("set-cookie"), /Max-Age=0/);
  for (const user of [first, employee, adminMember]) {
    assert.equal((await call("/api/workspace", user.cookie)).status, 401);
  }
  assert.equal((await call(outstandingPath)).status, 404);
  assert.equal((await call("/api/sign-in", null, { email: "first@example.test", password: testPassword })).status, 401);
  const recreated = await register({ companyName: "New First Company", email: "first@example.test" });
  const newSnapshot = await (await call("/api/workspace", recreated.cookie)).json();
  assert.deepEqual(newSnapshot.records, []);
  assert.deepEqual(newSnapshot.directMessages, []);
  const otherSnapshot = await (await call("/api/workspace", second.cookie)).json();
  assert.equal(otherSnapshot.records.find(record => record.id === "same-id").data.name, second.id);
  const remaining = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.equal(remaining.prepare("SELECT id FROM direct_messages WHERE id = ?").get("before-removal"), undefined);
    assert.equal(remaining.prepare("SELECT id FROM workspaces WHERE owner_id = ?").get(first.id), undefined);
  } finally {
    remaining.close();
  }
});

test("SQLite emails scoped invitations and links confirmed Supabase accounts without storing their passwords", async t => {
  const siteUrl = "https://team-connect.example.test/";
  const identity = {
    id: "ce5e3a0f-b122-4bc0-85d5-b12a98eccc14",
    email: "member@example.test",
    email_confirmed_at: time
  };
  const pendingIdentity = { ...identity, id: "9aa8c469-4315-4084-bcf5-5950cfa58725", email: "pending@example.test" };
  const existingIdentity = { ...identity, id: "bdab9540-9cb0-459b-81cd-e87117f05bd1", email: "existing@example.test" };
  const delivery = [];
  const deletions = [];
  const authSecret = "sb_secret_test_member_removal";
  let deleteStatus = 500;
  async function provider(url, options) {
    const { hostname, pathname } = new URL(url);
    if (hostname === "api.resend.com") {
      delivery.push({ message: JSON.parse(options.body), headers: options.headers });
      return Response.json({ id: "mail-1" });
    }
    assert.equal(hostname, "example.supabase.co");
    if (pathname.startsWith("/auth/v1/admin/users/")) {
      assert.equal(options.method, "DELETE");
      assert.equal(options.headers.apikey, authSecret);
      assert.equal(options.headers.Authorization, "Bearer " + authSecret);
      assert.deepEqual(JSON.parse(options.body), { should_soft_delete: false });
      deletions.push(pathname.split("/").at(-1));
      return Response.json(deleteStatus === 404 ? { code: "user_not_found" } : {}, { status: deleteStatus });
    }
    if (pathname === "/auth/v1/user" && options.method === "GET") {
      const token = options.headers.Authorization;
      if (token === "Bearer wrong-email") return Response.json({ ...identity, email: "other@example.test" });
      if (token === "Bearer pending-confirmation") return Response.json({ ...identity, email_confirmed_at: null });
      return Response.json(identity);
    }
    if (pathname === "/auth/v1/token") {
      const { email, password } = JSON.parse(options.body);
      const user = [identity, pendingIdentity, existingIdentity].find(person => person.email === email);
      if (!user || password !== testPassword) return Response.json({ code: "invalid_credentials" }, { status: 400 });
      if (!user.email_confirmed_at) return Response.json({ code: "email_not_confirmed" }, { status: 400 });
      return Response.json({ user, access_token: "verified" });
    }
    throw new Error("Unexpected provider request");
  }
  const server = createTeamConnectServer({
    filename: ":memory:", accessFilename: ":memory:", feedbackFilename: ":memory:",
    config: { backend: "sqlite", invitationAuth: { url: "https://example.supabase.co", publishableKey: "test" } },
    landing: { url: siteUrl },
    invitationMail: { key: "mail-secret", from: "Team Connect <invite@example.test>" },
    supabaseSecretKey: authSecret,
    fetchProvider: provider
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    await closed;
  });
  const base = "http://127.0.0.1:" + server.address().port;
  function call(path, { cookie, body } = {}) {
    return fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: { ...(body && { "Content-Type": "application/json", Origin: base }), ...(cookie && { Cookie: cookie }) },
      body: body && JSON.stringify(body)
    });
  }
  async function owner(companyName, email) {
    const response = await call("/api/team-sign-up", { body: { companyName, email, password: testPassword } });
    assert.equal(response.status, 201);
    return { accountId: (await response.json()).session.user.id, cookie: response.headers.get("set-cookie").split(";")[0] };
  }
  const first = await owner("First Company", "first-owner@example.test");
  const other = await owner("Other Company", "second-owner@example.test");
  for (const [email, code] of [[admin.email, "legacy_credentials"], ["first-owner@example.test", "invalid_credentials"]]) {
    const response = await call("/api/sign-in", { body: { email, password: "wrong password" } });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, code);
  }
  const pendingFields = { accountId: first.accountId, name: "Pending Employee", email: pendingIdentity.email, role: "Employee" };
  assert.equal((await call("/api/team-invitations", {
    cookie: first.cookie, body: { ...pendingFields, password: testPassword }
  })).status, 400);
  const pendingInvite = await call("/api/team-invitations", { cookie: first.cookie, body: pendingFields });
  assert.equal(pendingInvite.status, 201);
  const { id: pendingId } = await pendingInvite.json();
  const pendingLogin = { body: { email: pendingIdentity.email, password: testPassword } };
  assert.equal((await call("/api/sign-in", pendingLogin)).status, 401);
  pendingIdentity.user_metadata = { team_connect_invitation: pendingId };
  assert.equal((await call("/api/sign-in", {
    body: { ...pendingLogin.body, password: "wrong password" }
  })).status, 401);
  const pendingJoined = await call("/api/sign-in", pendingLogin);
  assert.equal(pendingJoined.status, 200);
  const pendingMemberId = (await pendingJoined.json()).session.user.id;
  const created = await call("/api/team-invitations", {
    cookie: first.cookie,
    body: { accountId: first.accountId, name: "New Employee", email: identity.email, role: "Employee" }
  });
  assert.equal(created.status, 201);
  const { id: invitationId } = await created.json();
  assert.equal((await call("/api/team-invitations/send", {
    cookie: other.cookie, body: { accountId: other.accountId, invitationId }
  })).status, 403);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await call("/api/team-invitations/send", {
      cookie: first.cookie, body: { accountId: first.accountId, invitationId, email: "ignored@example.test" }
    })).status, 200);
  }
  assert.equal(delivery.length, 1);
  assert.deepEqual(delivery[0].message.to, [identity.email]);
  assert.match(delivery[0].message.text, /first-owner invited you to join First Company/);
  assert.ok(delivery[0].message.text.includes(siteUrl + "request-access/?join=" + invitationId));
  assert.equal(delivery[0].headers["Idempotency-Key"], "team-connect-invite/" + invitationId);
  assert.doesNotMatch(await (await call("/js/backendConfig.js")).text(), /mail-secret|sb_secret_/);
  assert.equal((await call("/api/team-sign-up", { body: { invitationId, email: identity.email, password: testPassword } })).status, 409);
  assert.equal((await call("/api/team-invitation-check", { body: { invitationId, email: identity.email } })).status, 200);
  for (const accessToken of ["wrong-email", "pending-confirmation"]) {
    assert.equal((await call("/api/team-invitation-accept", { body: { invitationId, accessToken } })).status, 403);
  }
  const credentials = { email: identity.email, password: testPassword };
  identity.email_confirmed_at = null;
  const unconfirmed = await call("/api/sign-in", { body: { ...credentials, invitationId } });
  assert.equal(unconfirmed.status, 403);
  assert.equal((await unconfirmed.json()).code, "email_not_confirmed");
  identity.email_confirmed_at = time;
  const accepted = await call("/api/team-invitation-accept", {
    cookie: other.cookie, body: { invitationId, accessToken: "verified" }
  });
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { email: identity.email, ownerName: "first-owner", workspaceName: "First Company" });
  assert.equal(accepted.headers.get("set-cookie"), null);
  assert.equal((await (await call("/api/session", { cookie: other.cookie })).json()).session.user.id, other.accountId);
  const login = await call("/api/sign-in", { body: credentials });
  assert.equal(login.status, 200);
  const memberId = (await login.json()).session.user.id;
  const roster = await (await call("/api/team", { cookie: first.cookie })).json();
  assert.deepEqual(roster.invitations, []);
  assert.equal(roster.members.find(member => member.id === memberId).email, identity.email);
  assert.equal(roster.members.find(member => member.id === pendingMemberId).email, pendingIdentity.email);
  assert.equal(roster.members.find(member => member.id === memberId).supabaseAuth, true);

  const remove = ({ accountId, cookie }, memberId) => call("/api/team-members/remove", { cookie, body: { accountId, memberId } });
  const memberCookie = login.headers.get("set-cookie").split(";")[0];
  assert.equal((await remove(other, memberId)).status, 404);
  assert.equal((await remove({ accountId: memberId, cookie: memberCookie }, pendingMemberId)).status, 403);
  assert.deepEqual(deletions, []);
  const failedRemoval = await remove(first, memberId);
  assert.equal(failedRemoval.status, 502);
  assert.equal((await failedRemoval.json()).code, "auth_member_delete_failed");
  assert.equal((await call("/api/team", { cookie: memberCookie })).status, 200);

  deleteStatus = 200;
  assert.equal((await remove(first, memberId)).status, 200);
  assert.equal((await call("/api/team", { cookie: memberCookie })).status, 401);
  deleteStatus = 404;
  assert.equal((await remove(first, pendingMemberId)).status, 200);
  assert.deepEqual(deletions, [identity.id, identity.id, pendingIdentity.id]);
  const updatedRoster = await (await call("/api/team", { cookie: first.cookie })).json();
  assert.deepEqual(updatedRoster.members.map(member => member.id), [first.accountId]);

  const existingInvite = await call("/api/team-invitations", {
    cookie: other.cookie, body: { ...pendingFields, accountId: other.accountId, email: existingIdentity.email }
  });
  assert.equal(existingInvite.status, 201);
  const existingLogin = await call("/api/sign-in", {
    cookie: first.cookie, body: { email: existingIdentity.email, password: testPassword, invitationId: (await existingInvite.json()).id }
  });
  assert.equal(existingLogin.status, 200);
  const existingCookie = existingLogin.headers.get("set-cookie").split(";")[0];
  assert.equal((await (await call("/api/team", { cookie: existingCookie })).json()).name, "Other Company");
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
    TEAM_CONNECT_BACKEND: "supabase",
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_PUBLISHABLE_KEY: "sb_publishable_example_key_for_test",
    SUPABASE_SECRET_KEY: "private-test-key"
  };
  const config = backendConfig(env);
  assert.deepEqual(config, { backend: "supabase", url: env.SUPABASE_URL, publishableKey: env.SUPABASE_PUBLISHABLE_KEY });
  assert.deepEqual(backendConfig({ ...env, TEAM_CONNECT_BACKEND: "sqlite" }), {
    backend: "sqlite", invitationAuth: { url: env.SUPABASE_URL, publishableKey: env.SUPABASE_PUBLISHABLE_KEY }
  });
  assert.equal(backendConfig({ SUPABASE_URL: env.SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY: env.SUPABASE_PUBLISHABLE_KEY }).backend, "sqlite");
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
    fetch(origin + "/js/supabase-sdk.js", options),
    fetch(origin + "/api/session", options)
  ]);
  const source = await configResponse.text();
  assert.match(source, /"backend":"supabase"/);
  assert.match(source, /sb_publishable_example_key_for_test/);
  assert.doesNotMatch(source, /private-test-key/);
  assert.equal(sdk.status, 200);
  assert.match(sdk.headers.get("Content-Type"), /javascript/);
  assert.match(await sdk.text(), /createClient/);
  assert.equal(sqlite.status, 404);
});
