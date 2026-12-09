const { DatabaseSync } = require("node:sqlite");
const { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } = require("node:crypto");
const { promisify, isDeepStrictEqual } = require("node:util");
const { mkdirSync, openSync, closeSync } = require("node:fs");
const { dirname, resolve } = require("node:path");

const accounts = [
  { id: "user-arnav", name: "Admin", email: "admin@example.test", role: "Workspace Admin" },
  { id: "employee-arnav", name: "Arnav Shaw", email: "employee-one@example.test", role: "Employee" },
  { id: "employee-parth", name: "Parth Singhal", email: "employee-two@example.test", role: "Employee" }
];
const databasePath = process.env.TEAM_CONNECT_DB || resolve(__dirname, "../.data/team-connect.sqlite");
const derive = promisify(scrypt);
const sessionLifetime = 7 * 24 * 60 * 60 * 1000;
const legacyWorkspace = "legacy";
const invitationLifetime = 7 * 24 * 60 * 60 * 1000;
const validEmail = value => text(value, 3, 254) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const dummySalt = randomBytes(16);
const hash = value => createHash("sha256").update(value).digest("hex");
const object = value => value && typeof value === "object" && !Array.isArray(value);
const text = (value, min, max) => typeof value === "string" && value.length >= min && value.length <= max;
const date = value => typeof value === "string" && Number.isFinite(Date.parse(value));

class AppError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
function requireInput(condition, message = "Invalid workspace update.") {
  if (!condition) throw new AppError(400, message);
}
function allow(condition, message = "You don't have access to make this change.") {
  if (!condition) throw new AppError(403, message);
}
function equal(left, right) {
  return isDeepStrictEqual(left, right);
}
function only(data, fields) {
  return Object.keys(data).every(key => fields.includes(key));
}
function omit(data, fields) {
  return Object.fromEntries(Object.entries(data).filter(([key]) => !fields.includes(key)));
}
function validChannelRestrictions(channel, employees) {
  if (!("deniedMemberIds" in channel)) return true;
  const ids = channel.deniedMemberIds;
  return Array.isArray(ids) && new Set(ids).size === ids.length && ids.every(id => employees.has(id));
}

function openDatabase(filename = databasePath) {
  if (filename !== ":memory:") {
    mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    closeSync(openSync(filename, "a", 0o600));
  }
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL COLLATE NOCASE UNIQUE,
      role TEXT NOT NULL CHECK (role IN ('Workspace Admin', 'Employee')),
      salt TEXT, password_hash TEXT, revision INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS direct_messages (
      id TEXT PRIMARY KEY,
      author_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      recipient_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      text TEXT NOT NULL CHECK (length(trim(text)) BETWEEN 1 AND 2000),
      created_at TEXT NOT NULL,
      CHECK (author_id <> recipient_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS direct_messages_author ON direct_messages (author_id);
    CREATE INDEX IF NOT EXISTS direct_messages_recipient ON direct_messages (recipient_id);
    CREATE INDEX IF NOT EXISTS sessions_account ON sessions(account_id);
    CREATE TABLE IF NOT EXISTS records (
      kind TEXT NOT NULL CHECK (kind IN ('server','channel','message','draft','profile','help','event')),
      id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 300),
      data TEXT NOT NULL CHECK (json_valid(data) AND json_type(data) = 'object'),
      PRIMARY KEY (kind, id)
    ) STRICT;
    `);
  transaction(() => {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'deleted_servers'").get()) return;
    db.exec(`
      CREATE TABLE deleted_servers (server_id TEXT PRIMARY KEY) STRICT;
      INSERT INTO deleted_servers (server_id)
      SELECT DISTINCT json_extract(event.data, '$.serverId') FROM records event
      WHERE event.kind = 'event' AND json_extract(event.data, '$.category') = 'Servers'
        AND json_extract(event.data, '$.action') = 'Deleted server'
        AND json_type(event.data, '$.serverId') = 'text' AND NOT EXISTS (
          SELECT 1 FROM records server WHERE server.kind = 'server' AND server.id = json_extract(event.data, '$.serverId')
        );
    `);
  });
  transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_id TEXT UNIQUE REFERENCES accounts(id)
      ) STRICT;
      INSERT OR IGNORE INTO workspaces (id, name) VALUES ('legacy', 'Team Connect');
      CREATE TABLE IF NOT EXISTS workspace_invitations (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        name TEXT NOT NULL, email TEXT NOT NULL COLLATE NOCASE,
        role TEXT NOT NULL CHECK (role IN ('Workspace Admin', 'Employee')),
        job_title TEXT NOT NULL DEFAULT '' CHECK (length(job_title) <= 80),
        expires_at INTEGER NOT NULL,
        UNIQUE (workspace_id, email)
      ) STRICT;
    `);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('workspace_invitations') WHERE name = 'job_title'").get()) {
      db.exec("ALTER TABLE workspace_invitations ADD COLUMN job_title TEXT NOT NULL DEFAULT '' CHECK (length(job_title) <= 80)");
    }
    for (const [table, column, definition] of [
      ["accounts", "auth_user_id", "TEXT"],
      ["workspace_invitations", "invited_by", "TEXT NOT NULL DEFAULT ''"],
      ["workspace_invitations", "email_sent_at", "INTEGER"]
    ]) {
      if (!db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      }
    }
    const hasWorkspace = table => db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = 'workspace_id'").get(table);
    if (!hasWorkspace("accounts")) {
      db.exec("ALTER TABLE accounts ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'legacy'");
    }
    if (!hasWorkspace("records")) {
      db.exec(`
        ALTER TABLE records RENAME TO legacy_records;
        CREATE TABLE records (
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          kind TEXT NOT NULL CHECK (kind IN ('server','channel','message','draft','profile','help','event')),
          id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 300),
          data TEXT NOT NULL CHECK (json_valid(data) AND json_type(data) = 'object'),
          PRIMARY KEY (workspace_id, kind, id)
        ) STRICT;
        INSERT INTO records SELECT 'legacy', kind, id, data FROM legacy_records;
        DROP TABLE legacy_records;
      `);
    }
    if (!hasWorkspace("deleted_servers")) {
      db.exec(`
        ALTER TABLE deleted_servers RENAME TO legacy_deleted_servers;
        CREATE TABLE deleted_servers (
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          server_id TEXT NOT NULL,
          PRIMARY KEY (workspace_id, server_id)
        ) STRICT;
        INSERT INTO deleted_servers SELECT 'legacy', server_id FROM legacy_deleted_servers;
        DROP TABLE legacy_deleted_servers;
      `);
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS accounts_workspace ON accounts (workspace_id);
      CREATE UNIQUE INDEX IF NOT EXISTS accounts_auth_user ON accounts (auth_user_id);
      CREATE INDEX IF NOT EXISTS records_workspace_server ON records (workspace_id, kind, json_extract(data, '$.serverId'));
      CREATE INDEX IF NOT EXISTS records_workspace_channel ON records (workspace_id, kind, json_extract(data, '$.channelId'));
    `);
  });
  const seed = db.prepare("INSERT OR IGNORE INTO accounts (id, name, email, role) VALUES (?, ?, ?, ?)");
  for (const account of accounts) seed.run(account.id, account.name, account.email, account.role);

  const findAccount = db.prepare("SELECT * FROM accounts WHERE id = ?");
  const findEmail = db.prepare("SELECT * FROM accounts WHERE email = ?");
  const findAuthUser = db.prepare("SELECT id FROM accounts WHERE auth_user_id = ?");
  const directory = db.prepare("SELECT id, name, email, role, auth_user_id FROM accounts WHERE workspace_id = ?");
  const selectDirectMessages = `SELECT m.id, m.author_id AS authorId, a.name AS authorName,
    m.recipient_id AS recipientId, m.text, m.created_at AS createdAt
    FROM direct_messages m JOIN accounts a ON a.id = m.author_id`;
  const directMessages = db.prepare(`${selectDirectMessages} WHERE m.author_id = ? OR m.recipient_id = ?`);
  const findDirectMessage = db.prepare(`${selectDirectMessages} WHERE m.id = ?`);
  const insertDirectMessage = db.prepare("INSERT INTO direct_messages (id, author_id, recipient_id, text, created_at) VALUES (?, ?, ?, ?, ?)");
  const readRecord = db.prepare("SELECT data FROM records WHERE workspace_id = ? AND kind = ? AND id = ?");
  const readKind = db.prepare("SELECT id, data FROM records WHERE workspace_id = ? AND kind = ?");
  const list = db.prepare("SELECT kind, id, data FROM records WHERE workspace_id = ? ORDER BY kind, id");
  const put = db.prepare(`INSERT INTO records (workspace_id, kind, id, data) VALUES (?, ?, ?, ?)
    ON CONFLICT(workspace_id,kind,id) DO UPDATE SET data = excluded.data`);
  const remove = db.prepare("DELETE FROM records WHERE workspace_id = ? AND kind = ? AND id = ?");
  const removeServer = db.prepare("DELETE FROM records WHERE workspace_id = ? AND kind IN ('channel','message','draft') AND json_extract(data, '$.serverId') = ?");
  const removeChannel = db.prepare("DELETE FROM records WHERE workspace_id = ? AND kind IN ('message','draft') AND json_extract(data, '$.channelId') = ?");
  const rememberDeletedServer = db.prepare("INSERT OR IGNORE INTO deleted_servers VALUES (?, ?)");
  const deletedServer = db.prepare("SELECT 1 FROM deleted_servers WHERE workspace_id = ? AND server_id = ?");
  const serversWithDeletableLogs = db.prepare(`SELECT DISTINCT deleted.server_id FROM deleted_servers deleted
    JOIN records event ON event.workspace_id = deleted.workspace_id AND event.kind = 'event'
      AND json_extract(event.data, '$.serverId') = deleted.server_id
    WHERE deleted.workspace_id = ? AND NOT EXISTS (
      SELECT 1 FROM records server WHERE server.workspace_id = deleted.workspace_id AND server.kind = 'server' AND server.id = deleted.server_id
    )`);
  const removeActivityLog = db.prepare("DELETE FROM records WHERE workspace_id = ? AND kind = 'event' AND json_extract(data, '$.serverId') = ?");
  const trimEvents = db.prepare(`DELETE FROM records WHERE workspace_id = :workspace AND kind = 'event' AND id IN (
    SELECT id FROM records WHERE workspace_id = :workspace AND kind = 'event'
    ORDER BY julianday(json_extract(data, '$.time')) DESC, id LIMIT -1 OFFSET 500
  )`);
  const bump = db.prepare("UPDATE accounts SET revision = revision + 1 WHERE id = ? AND workspace_id = ?");
  const findWorkspace = db.prepare("SELECT name, owner_id FROM workspaces WHERE id = ?");
  const createWorkspace = db.prepare("INSERT INTO workspaces (id, name) VALUES (?, ?)");
  const assignOwner = db.prepare("UPDATE workspaces SET owner_id = ? WHERE id = ?");
  const deleteWorkspaceInvitations = db.prepare("DELETE FROM workspace_invitations WHERE workspace_id = ?");
  const deleteWorkspaceRecords = db.prepare("DELETE FROM records WHERE workspace_id = ?");
  const deleteWorkspaceServerHistory = db.prepare("DELETE FROM deleted_servers WHERE workspace_id = ?");
  const deleteWorkspace = db.prepare("DELETE FROM workspaces WHERE id = ?");
  const deleteWorkspaceAccounts = db.prepare("DELETE FROM accounts WHERE workspace_id = ?");
  const registerAccount = db.prepare(`INSERT INTO accounts (id, name, email, role, salt, password_hash, workspace_id, auth_user_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const findInvitation = db.prepare("SELECT * FROM workspace_invitations WHERE id = ? AND expires_at > ?");
  const findPendingInvitee = db.prepare("SELECT 1 FROM workspace_invitations WHERE email = ? AND expires_at > ? LIMIT 1");
  const listInvitations = db.prepare(`SELECT id, name, email, role, job_title AS jobTitle, email_sent_at AS emailSentAt FROM workspace_invitations
    WHERE workspace_id = ? AND expires_at > ? ORDER BY name COLLATE NOCASE, id`);
  const removeInvitation = db.prepare("DELETE FROM workspace_invitations WHERE id = ?");
  const revokePendingInvitation = db.prepare("DELETE FROM workspace_invitations WHERE id = ? AND workspace_id = ? AND expires_at > ?");
  const removeInvitationForEmail = db.prepare("DELETE FROM workspace_invitations WHERE workspace_id = ? AND email = ?");
  const saveInvitation = db.prepare(`INSERT INTO workspace_invitations (id, workspace_id, name, email, role, job_title, expires_at, invited_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(workspace_id, email) DO UPDATE SET
    id = CASE WHEN workspace_invitations.role = excluded.role AND workspace_invitations.expires_at > :now
      THEN workspace_invitations.id ELSE excluded.id END,
    email_sent_at = CASE WHEN workspace_invitations.role = excluded.role AND workspace_invitations.expires_at > :now
      THEN workspace_invitations.email_sent_at END,
    invited_by = CASE WHEN workspace_invitations.role = excluded.role AND workspace_invitations.expires_at > :now
      THEN workspace_invitations.invited_by ELSE excluded.invited_by END,
    name = excluded.name, role = excluded.role, job_title = excluded.job_title, expires_at = excluded.expires_at
    RETURNING id, email_sent_at AS emailSentAt`);
  const markInvitationSent = db.prepare("UPDATE workspace_invitations SET email_sent_at = ? WHERE id = ?");
  const clearExpired = db.prepare("DELETE FROM sessions WHERE expires_at <= ?");
  const createSession = db.prepare("INSERT INTO sessions VALUES (?, ?, ?)");
  const getSession = db.prepare(`SELECT a.id, a.name, a.role, a.email, a.revision, a.workspace_id, a.auth_user_id
    FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = ? AND s.expires_at > ?`);
  const revokeSession = db.prepare("DELETE FROM sessions WHERE token_hash = ?");
  const revokeAccountSessions = db.prepare("DELETE FROM sessions WHERE account_id = ?");
  const saveCredentials = db.prepare("UPDATE accounts SET email = ?, salt = ?, password_hash = ? WHERE id = ?");
  // Keep the account ID for message history while freeing the email for a fresh invitation.
  const archiveMember = db.prepare(`UPDATE accounts SET workspace_id = '', email = 'removed:' || id,
    salt = NULL, password_hash = NULL, auth_user_id = NULL WHERE id = ?`);

  function transaction(work) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const read = (workspace, kind, id) => typeof id === "string" ? JSON.parse(readRecord.get(workspace, kind, id)?.data ?? "null") : null;
  const workspaceFor = account => account.workspace_id ?? findAccount.get(account.id).workspace_id;

  async function verifyPassword(email, password) {
    const account = findEmail.get(email);
    const digest = await derive(password, account?.salt ? Buffer.from(account.salt, "hex") : dummySalt, 64);
    if (!account?.password_hash || !timingSafeEqual(digest, Buffer.from(account.password_hash, "hex")) ||
        findAccount.get(account.id)?.password_hash !== account.password_hash) return null;
    return account;
  }

  async function setPassword(id, password, email, expectedHash) {
    requireInput(text(password, 12, 1024), "Use a password of at least 12 characters.");
    const salt = randomBytes(16);
    const digest = await derive(password, salt, 64);
    transaction(() => {
      const account = findAccount.get(id);
      requireInput(account?.workspace_id, "Unknown Team Connect account.");
      allow(!account.auth_user_id, "This account uses Supabase Auth for its password.");
      const address = email || account.email;
      requireInput(validEmail(address), "Enter a valid email address.");
      if (expectedHash && account.password_hash !== expectedHash) throw new AppError(409, "The password changed. Sign in again.");
      saveCredentials.run(address, salt.toString("hex"), digest.toString("hex"), id);
      revokeAccountSessions.run(id);
      for (const entry of directory.all(account.workspace_id)) bump.run(entry.id, account.workspace_id);
    });
  }

  function issueSession(accountId) {
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    clearExpired.run(now);
    createSession.run(hash(token), accountId, now + sessionLifetime);
    return token;
  }

  function activeInvitation(id) {
    return typeof id === "string" && id.length === 36 ? findInvitation.get(id, Date.now()) : undefined;
  }

  function matchingInvitation(id, email) {
    const invitation = activeInvitation(id);
    if (!invitation) throw new AppError(404, "This invitation link is no longer available.", "invitation_unavailable");
    allow(invitation.email === email, "This invitation is for another email.");
    return invitation;
  }

  async function signUp(fields, authUserId = null) {
    const email = typeof fields?.email === "string" ? fields.email.trim().toLowerCase() : "";
    const company = typeof fields?.companyName === "string" ? fields.companyName.trim() : "";
    const invitationId = fields?.invitationId;
    const password = fields?.password;
    requireInput(validEmail(email), "Enter a valid email address.");
    if (!authUserId) requireInput(text(password, 12, 1024), "Use a password of at least 12 characters.");
    if (authUserId) requireInput(invitationId != null, "Open your invitation to join Team Connect.");
    if (invitationId != null) {
      requireInput(text(invitationId, 36, 36), "This invitation is unavailable.");
    } else {
      requireInput(text(company, 1, 80), "Enter a company name of up to 80 characters.");
    }
    const salt = authUserId ? null : randomBytes(16);
    const digest = salt ? await derive(password, salt, 64) : null;
    return transaction(() => {
      const existing = findEmail.get(email);
      if (existing) {
        if (authUserId && existing.auth_user_id === authUserId) return { id: existing.id, affected: new Set() };
        throw new AppError(409, "That email is already registered. Sign in to continue.");
      }
      const id = randomUUID();
      const invitation = invitationId == null ? null : matchingInvitation(invitationId, email);
      const workspace = invitation?.workspace_id ?? randomUUID();
      const name = invitation?.name ?? email.split("@", 1)[0].slice(0, 60);
      if (!invitation) createWorkspace.run(workspace, company);
      registerAccount.run(id, name, email, invitation?.role ?? "Workspace Admin",
        salt?.toString("hex") ?? null, digest?.toString("hex") ?? null, workspace, authUserId);
      if (invitation) {
        if (invitation.job_title) put.run(workspace, "profile", id, JSON.stringify({ designation: invitation.job_title }));
        removeInvitation.run(invitation.id);
      } else assignOwner.run(id, workspace);
      const affected = new Set(directory.all(workspace).map(person => person.id));
      for (const accountId of affected) bump.run(accountId, workspace);
      return { id, affected };
    });
  }

  function team(account) {
    const workspace = workspaceFor(account);
    const company = findWorkspace.get(workspace);
    const canManage = account.role === "Workspace Admin";
    return {
      accountId: account.id,
      name: company.name,
      canManage,
      members: directory.all(workspace).map(person => {
        const profile = read(workspace, "profile", person.id);
        return {
          id: person.id,
          name: profile?.name?.trim() || person.name,
          jobTitle: profile?.designation || "",
          email: canManage || person.id === account.id ? person.email : null,
          role: person.role,
          ...(canManage && person.auth_user_id && { supabaseAuth: true }),
          owner: person.id === company.owner_id
        };
      }).sort((a, b) => Number(b.owner) - Number(a.owner) || a.name.localeCompare(b.name)),
      invitations: canManage ? listInvitations.all(workspace, Date.now()) : []
    };
  }

  function invitationConfirmation(accountId) {
    const account = findAccount.get(accountId);
    const workspace = findWorkspace.get(account.workspace_id);
    const owner = workspace.owner_id ? findAccount.get(workspace.owner_id) : null;
    const ownerName = owner && (read(account.workspace_id, "profile", owner.id)?.name || owner.name);
    return { email: account.email, ownerName, workspaceName: workspace.name };
  }

  function updateTeamProfile(account, fields) {
    const name = typeof fields.name === "string" ? fields.name.trim() : "";
    const designation = typeof fields.jobTitle === "string" ? fields.jobTitle.trim() : null;
    requireInput(text(name, 1, 60), "Enter a name of up to 60 characters.");
    requireInput(text(designation, 0, 80), "Enter a job title of up to 80 characters.");
    const before = read(workspaceFor(account), "profile", account.id);
    return commit(account, [{ kind: "profile", id: account.id, before, after: { ...before, name, designation } }]);
  }

  async function invitePerson(account, fields, token) {
    allow(account.role === "Workspace Admin", "Workspace administrator access required.");
    const workspace = workspaceFor(account);
    const name = typeof fields?.name === "string" ? fields.name.trim() : "";
    const email = typeof fields?.email === "string" ? fields.email.trim().toLowerCase() : "";
    const role = fields?.role;
    const jobTitle = typeof fields?.jobTitle === "string" ? fields.jobTitle.trim() : "";
    const password = fields?.password;
    requireInput(text(name, 1, 60) && validEmail(email) && ["Workspace Admin", "Employee"].includes(role),
      "Enter a name, a valid email and a role.");
    requireInput(text(jobTitle, 0, 80), "Use 80 characters or fewer for the job title.");
    const setPassword = password !== undefined && password !== "";
    if (setPassword) requireInput(text(password, 12, 1024) && password.trim(), "Use a password of at least 12 characters.");
    const salt = setPassword ? randomBytes(16) : null;
    const digest = salt ? await derive(password, salt, 64) : null;
    return transaction(() => {
      if (salt && getSession.get(hash(token), Date.now())?.id !== account.id) {
        throw new AppError(401, "Sign in again to add this person.");
      }
      if (findEmail.get(email)) throw new AppError(409, "That email already has a Team Connect account.");
      if (salt) {
        const id = randomUUID();
        registerAccount.run(id, name, email, role, salt.toString("hex"), digest.toString("hex"), workspace, null);
        if (jobTitle) put.run(workspace, "profile", id, JSON.stringify({ designation: jobTitle }));
        removeInvitationForEmail.run(workspace, email);
        const affected = new Set(directory.all(workspace).map(person => person.id));
        for (const memberId of affected) bump.run(memberId, workspace);
        return { id, signIn: true, affected };
      }
      const now = Date.now();
      const inviter = read(workspace, "profile", account.id)?.name?.trim() || account.name;
      return saveInvitation.get({ now }, randomUUID(), workspace, name, email, role, jobTitle, now + invitationLifetime, inviter);
    });
  }

  function invitationForEmail(account, id) {
    allow(account.role === "Workspace Admin", "Workspace administrator access required.");
    const invitation = typeof id === "string" && findInvitation.get(id, Date.now());
    allow(invitation && invitation.workspace_id === workspaceFor(account), "This invitation is no longer available.");
    return {
      ...invitation,
      companyName: findWorkspace.get(invitation.workspace_id).name,
      inviterName: invitation.invited_by || account.name
    };
  }

  function revokeInvitation(account, id) {
    allow(account.role === "Workspace Admin", "Workspace administrator access required.");
    if (typeof id !== "string" || id.length !== 36 ||
        !revokePendingInvitation.run(id, workspaceFor(account), Date.now()).changes) {
      throw new AppError(404, "This invitation link is no longer available.", "invitation_unavailable");
    }
  }

  function deleteTeam(account, confirmation) {
    const workspace = workspaceFor(account);
    transaction(() => {
      const company = findWorkspace.get(workspace);
      allow(company?.owner_id === account.id, "Only the team owner can delete this team.");
      requireInput(typeof confirmation === "string" && confirmation.trim() === company.name,
        "Enter the team name exactly as shown.");
      deleteWorkspaceInvitations.run(workspace);
      deleteWorkspaceRecords.run(workspace);
      deleteWorkspaceServerHistory.run(workspace);
      deleteWorkspace.run(workspace);
      // Deleting the accounts also deletes their sessions and direct messages.
      deleteWorkspaceAccounts.run(workspace);
    });
  }

  async function removeMember(account, id, deleteAuthUser) {
    allow(account.role === "Workspace Admin", "Workspace administrator access required.");
    requireInput(text(id, 1, 300), "Choose a team member to remove.");
    const workspace = workspaceFor(account);
    const member = findAccount.get(id);
    if (member?.workspace_id !== workspace) throw new AppError(404, "This person is no longer on your team.");
    const owner = findWorkspace.get(workspace).owner_id;
    allow(id !== owner && id !== account.id, "You can’t remove the owner or your own account.");
    allow(member.role !== "Workspace Admin" || account.id === owner, "Only the owner can remove another administrator.");
    if (member.auth_user_id) {
      if (!deleteAuthUser) throw new AppError(409, "Configure Supabase Auth before removing this member.");
      // Keep the link available for a retry if Auth fails or the server stops before archiving.
      await deleteAuthUser(member.auth_user_id);
    }
    return transaction(() => {
      if (findAccount.get(id)?.workspace_id !== workspace) return new Set();
      archiveMember.run(id);
      revokeAccountSessions.run(id);
      removeInvitationForEmail.run(workspace, member.email);
      for (const [kind, field] of [["server", "memberIds"], ["channel", "deniedMemberIds"]]) {
        for (const row of readKind.all(workspace, kind)) {
          const data = JSON.parse(row.data);
          if (!data[field]?.includes(id)) continue;
          data[field] = data[field].filter(memberId => memberId !== id);
          put.run(workspace, kind, row.id, JSON.stringify(data));
        }
      }
      const affected = new Set(directory.all(workspace).map(person => person.id));
      for (const memberId of affected) bump.run(memberId, workspace);
      return affected;
    });
  }

  function snapshot(account) {
    const workspace = workspaceFor(account);
    const revision = findAccount.get(account.id).revision;
    const admin = account.role === "Workspace Admin";
    const entries = list.all(workspace).map(row => ({ ...row, data: JSON.parse(row.data) }));
    const servers = new Set(entries.filter(({ kind, data }) => kind === "server" && data.memberIds.includes(account.id))
      .map(({ id }) => id));
    const lockedChannels = new Set(entries.filter(({ kind, data }) =>
      kind === "channel" && data.deniedMemberIds?.includes(account.id)).map(({ id }) => id));
    return {
      account: account.id,
      revision,
      directMessages: directMessages.all(account.id, account.id),
      deletedServerIds: admin ? serversWithDeletableLogs.all(workspace).map(row => row.server_id) : [],
      accounts: Object.fromEntries(directory.all(workspace).map(({ id, name, email, role }) => [
        id, { name, email: admin || id === account.id ? email : "", role }
      ])),
      records: entries.filter(({ kind, id, data }) => {
        if (kind === "server") return servers.has(id);
        if (kind === "channel") return servers.has(data.serverId);
        if (kind === "message" || kind === "draft") {
          return servers.has(data.serverId) && !lockedChannels.has(data.channelId) &&
            (kind === "message" || data.owner === account.id);
        }
        if (kind === "help") return admin || data.authorId === account.id;
        return kind === "profile" || (kind === "event" && admin);
      }).map(record => {
        if (record.kind === "profile" && record.id !== account.id) {
          return { ...record, data: omit(record.data, ["email", "appearance"]) };
        }
        if (record.kind === "channel" && !admin) {
          const data = omit(record.data, ["deniedMemberIds"]);
          if (lockedChannels.has(record.id)) data.locked = true;
          return { ...record, data };
        }
        return record;
      })
    };
  }

  function searchPeople(account, query) {
    const workspace = workspaceFor(account);
    requireInput(typeof query === "string" && query.length <= 254, "Enter a name or email address.");
    const term = query.trim().toLowerCase();
    if (!term) return [];
    return directory.all(workspace).filter(person => person.id !== account.id).map(person => {
      const name = read(workspace, "profile", person.id)?.name;
      const displayName = typeof name === "string" ? name.trim() : "";
      return { id: person.id, name: displayName || person.name, email: person.email };
    }).filter(person => person.name.toLowerCase().includes(term) || person.email.toLowerCase().includes(term))
      .sort((a, b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email)).slice(0, 25);
  }

  function sendDirectMessage(account, fields) {
    const workspace = workspaceFor(account);
    const { id, senderId, recipientId, text: content } = fields ?? {};
    allow(senderId === account.id, "The signed-in account changed. Sign in again.");
    requireInput(text(id, 1, 250) && text(recipientId, 1, 300) && recipientId !== account.id,
      "Choose a valid direct-message recipient.");
    const body = typeof content === "string" ? content.trim() : "";
    requireInput(text(body, 1, 2000), "Enter a message of 1–2,000 characters.");
    return transaction(() => {
      const previous = findDirectMessage.get(id);
      if (previous) {
        if (previous.authorId !== account.id || previous.recipientId !== recipientId || previous.text !== body) {
          throw new AppError(409, "This message ID is already in use.", "direct_message_conflict");
        }
        return { message: previous, affected: new Set() };
      }
      requireInput(findAccount.get(recipientId)?.workspace_id === workspace, "Choose a valid direct-message recipient.");
      insertDirectMessage.run(id, account.id, recipientId, body, new Date().toISOString());
      const affected = new Set([account.id, recipientId]);
      for (const accountId of affected) bump.run(accountId, workspace);
      return { message: findDirectMessage.get(id), affected };
    });
  }

  function commit(account, changes) {
    const workspace = workspaceFor(account);
    requireInput(Array.isArray(changes) && changes.length <= 600);
    const admin = account.role === "Workspace Admin";
    const people = directory.all(workspace);
    const accountIds = people.map(person => person.id);
    const members = id => read(workspace, "server", id)?.memberIds ?? [];
    const adminIds = people.filter(person => person.role === "Workspace Admin").map(person => person.id);
    const employeeIds = new Set(people.filter(person => person.role === "Employee").map(person => person.id));
    const affected = new Set();
    const notify = ids => ids.forEach(id => affected.add(id));

    return transaction(() => {
      for (const change of changes) {
        requireInput(object(change));
        const { kind, id, before, after } = change;
        requireInput(text(id, 1, 300) && (before === null || object(before)) && (after === null || object(after)));
        const previous = read(workspace, kind, id);
        const record = previous ?? after;
        requireInput(record);
        switch (kind) {
          case "server":
            allow(admin && (!previous || previous.memberIds.includes(account.id)));
            if (after) requireInput(
              only(after, ["name", "memberIds", "createdAt", "createdBy"]) && text(after.name, 1, 100) && after.name.trim() &&
              Array.isArray(after.memberIds) && after.memberIds.includes(account.id) &&
              after.memberIds.every(member => accountIds.includes(member)) &&
              new Set(after.memberIds).size === after.memberIds.length &&
              (!("createdAt" in after) || date(after.createdAt)) &&
              (!("createdBy" in after) || text(after.createdBy, 1, 60))
            );
            notify([...(previous?.memberIds ?? []), ...(after?.memberIds ?? [])]);
            break;
          case "channel":
            allow(admin && members(record.serverId).includes(account.id));
            if (after) {
              requireInput(only(after, ["name", "serverId", "archived", "createdAt", "deniedMemberIds"]) &&
                after.serverId === record.serverId && text(after.name, 1, 60) && after.name.trim() &&
                typeof after.archived === "boolean" && (!("createdAt" in after) || date(after.createdAt)) &&
                validChannelRestrictions(after, employeeIds));
              requireInput(!readKind.all(workspace, "channel").some(row => {
                const channel = JSON.parse(row.data);
                return row.id !== id && channel.serverId === record.serverId && channel.name.toLowerCase() === after.name.toLowerCase();
              }), "A channel with that name already exists.");
            }
            notify(members(record.serverId));
            break;
          case "message":
          case "draft": {
            const channel = read(workspace, "channel", record.channelId);
            const allowedMembers = members(record.serverId).filter(id => !channel?.deniedMemberIds?.includes(id));
            allow(channel && !channel.archived && channel.serverId === record.serverId &&
              allowedMembers.includes(account.id), "This channel is read-only or unavailable.");
            if (kind === "draft") {
              allow(record.owner === account.id && id === account.id + ":" + record.channelId);
              if (after) requireInput(only(after, ["text", "owner", "channelId", "serverId"]) &&
                equal(omit(after, ["text"]), omit(record, ["text"])) && text(after.text, 0, 2000));
              notify([account.id]);
              break;
            }
            if (previous?.removedBy && admin && equal(previous, after)) continue;
            allow(!previous?.removedBy && (previous
              ? previous.authorId === account.id || (admin && after?.removedBy === account.id)
              : after?.authorId === account.id && !("removedBy" in after)));
            if (after) {
              requireInput(only(after, ["text", "authorId", "authorName", "createdAt", "editedAt", "removedBy", "serverId", "channelId"]) &&
                equal(omit(after, ["text", "editedAt", "removedBy"]), omit(record, ["text", "editedAt", "removedBy"])) &&
                text(after.authorName, 1, 60) && date(after.createdAt) && (!("editedAt" in after) || date(after.editedAt)) &&
                ("removedBy" in after
                  ? admin && previous && previous.authorId !== account.id && after.removedBy === account.id && after.text === ""
                  : text(after.text, 1, 2000) && after.text.trim().length > 0));
            }
            if (!previous && /(?:^|\s)@admin\b/i.test(after.text) && !admin) {
              const server = read(workspace, "server", record.serverId);
              put.run(workspace, "event", "mention:" + id.slice(0, 250), JSON.stringify({
                time: after.createdAt, actor: after.authorName, serverId: record.serverId, server: server.name,
                category: "Mentions", action: "Mentioned @Admin in #" + channel.name, read: false
              }));
              notify(adminIds);
            }
            notify(allowedMembers);
            break;
          }
          case "profile": {
            allow(id === account.id && after);
            requireInput(only(after, ["name", "email", "designation", "photo", "presence", "appearance"]) &&
              Object.entries({ name: 60, email: 254, designation: 80, photo: 349552 }).every(([key, max]) =>
                !(key in after) || text(after[key], 0, max)) &&
              (!after.photo || /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(after.photo)) &&
              (!("presence" in after) || ["active", "away", "busy", "stealth"].includes(after.presence)) &&
              (!("appearance" in after) || object(after.appearance)));
            const publicFields = ["email", "appearance"];
            notify(equal(omit(previous ?? {}, publicFields), omit(after, publicFields)) ? [id] : accountIds);
            break;
          }
          case "help":
            allow(after && (previous ? admin : !admin && after.authorId === account.id));
            if (previous) requireInput(previous.status === "Pending" && ["Resolved", "Rejected"].includes(after.status) &&
              equal(omit(after, ["status", "reply"]), omit(previous, ["status", "reply"])) &&
              (!("reply" in after) || text(after.reply, 0, 1000)));
            else requireInput(only(after, ["authorId", "createdAt", "status", "message"]) &&
              after.status === "Pending" && text(after.message, 1, 1000) && after.message.trim().length && date(after.createdAt));
            notify([...adminIds, record.authorId]);
            break;
          case "event":
            allow(admin);
            requireInput(after && date(after.time) && typeof after.read === "boolean" &&
              ["actor", "action", "category", "serverId", "server"].every(key => typeof after[key] === "string"));
            notify(adminIds);
            break;
          default:
            throw new AppError(400, "Unknown workspace record.");
        }

        if (!equal(previous, before)) {
          if (equal(previous, after) || (kind === "draft" && !after)) continue;
          if (kind !== "draft") throw new AppError(409, "This item changed elsewhere. Try again.", "40001");
        }
        if (after) put.run(workspace, kind, id, JSON.stringify(after));
        else {
          remove.run(workspace, kind, id);
          if (kind === "server") {
            rememberDeletedServer.run(workspace, id);
            removeServer.run(workspace, id);
          }
          if (kind === "channel") removeChannel.run(workspace, id);
        }
      }
      trimEvents.run({ workspace });
      affected.forEach(id => bump.run(id, workspace));
      return affected;
    });
  }

  function deleteActivityLog(account, serverId) {
    const workspace = workspaceFor(account);
    allow(account.role === "Workspace Admin");
    requireInput(text(serverId, 1, 300), "Choose a valid server.");
    return transaction(() => {
      allow(deletedServer.get(workspace, serverId) && !read(workspace, "server", serverId), "Only logs for deleted servers can be removed.");
      const affected = new Set();
      if (removeActivityLog.run(workspace, serverId).changes) {
        for (const person of directory.all(workspace)) {
          if (person.role !== "Workspace Admin") continue;
          bump.run(person.id, workspace);
          affected.add(person.id);
        }
      }
      return affected;
    });
  }

  function importRecords(records) {
    const workspace = legacyWorkspace;
    return transaction(() => {
      const imported = JSON.parse(JSON.stringify(records));
      for (const { kind, id, data } of imported) {
        const previous = read(workspace, kind, id);
        if (previous && !equal(previous, data)) throw new Error("Import conflicts with existing " + kind + " " + id);
        put.run(workspace, kind, id, JSON.stringify(data));
      }
      const people = directory.all(workspace);
      const accountIds = people.map(person => person.id);
      const employeeIds = new Set(people.filter(person => person.role === "Employee").map(person => person.id));
      for (const { kind, id, data: json } of list.all(workspace)) {
        const data = JSON.parse(json);
        if (kind === "server") {
          requireInput(text(data.name, 1, 100) && Array.isArray(data.memberIds) &&
            data.memberIds.every(member => accountIds.includes(member)), "Invalid imported server " + id);
        }
        if (["channel", "message", "draft"].includes(kind)) {
          requireInput(read(workspace, "server", data.serverId), "Missing server for imported " + kind + " " + id);
        }
        if (kind === "channel") requireInput(validChannelRestrictions(data, employeeIds), "Invalid imported channel access " + id);
        if (kind === "message" || kind === "draft") {
          requireInput(read(workspace, "channel", data.channelId)?.serverId === data.serverId,
            "Missing channel for imported " + kind + " " + id);
        }
        if (kind === "message") {
          requireInput(typeof data.text === "string" && typeof data.authorId === "string" &&
            typeof data.authorName === "string" && date(data.createdAt), "Invalid imported message " + id);
        }
      }
      for (const { kind, data } of imported) {
        if (kind === "event" && data.category === "Servers" && data.action === "Deleted server" &&
            text(data.serverId, 1, 300) && !read(workspace, "server", data.serverId)) rememberDeletedServer.run(workspace, data.serverId);
      }
      trimEvents.run({ workspace });
      for (const id of accountIds) bump.run(id, workspace);
    });
  }

  return {
    close: () => db.close(), snapshot, searchPeople, sendDirectMessage, commit, deleteActivityLog, importRecords, verifyPassword, setPassword, issueSession, signUp, team, invitePerson,
    updateTeamProfile,
    invitationForEmail, invitationConfirmation,
    revokeInvitation,
    deleteTeam,
    removeMember,
    hasActiveInvitation: id => Boolean(activeInvitation(id)),
    hasPendingInvitationForEmail: email => Boolean(findPendingInvitee.get(email, Date.now())),
    checkInvitation: (id, email) => { matchingInvitation(id, typeof email === "string" ? email.trim().toLowerCase() : ""); },
    markInvitationSent: (id, time) => markInvitationSent.run(time, id),
    authUserForEmail: email => findEmail.get(email)?.auth_user_id,
    canUseLegacyAuth(email) {
      const account = findEmail.get(email);
      return !account || (account.workspace_id === legacyWorkspace && !account.auth_user_id);
    },
    accountForAuthUser: id => findAuthUser.get(id),
    revokeSessions: id => revokeAccountSessions.run(id),
    session: token => token && getSession.get(hash(token), Date.now()),
    signOut: token => { if (token) revokeSession.run(hash(token)); }
  };
}

module.exports = { accounts, AppError, openDatabase, databasePath };
