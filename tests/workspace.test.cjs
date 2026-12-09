const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const { openDatabase } = require("../server/database.cjs");
const sources = ["js/data/cloudWorkspace.js", "js/adminSettings.js", "js/app.js"]
  .map(file => readFileSync(file, "utf8"));
const workspaceKey = "teamconnect.workspace.v1";
const adminId = "user-arnav";
const arnavId = "employee-arnav";
const parthId = "employee-parth";

function localHistory() {
  const messages = [{
    id: "message-1", authorId: adminId, authorName: "Admin",
    text: "Existing history", createdAt: "2026-11-24T08:00:00Z"
  }];
  const channels = [
    { id: "general", name: "general", messages, draft: "" },
    { id: "planning", name: "planning", messages: [], draft: "" }
  ];
  return { version: 1, defaultsRemoved: true, activeServerId: "server", servers: [
    { id: "server", name: "TeamConnect", channels, activeChannelId: "general" }
  ] };
}

function boot({ saved = new Map([[workspaceKey, JSON.stringify(localHistory())]]), failWrites = false, sdk, legacySdk, backend = "sqlite", showLocalHistory = true, privacyDocuments, pageUrl, replaceState } = {}) {
  class Element {
    constructor() {
      this.children = [];
      this.listeners = {};
      this.attributes = {};
      this.value = "";
      this.textContent = "";
      this.classes = new Set();
      this.style = {};
      this.dataset = {};
      this.files = [];
      this.hidden = true;
      this.open = false;
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.clientHeight = 0;
    }
    append(...children) { this.children.push(...children); }
    insertBefore(child, reference) {
      this.children = this.children.filter(element => element !== child);
      const index = this.children.indexOf(reference);
      this.children.splice(index < 0 ? this.children.length : index, 0, child);
    }
    replaceChildren(...children) { this.children = children; }
    setAttribute(key, value) { this.attributes[key] = value; }
    removeAttribute(key) { delete this.attributes[key]; }
    remove() {}
    addEventListener(key, fn) { this.listeners[key] = fn; }
    fire(key, extra = {}) {
      this.lastEvent = this.listeners[key]?.({ preventDefault() {}, ...extra });
      return this.lastEvent;
    }
    focus() {}
    reset() {}
    getClientRects() { return []; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    requestSubmit() { return this.fire("submit"); }
    querySelector() { return this.button ||= new Element(); }
    querySelectorAll() { return []; }
    get classList() {
      return {
        add: value => this.classes.add(value),
        contains: value => this.classes.has(value),
        remove: value => this.classes.delete(value),
        toggle: value => this.classes.has(value) ? (this.classes.delete(value), false) : (this.classes.add(value), true)
      };
    }
  }
  const elements = {};
  const document = {
    documentElement: new Element(),
    querySelector: selector => selector === "#change-password-form"
      ? elements["#admin-results"]?.children.find(element => element.id === "change-password-form")
      : elements[selector] ||= new Element(),
    querySelectorAll: () => [],
    createElement: () => new Element(),
    addEventListener() {}
  };
  let blockWrites = false;
  const storage = {
    getItem: key => saved.get(key) ?? null,
    removeItem: key => saved.delete(key),
    setItem: (key, value) => {
      if (blockWrites) throw Error("Storage full");
      saved.set(key, value);
    }
  };
  const oldSession = new Map([["teamconnect.demo-session.v2", adminId]]);
  const context = vm.createContext({
    document, localStorage: storage,
    sessionStorage: { getItem: key => oldSession.get(key), removeItem: key => oldSession.delete(key) },
    window: { addEventListener() {}, confirm: () => true, location: pageUrl && new URL(pageUrl), history: { replaceState } },
    crypto: require("node:crypto").webcrypto,
    structuredClone, URL, setTimeout, clearTimeout, setInterval() {},
    teamConnectConfig: sdk && { backend, privacyDocuments, invitationAuth: legacySdk && { url: "https://example.supabase.co" } },
    teamConnectTestBackend: sdk,
    createSupabaseWorkspace: legacySdk && (async () => legacySdk)
  });
  sources.forEach(source => vm.runInContext(source, context));
  const run = code => vm.runInContext(code, context);
  if (!sdk && showLocalHistory) run('changeSession(loadUser("user-arnav"))');
  blockWrites = failWrites;
  return {
    elements, saved, oldSession, run,
    click: selector => document.querySelector(selector).fire("click"),
    async signIn(email, password = "test-password") {
      document.querySelector("#demo-account").value = email;
      document.querySelector("#sign-in-password").value = password;
      await elements["#demo-sign-in-form"].fire("submit");
    },
    async create(mode, name) {
      await this.click(mode === "server" ? "#add-server" : "#add-channel");
      elements["#entity-name"].value = name;
      await elements["#create-form"].fire("submit");
    },
    type(value) {
      elements["#message-input"].value = value;
      elements["#message-input"].fire("input");
    },
    async send(value) {
      this.type(value);
      await elements["#message-form"].fire("submit");
    },
    state: () => sdk ? JSON.parse(run("JSON.stringify(state)")) : JSON.parse(saved.get(workspaceKey))
  };
}

test("retired browser credentials are removed and local history is preserved", async () => {
  const history = JSON.stringify(localHistory());
  const saved = new Map([[workspaceKey, history], ["teamconnect.password.v1", "old-admin-hash"],
    ["teamconnect.password.v1.employee-arnav", "old-employee-hash"]]);
  const app = boot({ saved, showLocalHistory: false });
  assert.equal(app.saved.has("teamconnect.password.v1"), false);
  assert.equal(app.saved.has("teamconnect.password.v1.employee-arnav"), false);
  assert.equal(app.oldSession.size, 0);
  assert.equal(app.saved.get(workspaceKey), history);
  assert.equal(app.elements["#sign-in-submit"].disabled, true);
  assert.equal(app.run("currentUser"), null);
});

test("servers isolate history and drafts and restore the selected channel locally", async () => {
  const app = boot();
  app.type("Original draft");
  await app.create("server", "Website redesign");
  assert.equal(app.state().servers.length, 2);
  assert.deepEqual(app.state().servers[1].channels, []);
  await app.create("channel", "planning");
  await app.send("Project-specific update");
  app.type("Planning draft");
  await app.elements["#server-list"].children[0].fire("click");
  assert.equal(app.elements["#message-input"].value, "Original draft");
  assert.equal(app.state().servers[0].channels[0].messages.length, 1);
  await app.elements["#server-list"].children[1].fire("click");
  assert.equal(app.elements["#composer-label"].textContent, "#planning");
  const reloaded = boot({ saved: app.saved });
  assert.equal(reloaded.elements["#message-input"].value, "Planning draft");
  assert.equal(reloaded.state().servers[1].channels[0].messages[0].text, "Project-specific update");
});

test("server channels group messages by local day with DD Month YYYY dividers", async () => {
  const savedState = localHistory();
  const [general, planning] = savedState.servers[0].channels;
  const createMessage = (id, day) => ({ ...general.messages[0], id, text: id,
    createdAt: new Date(2026, 10, day, 12).toISOString() });
  general.messages = [createMessage("Later", 2), createMessage("First", 1), createMessage("Second", 1)];
  planning.messages = [createMessage("Planning", 3)];
  const app = boot({ saved: new Map([[workspaceKey, JSON.stringify(savedState)]]) });
  const contents = () => app.elements["#message-list"].children.map(item => item.className === "message-date-divider"
    ? [item.children[0].textContent, item.children[0].dateTime]
    : item.children[1].children[1].textContent);
  assert.deepEqual(contents(), [["01 November 2026", "2026-11-01"], "First", "Second", ["02 November 2026", "2026-11-02"], "Later"]);
  await app.elements["#channel-list"].children[1].fire("click");
  assert.deepEqual(contents(), [["03 November 2026", "2026-11-03"], "Planning"]);
});

test("the server unread indicator follows unopened channels and dates return on the next visit", async () => {
  const history = localHistory();
  const planning = history.servers[0].channels[1];
  planning.messages = [1, 2].map(n => ({
    ...history.servers[0].channels[0].messages[0], id: "incoming-" + n, authorId: parthId
  }));
  const app = boot({ saved: new Map([[workspaceKey, JSON.stringify(history)]]) });
  const channels = app.elements["#channel-list"];
  const server = () => app.elements["#server-list"].children[0];
  const divider = () => app.elements["#message-list"].children[0].children[0].textContent;
  assert.equal(server().dataset.unread, "true");
  assert.equal(server().attributes["aria-label"], `${history.servers[0].name}, unread messages`);
  assert.equal(server().children.length, 0);
  assert.equal(channels.children[1].children.at(-1).className, "channel-unread-dot");
  await channels.children[1].fire("click");
  assert.equal(divider(), "New Messages");
  assert.equal(server().dataset.unread, undefined);
  app.run("render()");
  assert.equal(divider(), "New Messages");
  await channels.children[0].fire("click");
  await channels.children[1].fire("click");
  assert.match(divider(), /November 2026/);
  const reopened = boot({ saved: app.saved });
  assert.equal(reopened.elements["#server-list"].children[0].dataset.unread, undefined);
});

test("custom channels normalize names, reject duplicates and invalid names, and isolate messages", async () => {
  const app = boot();
  await app.create("channel", "Design Feedback");
  assert.equal(app.elements["#composer-label"].textContent, "#design-feedback");
  await app.send("<script>alert('hello')</script>");
  assert.equal(app.state().servers[0].channels[2].messages[0].text, "<script>alert('hello')</script>");
  await app.create("channel", "Design Feedback");
  assert.match(app.elements["#dialog-error"].textContent, /already exists/);
  await app.create("channel", "---");
  assert.match(app.elements["#dialog-error"].textContent, /letters, numbers, and single hyphens/);
  assert.equal(app.state().servers[0].channels[0].messages.length, 1);
});

test("keeps existing workspace history while removing built-in sample messages", () => {
  const history = localHistory();
  history.defaultsRemoved = false;
  history.servers[0].channels[0].messages.push({
    id: "sample-2", authorId: adminId, authorName: "Admin",
    text: "Sample message", createdAt: "2026-11-24T10:00:00Z"
  });
  const app = boot({ saved: new Map([[workspaceKey, JSON.stringify(history)]]) });
  assert.deepEqual(app.state().servers[0].channels[0].messages.map(message => message.text), ["Existing history"]);
});

test("keeps malformed saved data intact and disables writes", () => {
  const saved = new Map([[workspaceKey, "{broken"]]);
  const app = boot({ saved });
  assert.equal(app.saved.get(workspaceKey), "{broken");
  assert.equal(app.elements["#message-input"].disabled, true);
  assert.match(app.elements["#workspace-error"].textContent, /stored data has been kept/);
});

test("storage failures preserve messages and unsent input", async () => {
  const broken = boot({ failWrites: true });
  await broken.send("Keep my text");
  assert.equal(broken.elements["#message-input"].value, "Keep my text");
  assert.equal(broken.state().servers[0].channels[0].messages.length, 1);
  assert.match(broken.elements["#workspace-error"].textContent, /could not be saved/);
});

test("keyboard sends messages and mobile navigation opens and closes", async () => {
  const app = boot();
  app.type("Keyboard message");
  app.elements["#message-input"].fire("keydown", { key: "Enter", shiftKey: false, isComposing: false });
  await app.elements["#message-form"].lastEvent;
  assert.equal(app.state().servers[0].channels[0].messages.at(-1).text, "Keyboard message");
  await app.click("#menu-button");
  assert.equal(app.elements["#menu-button"].attributes["aria-expanded"], "true");
  await app.elements["#channel-list"].children[1].fire("click");
  assert.equal(app.elements["#menu-button"].attributes["aria-expanded"], "false");
});

function fakeBackend(directMessages = []) {
  const accounts = {
    [adminId]: { name: "Admin", email: "admin@example.test", role: "Workspace Admin" },
    [arnavId]: { name: "Arnav", email: "arnav@example.test", role: "Employee" },
    [parthId]: { name: "Parth", email: "", role: "Employee" }
  };
  const records = new Map();
  const deletedServers = new Set();
  const callbacks = new Set();
  let revision = 0;
  let loseResponse = false;
  return {
    loseResponse() { loseResponse = true; },
    sdk(account, authId) {
      return {
        async signIn(email, password) {
          if (email !== accounts[account].email || password !== "test-password") {
            throw Object.assign(new Error("Wrong credentials"), { code: "invalid_credentials" });
          }
          return { session: { user: { id: authId ?? account } } };
        },
        onAuthChange() {},
        snapshot: async () => ({
          account, authId, accounts, revision, directMessages,
          deletedServerIds: account === adminId ? [...deletedServers] : [],
          records: structuredClone([...records.values()].flatMap(record => {
            const { kind, data } = record;
            if (kind === "channel" && account !== adminId) {
              const { deniedMemberIds, ...channel } = data;
              if (deniedMemberIds?.includes(account)) channel.locked = true;
              return [{ ...record, data: channel }];
            }
            const channel = records.get("channel:" + data.channelId)?.data;
            if (channel?.deniedMemberIds?.includes(account) || (kind === "draft" && data.owner !== account)) return [];
            return [record];
          }))
        }),
        async sendDirectMessage({ id, senderId, recipientId, text }) {
          assert.equal(senderId, account);
          const previous = directMessages.find(message => message.id === id);
          if (previous) return previous;
          const message = { id, authorId: account, authorName: accounts[account].name, recipientId, text, createdAt: new Date().toISOString() };
          directMessages.push(message);
          revision += 1;
          callbacks.forEach(refresh => refresh());
          if (loseResponse) {
            loseResponse = false;
            throw new Error("Connection dropped after sending");
          }
          return message;
        },
        commit: async changes => {
          for (const { kind, id, after } of changes) {
            const key = kind + ":" + id;
            if (after) records.set(key, { kind, id, data: structuredClone(after) });
            else {
              if (kind === "server" && records.has(key)) deletedServers.add(id);
              records.delete(key);
            }
          }
          revision += 1;
          callbacks.forEach(refresh => refresh());
          if (loseResponse) {
            loseResponse = false;
            throw new Error("Connection dropped after commit");
          }
        },
        async deleteActivityLog(serverId) {
          assert.equal(account, adminId);
          assert.ok(deletedServers.has(serverId) && !records.has("server:" + serverId));
          for (const [key, record] of records) {
            if (record.kind === "event" && record.data.serverId === serverId) records.delete(key);
          }
          revision += 1;
          callbacks.forEach(refresh => refresh());
        },
        revision: async () => revision,
        subscribe(_id, refresh) {
          callbacks.add(refresh);
          refresh();
          return () => callbacks.delete(refresh);
        }
      };
    }
  };
}

const pendingUi = () => new Promise(resolve => setImmediate(resolve));

test("a registered workspace owner can create a server and use its channels after signing back in", async t => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const email = "owner@example.test";
  const password = "test-owner-password";
  const { id: ownerId } = await db.signUp({ email, password, companyName: "New Workspace" });
  assert.notEqual(ownerId, adminId);
  let owner;
  const sdk = {
    async signIn(address, secret) {
      owner = await db.verifyPassword(address, secret);
      return { session: { user: { id: owner.id } } };
    },
    onAuthChange() {},
    snapshot: async () => db.snapshot(owner),
    revision: async () => db.snapshot(owner).revision,
    commit: async changes => db.commit(owner, changes),
    subscribe() { return () => {}; }
  };
  const app = boot({ sdk });
  await app.signIn(email, password);
  await app.create("server", "Project Team");
  assert.equal(app.elements["#create-dialog"].open, false);
  const server = app.state().servers[0];
  assert.deepEqual(server.memberIds, [ownerId]);
  await app.create("channel", "general");
  await app.send("Welcome to Project Team.");

  const reopened = boot({ sdk });
  await reopened.signIn(email, password);
  const [persisted] = reopened.state().servers;
  assert.equal(persisted.id, server.id);
  assert.equal(persisted.name, "Project Team");
  assert.equal(persisted.channels[0].name, "general");
  assert.equal(persisted.channels[0].messages[0].text, "Welcome to Project Team.");
});

test("a new page requires a password even if the backend reports an existing session", async () => {
  const sdk = fakeBackend().sdk(adminId);
  const existingSession = { user: { id: adminId } };
  let authChanged;
  sdk.getSession = async () => existingSession;
  sdk.onAuthChange = callback => { authChanged = callback; };
  const app = boot({ sdk });
  await pendingUi();
  await app.signIn("admin@example.test");
  assert.equal(app.run("currentUser.id"), adminId);

  const reopened = boot({ sdk });
  authChanged("SIGNED_IN", existingSession);
  await pendingUi();
  assert.equal(reopened.run("currentUser"), null);
  await reopened.signIn("admin@example.test", "wrong");
  assert.equal(reopened.run("currentUser"), null);
  assert.match(reopened.elements["#sign-in-error"].textContent, /incorrect/);
  await reopened.signIn("admin@example.test");
  assert.equal(reopened.run("currentUser.id"), adminId);
  assert.equal(reopened.elements["#sign-in-password"].value, "");
  authChanged("SIGNED_IN", { user: { id: arnavId } });
  await pendingUi();
  assert.equal(reopened.run("currentUser"), null);
});

test("main sign-in explains email confirmation and forwards the invitation with credentials", async () => {
  const sdk = fakeBackend().sdk(arnavId);
  const signIn = sdk.signIn;
  const attempts = [];
  const paths = [];
  sdk.signIn = async (email, password, invitationId) => {
    attempts.push({ email, password, invitationId });
    return signIn(email, password);
  };
  const invitationId = "aa7cf432-b857-4f03-a363-318ab9639542";
  const app = boot({ sdk, pageUrl: `https://example.test/sign-in/?invite=confirm-email&join=${invitationId}`,
    replaceState: (_state, _title, path) => paths.push(path) });
  assert.equal(app.run("currentUser"), null);
  assert.match(app.elements["#sign-in-notice"].textContent, /Check your email/);
  await app.signIn("arnav@example.test");
  assert.deepEqual(attempts, [{ email: "arnav@example.test", password: "test-password", invitationId }]);
  assert.equal(app.run("currentUser.id"), arnavId);
  assert.equal(app.elements["#sign-in-notice"].hidden, true);
  assert.deepEqual(paths, ["/sign-in/"]);
});

test("main sign-in opens old Supabase workspaces and still uses SQLite for current team accounts", async () => {
  const sdk = fakeBackend().sdk(arnavId);
  const legacySdk = fakeBackend().sdk(adminId, "ff38e364-dc01-4ef8-903a-99a48e84df5e");
  const signIn = sdk.signIn;
  const legacySignIn = legacySdk.signIn;
  const legacyAttempts = [];
  sdk.signIn = async (email, password) => {
    if (email === "admin@example.test") throw Object.assign(new Error("Use legacy Auth"), { code: "legacy_credentials" });
    return signIn(email, password);
  };
  legacySdk.signIn = async (email, password) => {
    legacyAttempts.push(email);
    return legacySignIn(email, password);
  };
  legacySdk.signOut = async () => {};
  const app = boot({ sdk, legacySdk });
  await app.signIn("admin@example.test", "wrong password");
  assert.equal(app.run("currentUser"), null);
  assert.match(app.elements["#sign-in-error"].textContent, /incorrect/);
  await app.signIn("admin@example.test");
  assert.equal(app.run("currentUser.id"), adminId);
  assert.equal(app.run("cloud === legacyCloud"), true);
  await app.click("#log-out");
  await app.signIn("arnav@example.test", "wrong password");
  assert.equal(app.run("currentUser"), null);
  await app.signIn("arnav@example.test");
  assert.equal(app.run("currentUser.id"), arnavId);
  assert.equal(app.run("cloud === primaryCloud"), true);
  assert.deepEqual(legacyAttempts, ["admin@example.test", "admin@example.test"]);
});

test("employees can open Data & Privacy, change their own password, and view published policy links", async () => {
  const sdk = fakeBackend().sdk(arnavId);
  const changed = [];
  sdk.changePassword = async (...fields) => changed.push(fields);
  const terms = "https://example.test/terms";
  const employee = boot({ sdk, privacyDocuments: { terms } });
  await employee.signIn("arnav@example.test");
  assert.equal(employee.elements["#admin-menu-2"].hidden, false);
  assert.equal(employee.elements["#admin-menu-1"].hidden, true);
  await employee.click("#admin-open-2");
  assert.equal(employee.elements["#admin-title"].textContent, "Data & Privacy");
  const [, form, footer] = employee.elements["#admin-results"].children;
  form.isConnected = true;
  const [current, next, confirmation] = form.children[0].children;
  current.children[1].children[0].value = "test-password";
  next.children[1].children[0].value = "new-test-password";
  confirmation.children[1].value = "new-test-password";
  await form.fire("submit");
  assert.deepEqual(changed, [["arnav@example.test", "test-password", "new-test-password"]]);
  assert.match(employee.elements["#admin-status"].textContent, /Password changed/);
  const [termsRow, privacyRow] = footer.children;
  assert.equal(termsRow.children[1].href, terms);
  assert.equal(termsRow.children[1].target, "_blank");
  assert.equal(privacyRow.children[1].href, "/privacy/");
  assert.equal(privacyRow.children[1].target, "_blank");
});

test("Supabase uses in-memory auth and clears the previously saved session", async () => {
  const key = "sb-example-auth-token";
  const saved = new Map([[key, "old-session"], [workspaceKey, "history"]]);
  const client = {};
  const context = vm.createContext({
    URL,
    localStorage: { removeItem: key => saved.delete(key) },
    document: { createElement: () => ({}), head: { append(script) {
      // The SDK must resolve at the site root, including from the sign-in route.
      assert.equal(new URL(script.src, "http://localhost/sign-in/").pathname, "/js/supabase-sdk.js");
      script.onload();
    } } },
    supabase: { createClient(url, publishableKey, { auth }) {
      assert.equal(auth.persistSession, false);
      assert.equal(auth.detectSessionInUrl, false);
      assert.equal(saved.has(key), false);
      return client;
    } }
  });
  vm.runInContext(readFileSync("js/data/supabaseWorkspace.js", "utf8"), context);
  await context.createSupabaseWorkspace({ url: "https://example.supabase.co", publishableKey: "test-key" });
  assert.equal(saved.get(workspaceKey), "history");
});

test("cloud sign-in opens Direct Messages for both roles and leaves servers unselected", async () => {
  const directMessages = [
    { id: "first", authorId: adminId, authorName: "Admin", recipientId: arnavId, text: "Hello", createdAt: "2026-11-28T09:00:00Z" },
    { id: "reply", authorId: arnavId, authorName: "Arnav", recipientId: adminId, text: "Hi", createdAt: "2026-11-29T09:01:00Z" },
    { id: "other", authorId: arnavId, authorName: "Arnav", recipientId: parthId, text: "Private", createdAt: "2026-11-29T09:02:00Z" }
  ];
  const backend = fakeBackend(directMessages);
  const setup = boot({ sdk: backend.sdk(adminId) });
  await setup.signIn("admin@example.test");
  await setup.create("server", "Launch");
  await setup.create("channel", "general");
  setup.run("openAddMember(activeServer().id)");
  setup.elements["#member-email"].value = "arnav@example.test";
  await setup.elements["#add-member-form"].fire("submit");

  for (const [account, email, name, peers] of [
    [adminId, "admin@example.test", "Admin", ["Arnav"]],
    [arnavId, "arnav@example.test", "Arnav", ["Parth", "Admin"]]
  ]) {
    const app = boot({ sdk: backend.sdk(account) });
    await app.signIn(email);
    await pendingUi();
    const servers = app.elements["#server-list"];
    assert.equal(servers.children.length, 1);
    assert.equal(servers.children[0].attributes["aria-pressed"], "false");
    assert.equal(app.elements["#profile-name"].textContent, name);
    assert.equal(app.elements["#sidebar"].dataset.view, "direct-messages");
    await app.click("#profile-trigger");
    assert.equal(app.elements["#profile-menu"].hidden, false);
    await app.click("#profile-trigger");
    assert.equal(app.elements["#profile-menu"].hidden, true);
    assert.equal(app.elements["#direct-message-navigation"].hidden, false);
    assert.equal(app.elements[".channel-navigation"].hidden, true);
    assert.equal(app.elements["#direct-message-home"].hidden, true);
    assert.equal(app.elements["#direct-message-empty"].hidden, true);
    const list = app.elements["#direct-message-list"];
    assert.deepEqual(list.children.map(button => button.children[1].textContent), peers);
    assert.deepEqual(list.children.filter(button => button.dataset.unread === "true").map(button => button.children[1].textContent), [peers.at(-1)]);
    await list.children.at(-1).fire("click");
    assert.equal(app.elements["#direct-message-heading"].textContent, peers.at(-1));
    assert.equal(app.elements["#direct-message-avatar"].hidden, false);
    const thread = app.elements["#message-list"].children;
    assert.deepEqual(thread.map(item => item.className === "message-date-divider" ? "date" : item.children[1].children[1].textContent),
      ["date", "Hello", "date", "Hi"]);
    assert.equal(list.children.at(-1).dataset.unread, undefined);
    const reopened = boot({ sdk: backend.sdk(account), saved: app.saved });
    await reopened.signIn(email);
    assert.equal(reopened.elements["#direct-message-list"].children.at(-1).dataset.unread, undefined);

    await app.click("#add-direct-message");
    assert.equal(app.elements["#direct-message-dialog"].open, true);
    await app.click("#close-direct-message");
    assert.equal(app.elements["#direct-message-dialog"].open, false);
    await servers.children[0].fire("click");
    assert.equal(app.elements["#direct-message-navigation"].hidden, false);
    assert.equal(app.elements[".channel-navigation"].hidden, false);
    assert.equal(servers.children[0].attributes["aria-pressed"], "true");
    assert.equal(app.elements["#sidebar"].dataset.view, "channels");
    assert.equal(app.elements["#composer-label"].textContent, "#general");
    app.type("A channel draft");
    await app.click("#add-direct-message");
    assert.equal(app.elements["#direct-message-dialog"].open, true);
    await app.click("#close-direct-message");
    await list.children.at(-1).fire("click");
    assert.equal(app.elements["#direct-message-heading"].textContent, peers.at(-1));
    assert.equal(app.elements["#composer-label"].textContent, `Message ${peers.at(-1)}`);
    assert.equal(servers.children[0].attributes["aria-pressed"], "true");
    assert.equal(app.elements[".channel-navigation"].hidden, false);
    const channelList = app.elements["#channel-list"];
    assert.equal(channelList.children[0].attributes["aria-current"], undefined);
    await channelList.children[0].fire("click");
    assert.equal(app.elements["#direct-message-home"].hidden, true);
    assert.equal(channelList.children[0].attributes["aria-current"], "page");
    assert.equal(app.elements["#message-input"].value, "A channel draft");
    await app.click("#open-direct-messages");
    assert.equal(app.elements["#profile-name"].textContent, name);
    assert.equal(app.elements["#sidebar"].dataset.view, "direct-messages");
    assert.equal(app.elements["#direct-message-home"].hidden, true);
    assert.equal(servers.children[0].attributes["aria-pressed"], "false");
  }
});

test("Direct Messages search shows matching names with their emails and opens the selected person", async () => {
  const sdk = fakeBackend().sdk(adminId);
  const arnav = { id: arnavId, name: "Sam Patel", email: "first@example.test" };
  const parth = { id: parthId, name: "Sam Patel", email: "second@example.test" };
  sdk.searchPeople = async query => query === "Sam" ? [arnav, parth] : [parth];
  const app = boot({ sdk });
  await app.signIn("admin@example.test");
  await app.click("#add-direct-message");
  const search = app.elements["#direct-message-search"];
  const results = app.elements["#direct-message-search-results"];
  const typeSearch = async value => {
    search.value = value;
    search.fire("input");
    await new Promise(resolve => setTimeout(resolve, 200));
  };
  await typeSearch(" Sam ");
  const labels = results.children.map(row => row.children[0].children[1].children.map(entry => entry.textContent));
  assert.deepEqual(labels, [["Sam Patel", "first@example.test"], ["Sam Patel", "second@example.test"]]);
  await typeSearch("second@example.test");
  assert.equal(results.children.length, 1);
  await results.children[0].children[0].fire("click");
  assert.equal(app.elements["#direct-message-dialog"].open, false);
  assert.equal(app.run("selectedDirectMessagePeer.id"), parthId);
  assert.equal(app.elements["#direct-message-heading"].textContent, "Sam Patel");
  assert.equal(app.elements["#direct-message-empty"].textContent, "No messages yet.");
  assert.equal(app.elements["#message-input"].disabled, false);
  assert.equal(app.elements["#direct-message-list"].children.length, 0);
});

test("a first direct message opens a live conversation and retrying does not duplicate it", async () => {
  const backend = fakeBackend();
  const admin = boot({ sdk: backend.sdk(adminId) });
  const employee = boot({ sdk: backend.sdk(arnavId) });
  await admin.signIn("admin@example.test");
  await employee.signIn("arnav@example.test");

  admin.run(`openDirectConversation(loadUser("${arnavId}"))`);
  const adminList = admin.elements["#direct-message-list"];
  const employeeList = employee.elements["#direct-message-list"];
  assert.equal(adminList.children.length, 0);
  backend.loseResponse();
  await admin.send("First direct message");
  await pendingUi();
  assert.equal(admin.elements["#message-input"].value, "First direct message");
  assert.match(admin.elements["#message-error"].textContent, /Could not send/);
  assert.equal(employeeList.children[0].dataset.unread, "true");
  assert.equal(employeeList.children[0].children[1].textContent, "Admin");

  await admin.elements["#message-form"].fire("submit");
  await pendingUi();
  assert.equal(admin.state().directMessages.length, 1);
  assert.equal(adminList.children[0].children[1].textContent, "Arnav");
  assert.equal(admin.elements["#message-input"].value, "");
  admin.type("Still typing in this conversation");
  await employeeList.children[0].fire("click");
  await employee.send("Reply in real time");
  await pendingUi();
  assert.deepEqual(admin.state().directMessages.map(message => message.text), ["First direct message", "Reply in real time"]);
  assert.equal(admin.elements["#message-input"].value, "Still typing in this conversation");

  const reopened = boot({ sdk: backend.sdk(arnavId) });
  await reopened.signIn("arnav@example.test");
  assert.equal(reopened.elements["#direct-message-list"].children[0].children[1].textContent, "Admin");
});

test("cloud browsers exchange messages, retain local draft input, and reload saved history", async () => {
  const backend = fakeBackend();
  const admin = boot({ sdk: backend.sdk(adminId) });
  await admin.signIn("admin@example.test");
  await admin.create("server", "Launch");
  await admin.create("channel", "general");
  admin.run("openAddMember(activeServer().id)");
  admin.elements["#member-email"].value = "arnav@example.test";
  await admin.elements["#add-member-form"].fire("submit");
  const employee = boot({ sdk: backend.sdk(arnavId) });
  await employee.signIn("arnav@example.test");
  await employee.elements["#server-list"].children[0].fire("click");

  employee.type("Still typing");
  await admin.send("Hello from Chrome");
  await pendingUi();
  assert.equal(employee.state().servers[0].channels[0].messages[0].text, "Hello from Chrome");
  assert.equal(employee.elements["#message-input"].value, "Still typing");
  await employee.send("Hello from Firefox");
  await pendingUi();
  assert.deepEqual(admin.state().servers[0].channels[0].messages.map(message => message.text).sort(),
    ["Hello from Chrome", "Hello from Firefox"]);

  const fresh = boot({ sdk: backend.sdk(arnavId), saved: new Map() });
  await fresh.signIn("arnav@example.test");
  assert.equal(fresh.state().servers[0].channels[0].messages.length, 2);
  assert.equal(fresh.saved.has(workspaceKey), false);
});

test("Member Access revokes an open channel, shows the lock dialog, and restores access", async () => {
  const backend = fakeBackend();
  const admin = boot({ sdk: backend.sdk(adminId) });
  await admin.signIn("admin@example.test");
  await admin.create("server", "Launch");
  await admin.create("channel", "general");
  await admin.create("channel", "planning");
  await admin.send("Planning history");
  admin.run("openAddMember(activeServer().id)");
  admin.elements["#member-email"].value = "arnav@example.test";
  await admin.elements["#add-member-form"].fire("submit");

  const employee = boot({ sdk: backend.sdk(arnavId) });
  await employee.signIn("arnav@example.test");
  await employee.elements["#server-list"].children[0].fire("click");
  const employeeChannels = employee.elements["#channel-list"];
  const channelButton = (name) => employeeChannels.children.find(button => button.children[1].textContent === name);
  await channelButton("planning").fire("click");
  assert.equal(employee.elements["#composer-label"].textContent, "#planning");
  employee.type("Unsent planning draft");

  admin.run("openAdminSection(0, activeServer().id)");
  const tabs = admin.elements["#admin-controls"].children;
  assert.deepEqual(tabs.map(button => button.textContent), ["Members", "Member Access"]);
  await tabs[1].fire("click");
  const accessButton = name => {
    const permissions = admin.elements["#admin-results"].children[1];
    const row = permissions.children[1].children.find(row => row.children[0].children[0].textContent === "#" + name);
    return row.children[1];
  };
  const setAccess = async (name, allowed) => {
    const [member] = admin.elements["#admin-results"].children;
    assert.equal(member.children[0].value, arnavId);
    const button = accessButton(name);
    assert.equal(button.textContent, allowed ? "Allow access" : "Deny access");
    assert.equal(button.dataset.action, allowed ? "allow" : "deny");
    await button.fire("click");
    await pendingUi();
    assert.equal(accessButton(name).textContent, allowed ? "Deny access" : "Allow access");
    assert.equal(admin.elements["#admin-status"].textContent, "");
  };
  await setAccess("planning", false);
  assert.equal(employee.elements["#composer-label"].textContent, "#general");
  assert.equal(employee.run("pendingDrafts.size"), 0);
  assert.equal(employee.state().servers[0].channels.find(channel => channel.name === "planning").messages.length, 0);
  const locked = channelButton("planning");
  assert.equal(locked.attributes["aria-label"], "#planning (locked)");
  assert.equal(locked.children.at(-1).className, "channel-lock");
  await locked.fire("click");
  assert.equal(employee.elements["#access-denied-dialog"].open, true);
  assert.match(employee.elements["#access-denied-description"].textContent, /#planning/);
  await employee.click("#close-access-denied");
  assert.equal(employee.elements["#access-denied-dialog"].open, false);
  assert.equal(employee.elements["#composer-label"].textContent, "#general");

  await setAccess("general", false);
  assert.equal(employee.elements["#message-input"].disabled, true);
  assert.equal(employee.elements["#composer-label"].textContent, "");
  await setAccess("planning", true);
  assert.equal(employee.elements["#composer-label"].textContent, "#planning");
  assert.equal(channelButton("planning").attributes["aria-label"], undefined);
  assert.equal(employee.state().servers[0].channels.find(channel => channel.name === "planning").messages[0].text, "Planning history");
});

test("admins can view server activity and remove only a deleted server's log", async () => {
  const backend = fakeBackend();
  const admin = boot({ sdk: backend.sdk(adminId) });
  await admin.signIn("admin@example.test");
  await admin.create("server", "Keep this server");
  await admin.create("server", "Delete this server");
  const deletedId = admin.run("activeServer().id");
  await admin.run("deleteServer(activeServer().id)");
  await pendingUi();

  await admin.click("#admin-open-1");
  assert.equal(admin.elements["#admin-title"].textContent, "Activity Log");
  assert.equal(admin.elements["#manage-activity-logs"].textContent, "Manage Activity List");
  const results = admin.elements["#admin-results"];
  assert.equal(results.children[0].children.length, 3);
  await admin.click("#manage-activity-logs");
  assert.equal(admin.elements["#admin-title"].textContent, "Manage Activity List");
  const [active, deleted] = results.children;
  const activeButton = active.children[0].children[1];
  const deletedButton = deleted.children[0].children[1];
  assert.equal(deletedButton.textContent, "Delete Activity");
  assert.equal(activeButton.disabled, true);
  assert.equal(deletedButton.disabled, false);
  assert.equal(deleted.children[1].children[1].children.length, 2);
  await deletedButton.fire("click");
  await pendingUi();
  assert.equal(results.children.length, 1);
  assert.equal(admin.state().events.some(event => event.serverId === deletedId), false);
  await admin.click("#manage-activity-logs");
  assert.equal(admin.elements["#admin-title"].textContent, "Activity Log");
  assert.equal(results.children[0].children.length, 1);

  const employee = boot({ sdk: backend.sdk(arnavId) });
  await employee.signIn("arnav@example.test");
  await employee.click("#admin-open-1");
  assert.equal(employee.elements["#admin-page"].hidden, true);
});

test("retrying a send after a lost acknowledgement does not duplicate the message", async () => {
  const backend = fakeBackend();
  const app = boot({ sdk: backend.sdk(adminId) });
  await app.signIn("admin@example.test");
  await app.create("server", "Launch");
  await app.create("channel", "general");
  backend.loseResponse();
  await app.send("Only once");
  assert.equal(app.elements["#message-input"].value, "Only once");
  await app.elements["#message-form"].fire("submit");
  await pendingUi();
  assert.equal(app.state().servers[0].channels[0].messages.length, 1);
  assert.equal(app.elements["#message-input"].value, "");
});

test("Supabase sessions use the Auth UUID while messages retain the existing account ID", async () => {
  const backend = fakeBackend();
  const authId = "00000000-0000-4000-8000-000000000001";
  const options = { sdk: backend.sdk(adminId, authId), backend: "supabase" };
  const app = boot(options);
  await app.signIn("admin@example.test");
  await app.create("server", "Launch");
  await app.create("channel", "general");
  await app.send("Keep the existing author");
  await pendingUi();
  assert.equal(app.state().servers[0].channels[0].messages[0].authorId, adminId);
  const reopened = boot(options);
  await reopened.signIn("admin@example.test");
  assert.equal(reopened.state().servers[0].channels[0].messages[0].text, "Keep the existing author");
});
