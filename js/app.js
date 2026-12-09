const STORAGE_KEY = "teamconnect.workspace.v1";
const MAX_MESSAGE_LENGTH = 2000;
const MAX_SERVER_NAME_LENGTH = 100;
const cloudConfig = globalThis.teamConnectConfig;
const supabaseEnabled = cloudConfig?.backend === "supabase";
const cloudEnabled = supabaseEnabled || cloudConfig?.backend === "sqlite";
let cloud;
let primaryCloud;
let legacyCloud;
let cloudAccounts = {};
let cloudProfiles = new Map();
let cloudAuthId = null;
let cloudRevision = null;
let cloudUnsubscribe;
let cloudQueue = Promise.resolve();
let refreshPending = false;
let refreshAgain = false;
let cloudSessionVersion = 0;
let messageSending = false;
const pendingDrafts = new Map();
const pendingMessages = new Map();
let openingSession;
let selectedDirectMessagePeer = null;
let directMessageReads = new Map();
const CHANNEL_READ_KEY = "teamconnect.channel-read.v1";
let channelReads = new Map();
let viewedChannelId = null;
let newlyOpenedMessages = new Set();
const directMessageDrafts = new Map();
let sendingDirectMessage = null;
const PROFILE_KEY = "teamconnect.profile.v1";
const DIRECT_MESSAGE_READ_KEY = "teamconnect.direct-message-read.v1";
const PRESENCE_KEY = "teamconnect.presence";
const APPEARANCE_KEY = "teamconnect.appearance.v1";
const ADMIN_ID = "user-arnav";
const demoUsers = {
  "user-arnav": { name: "Admin", email: "", role: "Workspace Admin" },
  "employee-arnav": { name: "Arnav Shaw", email: "", role: "Employee" },
  "employee-parth": { name: "Parth Singhal", email: "", role: "Employee" }
};
const MAX_PHOTO_SIZE = 256 * 1024;
const photoTypes = ["image/png", "image/jpeg", "image/webp"];
const photoData = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const appearanceOptions = {
  theme: ["browser", "light", "dark"],
  textSize: ["default", "small", "large", "extra-large"],
  font: ["system", "serif", "mono"],
  density: ["default", "compact", "spacious"]
};
const presenceOptions = {
  active: { label: "Active", icon: "●" },
  away: { label: "Away", icon: "◷" },
  busy: { label: "Busy", icon: "⊖" },
  stealth: { label: "Stealth", icon: "○" }
};
const MAX_DESIGNATION_LENGTH = 80;
function scopedKey(key, userId) {
  return userId === ADMIN_ID ? key : `${key}.${userId}`;
}
function loadUser(userId) {
  const accounts = cloudEnabled ? cloudAccounts : demoUsers;
  if (!Object.hasOwn(accounts, userId)) return null;
  const account = accounts[userId];
  const user = { id: userId, name: account.name, role: account.role, email: account.email, designation: "", photo: "" };
  try {
    const profile = cloudEnabled ? cloudProfiles.get(userId) : JSON.parse(localStorage.getItem(scopedKey(PROFILE_KEY, userId)));
    if (typeof profile?.name === "string" && profile.name.trim() && profile.name.length <= 60) user.name = profile.name.trim();
    if (typeof profile?.email === "string" && profile.email.length <= 254) user.email = profile.email;
    if (typeof profile?.designation === "string" && profile.designation.length <= MAX_DESIGNATION_LENGTH) {
      user.designation = profile.designation;
    }
    if (typeof profile?.photo === "string" && profile.photo.length <= 4 * Math.ceil(MAX_PHOTO_SIZE / 3) + 24 && photoData.test(profile.photo)) {
      user.photo = profile.photo;
    }
  } catch { /* Keep the demo profile if browser storage is unavailable. */ }
  return user;
}
// Remove browser-only credentials from the retired demo sign-in.
try {
  for (const id of Object.keys(demoUsers)) localStorage.removeItem(scopedKey("teamconnect.password.v1", id));
} catch { /* Browser storage can be unavailable. */ }
try {
  sessionStorage.removeItem("teamconnect.demo-session.v2");
} catch { /* The demo session is no longer used. */ }
let currentUser = null;
function isAdmin() { return currentUser?.role === "Workspace Admin"; }
function loadPresence(userId = currentUser?.id) {
  try {
    const saved = userId && (cloudEnabled ? cloudProfiles.get(userId)?.presence : localStorage.getItem(scopedKey(PRESENCE_KEY, userId)));
    if (Object.hasOwn(presenceOptions, saved)) return saved;
  } catch { /* Use the default status if browser storage is unavailable. */ }
  return "active";
}
let presence = loadPresence();
const $ = (selector) => document.querySelector(selector);
const signInParams = cloudConfig?.backend === "sqlite" && window.location?.href
  ? new URL(window.location.href).searchParams : null;
const invitationNotices = new Map([
  ["confirm-email", "Check your email for a confirmation link. Once you confirm, sign in with the password you just set."],
  ["existing", "You already have an account for this email. Sign in with your existing password to join the team."],
  ["ready", "Your team account is ready. Sign in with your email and password."],
  ["confirmation-issue", "If your email is confirmed, sign in below. Otherwise, reopen your invitation to request a new confirmation email."]
]);
const signInNotice = $("#sign-in-notice");
const inviteNotice = invitationNotices.get(signInParams?.get("invite"));
const requestedInvitation = signInParams?.get("join");
let signInInvitationId = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestedInvitation ?? "")
  ? requestedInvitation : undefined;
if (inviteNotice) {
  signInNotice.textContent = inviteNotice;
  signInNotice.hidden = false;
}
const messageInput = $("#message-input");
const messageList = $("#message-list");
const messageForm = $("#message-form");
const chat = $(".chat");
const sidebar = $("#sidebar");
const menuButton = $("#menu-button");
const dialog = $("#create-dialog");
let dialogMode = "server";
let createServerId = null;
let storageBlocked = false;

function id() {
  return globalThis.crypto?.randomUUID?.() || `id-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
function makeChannel(name, messages = []) {
  return { id: id(), name, messages, draft: "", createdAt: new Date().toISOString() };
}
function makeServer(name) {
  return {
    id: id(),
    name,
    memberIds: [currentUser.id],
    createdBy: currentUser.name,
    createdAt: new Date().toISOString(),
    channels: [],
    activeChannelId: null
  };
}
function emptyWorkspace() {
  return { version: 1, defaultsRemoved: true, servers: [], activeServerId: null };
}
function removeDefaults(value) {
  if (value.defaultsRemoved) return value;
  for (const server of value.servers) {
    for (const channel of server.channels) {
      channel.messages = channel.messages.filter((message) =>
        !((message.id === "sample-1" && message.authorId === "user-priya") ||
          (message.id === "sample-2" && message.authorId === "user-arnav")));
    }
    const defaultNames = ["general", "planning", "resources"];
    if (defaultNames.every((name) => server.channels.some((channel) => channel.name === name))) {
      server.channels = server.channels.filter((channel) =>
        !defaultNames.includes(channel.name) || channel.messages.length || channel.draft);
    }
    if (!server.channels.some((channel) => channel.id === server.activeChannelId)) {
      server.activeChannelId = server.channels[0]?.id ?? null;
    }
  }
  value.servers = value.servers.filter((server) => server.name !== "TeamConnect" || server.channels.length);
  if (value.activeServerId !== null && !value.servers.some((server) => server.id === value.activeServerId)) {
    value.activeServerId = value.servers[0]?.id ?? null;
  }
  value.defaultsRemoved = true;
  return value;
}
function validMessage(m) {
  return m &&
    [m.id, m.authorId, m.authorName, m.text, m.createdAt].every((value) => typeof value === "string") &&
    Number.isFinite(Date.parse(m.createdAt));
}
function validMessages(messages) {
  return Array.isArray(messages) && messages.every(validMessage);
}
function validDirectMessage(message) {
  return validMessage(message) && typeof message.recipientId === "string" && message.recipientId !== message.authorId;
}
function directMessagePeer(message, accountId) {
  if (message.authorId === accountId) return message.recipientId;
  if (message.recipientId === accountId) return message.authorId;
}
function compareDirectMessageMarkers(a, b) {
  return Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id);
}
function loadDirectMessageReads(userId) {
  try {
    const saved = JSON.parse(localStorage.getItem(scopedKey(DIRECT_MESSAGE_READ_KEY, userId)));
    return new Map((saved ?? []).filter(([peerId, message]) => typeof peerId === "string" &&
      typeof message?.id === "string" && Number.isFinite(Date.parse(message.createdAt))));
  } catch { return new Map(); }
}
function validateState(value) {
  if (!value || !validAdminData(value) || value.version !== 1 || !Array.isArray(value.servers)) return false;
  if (value.directMessages !== undefined && (!Array.isArray(value.directMessages) || !value.directMessages.every(validDirectMessage))) return false;
  const ids = new Set();
  const accounts = cloudEnabled ? cloudAccounts : demoUsers;
  const requiredMemberId = cloudEnabled ? currentUser?.id : ADMIN_ID;
  const unique = (value) => {
    if (typeof value !== "string" || !value || ids.has(value)) return false;
    ids.add(value);
    return true;
  };
  return value.servers.every((server) => server && unique(server.id) &&
    typeof server.name === "string" && server.name.trim() && Array.isArray(server.channels) &&
    (server.memberIds === undefined || (Array.isArray(server.memberIds) && server.memberIds.includes(requiredMemberId) &&
      server.memberIds.every(id => Object.hasOwn(accounts, id)) && new Set(server.memberIds).size === server.memberIds.length)) &&
    server.channels.every((channel) => channel && unique(channel.id) && typeof channel.name === "string" && channel.name.trim() &&
      (channel.archived === undefined || typeof channel.archived === "boolean") &&
      (channel.deniedMemberIds === undefined || (Array.isArray(channel.deniedMemberIds) &&
        new Set(channel.deniedMemberIds).size === channel.deniedMemberIds.length &&
        channel.deniedMemberIds.every(id => accounts[id]?.role === "Employee"))) &&
      (channel.drafts === undefined || (channel.drafts && typeof channel.drafts === "object" &&
        !Array.isArray(channel.drafts) && Object.values(channel.drafts).every(text => typeof text === "string"))) &&
      typeof channel.draft === "string" && validMessages(channel.messages)) &&
    (server.activeChannelId === null ? server.channels.every(channel => channel.locked)
      : server.channels.some(channel => channel.id === server.activeChannelId))) &&
    (value.activeServerId === null || value.servers.some((server) => server.id === value.activeServerId));
}
function workspaceError(message) {
  $("#workspace-error").textContent = message;
  $("#workspace-error").hidden = !message;
}
function loadState() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved !== null) {
      const value = JSON.parse(saved);
      if (!validateState(value)) throw new Error("Invalid saved workspace");
      removeDefaults(value);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
      storageBlocked = false;
      return value;
    }
    const value = emptyWorkspace();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
    storageBlocked = false;
    return value;
  } catch {
    storageBlocked = true;
    workspaceError("Your saved workspace could not be opened. Your stored data has been kept. Check browser storage and reload to continue.");
    return emptyWorkspace();
  }
}
let state = cloudEnabled ? emptyWorkspace() : loadState();
function memberIds(server) {
  // Before membership was stored, every account could access every server.
  return server.memberIds ?? Object.keys(demoUsers);
}
function canAccess(server) {
  return Boolean(server && currentUser && memberIds(server).includes(currentUser.id));
}
function activeServer() {
  return state.servers.find(server => server.id === state.activeServerId && canAccess(server));
}
function canOpenChannel(channel) {
  return Boolean(channel && currentUser && !channel.locked && !channel.deniedMemberIds?.includes(currentUser.id));
}
function activeChannel() {
  if (selectedDirectMessagePeer) return;
  const server = activeServer();
  if (!server) return;
  return server.channels.find(channel => channel.id === server.activeChannelId && canOpenChannel(channel))
    ?? server.channels.find(canOpenChannel);
}
function updateState(change) {
  if (storageBlocked) return false;
  if (cloudEnabled) return updateCloudState(change);
  try {
    // Read the latest workspace so another tab's messages are preserved.
    const latest = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (!validateState(latest)) throw new Error("Invalid workspace");
    change(latest);
    if (!validateState(latest)) throw new Error("Invalid update");
    localStorage.setItem(STORAGE_KEY, JSON.stringify(latest));
    state = latest;
    workspaceError("");
    return true;
  } catch {
    workspaceError("Your changes could not be saved. Check that browser storage is available and has free space, then try again.");
    return false;
  }
}
function queueCloud(action) {
  const authId = cloudAuthId;
  const version = cloudSessionVersion;
  const isCurrent = () => Boolean(authId && version === cloudSessionVersion);
  const result = cloudQueue.then(() => isCurrent() ? action(authId, isCurrent) : false);
  cloudQueue = result.catch(() => {});
  return result;
}

function applyCloudSnapshot(snapshot) {
  cloudAccounts = snapshot.accounts;
  cloudProfiles = new Map(snapshot.records.filter(record => record.kind === "profile").map(record => [record.id, record.data]));
  cloudRevision = snapshot.revision;
  state = cloudWorkspaceState(snapshot.records, snapshot.account, state);
  state.deletedServerIds = snapshot.deletedServerIds;
  const directMessages = Array.isArray(snapshot.directMessages) ? snapshot.directMessages : [];
  state.directMessages = directMessages.filter(message =>
    validDirectMessage(message) && directMessagePeer(message, snapshot.account));
  if (pendingDrafts.size || pendingMessages.size) {
    const accessible = new Set(state.servers.flatMap(server => server.channels.filter(channel => !channel.locked).map(channel => channel.id)));
    for (const [id, draft] of pendingDrafts) {
      if (accessible.has(id)) continue;
      clearTimeout(draft.timer);
      pendingDrafts.delete(id);
    }
    for (const id of pendingMessages.keys()) {
      if (!accessible.has(id)) pendingMessages.delete(id);
    }
  }
}

function refreshCloud() {
  if (!cloudAuthId || !currentUser) return;
  if (refreshPending) {
    refreshAgain = true;
    return;
  }
  refreshPending = true;
  void queueCloud(async (authId, isCurrent) => {
    try {
      if (await cloud.revision(authId) === cloudRevision) return;
      const snapshot = await cloud.snapshot();
      if (!isCurrent()) return;
      const snapshotAuthId = snapshot.authId ?? snapshot.account;
      if (snapshotAuthId !== authId) { await openCloudSession(null); return; }
      const channelId = activeChannel()?.id;
      const peerId = selectedDirectMessagePeer?.id;
      const scroll = messageList.scrollTop;
      const atBottom = messageList.scrollHeight - messageList.clientHeight - scroll < 48;
      applyCloudSnapshot(snapshot);
      Object.assign(currentUser, loadUser(snapshot.account));
      presence = loadPresence();
      appearance = loadAppearance();
      renderProfile();
      renderPresence();
      renderAppearance();
      render();
      if (!atBottom && channelId === activeChannel()?.id && peerId === selectedDirectMessagePeer?.id) messageList.scrollTop = scroll;
    } catch (error) {
      if (error.status === 401 && isCurrent()) {
        await openCloudSession(null);
      }
      // A dropped connection is retried by the next subscription event or revision check.
    }
  }).finally(() => {
    refreshPending = false;
    if (refreshAgain) {
      refreshAgain = false;
      refreshCloud();
    }
  });
}

function updateCloudState(change) {
  return queueCloud(async (_authId, isCurrent) => {
    const next = structuredClone(state);
    try {
      change(next);
      if (!validateState(next)) throw new Error("Invalid update");
      const accounts = Object.keys(cloudAccounts);
      const before = cloudWorkspaceRecords(state, currentUser.id, accounts);
      const after = cloudWorkspaceRecords(next, currentUser.id, accounts);
      const changes = cloudRecordChanges(before, after);
      if (changes.length) await cloud.commit(changes);
      if (!isCurrent()) return false;
      state = next;
      workspaceError("");
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      workspaceError(error?.code === "40001"
        ? "This changed in another browser. Check the latest version and try again."
        : "Could not save to Team Connect. Check your connection or access and try again.");
      refreshCloud();
      return false;
    }
  });
}

function saveAccountSetting(key, userId, value) {
  if (!cloudEnabled) {
    localStorage.setItem(scopedKey(key, userId), key === PRESENCE_KEY ? value : JSON.stringify(value));
    return;
  }
  return queueCloud(async (_authId, isCurrent) => {
    if (currentUser?.id !== userId) throw new Error("Account changed");
    const before = cloudProfiles.get(userId) ?? null;
    const fields = key === PROFILE_KEY ? value : { [key === PRESENCE_KEY ? "presence" : "appearance"]: value };
    const after = { ...before, ...fields };
    await cloud.commit([{ kind: "profile", id: userId, before, after }]);
    if (!isCurrent()) throw new Error("Account changed");
    cloudProfiles.set(userId, after);
  });
}

function openCloudSession(session) {
  const authId = session?.user?.id ?? null;
  if (openingSession?.authId === authId) return openingSession.promise;
  if (authId === cloudAuthId && (!authId || currentUser) && !openingSession) return Promise.resolve();
  const attempt = { authId };
  openingSession = attempt;
  attempt.promise = finishCloudSession(attempt).finally(() => {
    if (openingSession === attempt) openingSession = undefined;
  });
  return attempt.promise;
}

async function finishCloudSession(attempt) {
  const { authId } = attempt;
  cloudSessionVersion += 1;
  if (currentUser && cloudAuthId !== authId) changeSession(null);
  cloudUnsubscribe?.();
  cloudUnsubscribe = undefined;
  for (const draft of pendingDrafts.values()) clearTimeout(draft.timer);
  pendingDrafts.clear();
  pendingMessages.clear();
  cloudAuthId = authId;
  cloudRevision = null;
  cloudProfiles.clear();
  cloudAccounts = {};
  state = emptyWorkspace();
  if (!authId) return;
  let snapshot;
  try {
    snapshot = await cloud.snapshot();
  } catch (error) {
    if (openingSession === attempt) cloudAuthId = null;
    throw error;
  }
  if (openingSession !== attempt) return;
  if ((snapshot.authId ?? snapshot.account) !== authId) throw new Error("The account changed while signing in.");
  applyCloudSnapshot(snapshot);
  changeSession(loadUser(snapshot.account));
  cloudUnsubscribe = cloud.subscribe(authId, refreshCloud);
}

function watchCloud(backend) {
  backend.onAuthChange((event, session) => {
    if (cloud === backend && cloudAuthId && (event === "SIGNED_OUT" || (event === "SIGNED_IN" && session?.user?.id !== cloudAuthId))) {
      void openCloudSession(null);
    }
  });
  return backend;
}

async function startCloud() {
  const submit = $("#sign-in-submit");
  submit.disabled = true;
  try {
    const backend = globalThis.teamConnectTestBackend ?? (supabaseEnabled ? await createSupabaseWorkspace(cloudConfig) : createCloudWorkspace());
    cloud = primaryCloud = watchCloud(backend);
    window.addEventListener("online", refreshCloud);
    setInterval(() => { if (!document.hidden) refreshCloud(); }, cloudConfig.liveUpdates === "poll" ? 5000 : 15000);
  } catch {
    $("#sign-in-error").textContent = "Could not connect to Team Connect. Check that the Team Connect server is running and try again.";
  } finally {
    submit.disabled = !cloud;
  }
}

async function signInToWorkspace(email, password) {
  let backend = primaryCloud;
  let session;
  try {
    ({ session } = await backend.signIn(email, password, signInInvitationId));
  } catch (error) {
    if (error?.code !== "legacy_credentials" || !cloudConfig.invitationAuth || !signInNotice.hidden || signInInvitationId) throw error;
    legacyCloud ??= watchCloud(await createSupabaseWorkspace(cloudConfig.invitationAuth));
    backend = legacyCloud;
    ({ session } = await backend.signIn(email, password));
  }
  cloud = backend;
  try {
    await openCloudSession(session);
  } catch (error) {
    if (backend === legacyCloud) {
      await backend.signOut().catch(() => {});
      cloud = primaryCloud;
    }
    throw error;
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    viewedChannelId = null;
    return;
  }
  if (currentUser && !chat.hidden) {
    const scroll = messageList.scrollTop;
    render();
    messageList.scrollTop = scroll;
  }
  if (cloud) refreshCloud();
});

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}
function initials(name) {
  return name.trim().split(/\s+/).slice(0, 2).map((word) => Array.from(word)[0]).join("").toUpperCase();
}
function renderAvatar(avatar, name, photo) {
  avatar.textContent = initials(name);
  if (photo) {
    const image = node("img");
    image.alt = "";
    image.addEventListener("error", () => { avatar.textContent = initials(name); });
    image.src = photo;
    avatar.replaceChildren(image);
  }
}
function closeSidebar() {
  sidebar.classList.remove("open");
  menuButton.setAttribute("aria-expanded", "false");
}
function renderMessages(messages, channel) {
  messageList.replaceChildren();
  if (!currentUser || !messages.length) return;
  const serverId = activeServer()?.id;
  const profiles = new Map(Object.keys(cloudEnabled ? cloudAccounts : demoUsers).map((id) => [id, id === currentUser.id ? currentUser : loadUser(id)]));
  const dateFormat = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "long", year: "numeric" });
  const order = channel ? (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) : compareDirectMessageMarkers;
  let previousGroup;
  let previousAuthor;
  for (const message of [...messages].sort(order)) {
    const date = new Date(message.createdAt);
    const day = dateFormat.format(date);
    const group = channel && newlyOpenedMessages.has(message.id) ? "New Messages" : day;
    if (group !== previousGroup) {
      const divider = node("li", "message-date-divider");
      const time = node(group === day ? "time" : "span", "", group);
      if (group === day) time.dateTime = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
      divider.append(time);
      messageList.append(divider);
      previousGroup = group;
      previousAuthor = null;
    }
    const own = message.authorId === currentUser.id;
    const item = node("li", `message${own ? " message-own" : ""}`);
    if (!own && previousAuthor === message.authorId) item.classList.add("message-continuation");
    previousAuthor = message.authorId;
    const avatar = node("span", "avatar");
    const author = profiles.get(message.authorId);
    const authorName = author?.name ?? message.authorName;
    renderAvatar(avatar, authorName, author?.photo);
    avatar.setAttribute("aria-hidden", "true");
    const content = node("div", "message-content");
    const metadata = node("div", "message-meta");
    const time = node("time", "", date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
    time.dateTime = message.createdAt;
    metadata.append(node("strong", "", `${authorName}${own ? " (You)" : ""}`), time);
    if (message.editedAt && !message.removedBy) metadata.append(node("span", "message-edited", "Edited"));
    if (channel && (own || isAdmin()) && !storageBlocked && !channel.archived && !message.removedBy) {
      content.tabIndex = 0;
      content.title = "Right-click or press Shift+F10 for message actions";
      content.setAttribute("aria-haspopup", "menu");
      const openOptions = (event) => openContextMenu(event, serverId, content, channel.id, message.id);
      let holdTimer;
      const cancelHold = () => clearTimeout(holdTimer);
      content.addEventListener("pointerdown", (event) => {
        if (event.pointerType !== "touch") return;
        cancelHold();
        holdTimer = setTimeout(() => {
          if (content.isConnected) openOptions(event);
        }, 550);
      });
      for (const type of ["pointerup", "pointercancel", "pointerleave", "pointermove"]) {
        content.addEventListener(type, cancelHold);
      }
      content.addEventListener("contextmenu", (event) => {
        cancelHold();
        openOptions(event);
      });
      content.addEventListener("keydown", (event) => {
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) openOptions(event);
      });
    }
    content.append(metadata, node("p", message.removedBy ? "message-text message-removed" : "message-text",
      message.removedBy ? "Removed by an admin." : message.text));
    item.append(avatar, content);
    messageList.append(item);
  }
  messageList.scrollTop = messageList.scrollHeight;
}
const profileTrigger = $("#profile-trigger");
const profileMenu = $("#profile-menu");
const presenceTrigger = $("#profile-status-trigger");
const presencePicker = $("#profile-status-picker");
const presenceError = $("#presence-error");
const settingsTrigger = $("#open-profile-settings");
const settingsPopup = $("#settings-popup");
const accountSettings = $("#open-account-settings");
const accountPage = $("#account-page");
const themeTrigger = $("#open-theme-settings");
const themePanel = $("#theme-panel");
const themeError = $("#theme-error");
const profileForm = $("#profile-settings-form");
const profileError = $("#profile-settings-error");
const profileStatus = $("#profile-settings-status");
const photoInput = $("#profile-photo");
const photoError = $("#profile-photo-error");
const removePhotoButton = $("#remove-profile-photo");
const saveProfileButton = $("#save-profile");
let removePhoto = false;
function renderProfile() {
  $("#profile-name").textContent = currentUser.name;
  $("#profile-menu-name").textContent = currentUser.name;
  for (const selector of ["#profile-avatar", "#profile-menu-avatar", "#account-avatar"]) {
    renderAvatar($(selector), currentUser.name, currentUser.photo);
  }
  $("#profile-menu-email").textContent = currentUser.email;
  $("#profile-menu-email").hidden = !currentUser.email;
  $("#account-role").textContent = currentUser.role;
}
function closeSettingsPopup(restoreFocus = false) {
  closeThemePanel();
  settingsPopup.hidden = true;
  settingsTrigger.setAttribute("aria-expanded", "false");
  if (restoreFocus) settingsTrigger.focus();
}
function renderPresence() {
  const { label, icon } = presenceOptions[presence];
  const indicator = $("#profile-status-icon");
  indicator.textContent = icon;
  indicator.setAttribute("data-presence", presence);
  presenceTrigger.title = `Set status (currently ${label})`;
  $("#profile-current-status").textContent = `Set status. Current status: ${label}`;
  $(`#presence-${presence}`).checked = true;
}
function closePresencePicker(restoreFocus = false) {
  presencePicker.hidden = true;
  presenceTrigger.setAttribute("aria-expanded", "false");
  if (restoreFocus) presenceTrigger.focus();
}
function closeProfileMenu(restoreFocus = false) {
  closePresencePicker();
  closeSettingsPopup();
  profileMenu.hidden = true;
  profileTrigger.setAttribute("aria-expanded", "false");
  if (restoreFocus) profileTrigger.focus();
}
profileTrigger.addEventListener("click", () => {
  if (!profileMenu.hidden) {
    closeProfileMenu(true);
    return;
  }
  closeContextMenu();
  profileMenu.hidden = false;
  profileTrigger.setAttribute("aria-expanded", "true");
  presenceTrigger.focus();
});
document.addEventListener("pointerdown", (event) => {
  if (!$(".profile-area").contains(event.target)) closeProfileMenu();
});
document.addEventListener("focusin", (event) => {
  if (!$(".profile-area").contains(event.target)) closeProfileMenu();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !profileMenu.hidden) {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!presencePicker.hidden) closePresencePicker(true);
    else if (!themePanel.hidden) closeThemePanel(true);
    else if (!settingsPopup.hidden) closeSettingsPopup(true);
    else closeProfileMenu(true);
  }
});
presenceTrigger.addEventListener("click", () => {
  if (!presencePicker.hidden) {
    closePresencePicker(true);
    return;
  }
  closeSettingsPopup();
  presenceError.textContent = "";
  presencePicker.hidden = false;
  presenceTrigger.setAttribute("aria-expanded", "true");
  $(`#presence-${presence}`).focus();
});
presencePicker.addEventListener("change", async (event) => {
  const selected = event.target.value;
  if (!currentUser || !Object.hasOwn(presenceOptions, selected)) return;
  try {
    await saveAccountSetting(PRESENCE_KEY, currentUser.id, selected);
    presence = selected;
    presenceError.textContent = "";
  } catch {
    presenceError.textContent = "Could not save your status. Check your connection or storage and try again.";
  }
  renderPresence();
  refreshMemberStatuses(scopedKey(PRESENCE_KEY, currentUser.id));
});
settingsTrigger.addEventListener("click", () => {
  if (!settingsPopup.hidden) {
    closeSettingsPopup(true);
    return;
  }
  closePresencePicker();
  settingsPopup.hidden = false;
  settingsTrigger.setAttribute("aria-expanded", "true");
  accountSettings.focus();
});
$("#close-settings-popup").addEventListener("click", () => closeSettingsPopup(true));
accountSettings.addEventListener("click", () => {
  $("#profile-display-name").value = currentUser.name;
  $("#profile-email").value = currentUser.email;
  $("#profile-designation").value = currentUser.designation;
  photoInput.value = "";
  showPhotoError("");
  removePhoto = false;
  renderPhotoControls();
  profileError.textContent = "";
  profileStatus.textContent = "";
  showSettingsPage(accountPage, $("#profile-settings-title"));
});
function showSettingsPage(page, heading) {
  closeProfileMenu();
  closeSidebar();
  $("#admin-page").hidden = page !== $("#admin-page");
  accountPage.hidden = page !== accountPage;
  viewedChannelId = null;
  chat.hidden = true;
  page.scrollTop = 0;
  heading.focus();
}
function closeSettingsPages() {
  $("#admin-page").hidden = true;
  $("#change-password-form")?.remove();
  $("#help-request-form")?.remove();
  accountPage.hidden = true;
  chat.hidden = false;
}
function exitSettingsPage() {
  closeSettingsPages();
  render();
  if (menuButton.getClientRects().length) menuButton.focus();
  else profileTrigger.focus();
}
$("#close-profile-settings").addEventListener("click", exitSettingsPage);
for (const page of [accountPage, $("#admin-page")]) {
  page.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.defaultPrevented) exitSettingsPage();
  });
}
function loadAppearance() {
  let saved;
  try {
    if (currentUser) saved = cloudEnabled ? cloudProfiles.get(currentUser.id)?.appearance : JSON.parse(localStorage.getItem(scopedKey(APPEARANCE_KEY, currentUser.id)));
  } catch { /* Use defaults if browser storage is unavailable or invalid. */ }
  return Object.fromEntries(Object.entries(appearanceOptions).map(([name, choices]) => [
    name, choices.includes(saved?.[name]) ? saved[name] : choices[0]
  ]));
}
let appearance = loadAppearance();
function renderAppearance() {
  for (const [name, value] of Object.entries(appearance)) {
    document.documentElement.dataset[name] = value;
  }
  for (const option of themePanel.querySelectorAll("input")) option.checked = option.value === appearance.theme;
}
renderAppearance();
function closeThemePanel(restoreFocus = false) {
  themePanel.hidden = true;
  themeTrigger.setAttribute("aria-expanded", "false");
  if (restoreFocus) themeTrigger.focus();
}
themeTrigger.addEventListener("click", () => {
  if (!themePanel.hidden) {
    closeThemePanel(true);
    return;
  }
  themeError.textContent = "";
  themePanel.hidden = false;
  themeTrigger.setAttribute("aria-expanded", "true");
  themePanel.querySelector(":checked")?.focus();
});
themePanel.addEventListener("change", async event => {
  const { value } = event.target;
  if (!currentUser || !appearanceOptions.theme.includes(value)) return;
  const next = { ...loadAppearance(), theme: value };
  try {
    await saveAccountSetting(APPEARANCE_KEY, currentUser.id, next);
    appearance = next;
    themeError.textContent = "";
  } catch {
    themeError.textContent = "Could not save your theme. Check your connection or storage and try again.";
  }
  renderAppearance();
});
profileForm.addEventListener("input", () => {
  profileError.textContent = "";
  profileStatus.textContent = "";
});
function renderPhotoControls() {
  removePhotoButton.hidden = removePhoto || (!currentUser.photo && !photoInput.files.length);
  renderAvatar($("#account-avatar"), currentUser.name, removePhoto ? "" : currentUser.photo);
}
function profilePhotoError(file) {
  if (!file) return "";
  if (file.size > MAX_PHOTO_SIZE) return `It exceeds the size limit of ${MAX_PHOTO_SIZE / 1024} KB.`;
  return photoTypes.includes(file.type) ? "" : "Choose a PNG, JPEG or WebP image.";
}
function showPhotoError(message) {
  photoError.textContent = message;
  if (message) photoInput.setAttribute("aria-invalid", "true");
  else photoInput.removeAttribute("aria-invalid");
}
photoInput.addEventListener("change", () => {
  const error = profilePhotoError(photoInput.files[0]);
  showPhotoError(error);
  if (error) photoInput.value = "";
  if (photoInput.files.length) {
    removePhoto = false;
    profileStatus.textContent = "Save changes to apply your photo.";
  }
  renderPhotoControls();
});
removePhotoButton.addEventListener("click", () => {
  photoInput.value = "";
  showPhotoError("");
  removePhoto = Boolean(currentUser.photo);
  renderPhotoControls();
  profileError.textContent = "";
  profileStatus.textContent = removePhoto ? "Save changes to remove your photo." : "";
  photoInput.focus();
});
async function readProfilePhoto(file) {
  const image = await createImageBitmap(file);
  image.close();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      if (photoData.test(reader.result)) resolve(reader.result);
      else reject(new Error("Unsupported photo data"));
    });
    reader.addEventListener("error", reject);
    reader.readAsDataURL(file);
  });
}
profileForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!currentUser || saveProfileButton.disabled) return;
  profileStatus.textContent = "";
  const name = $("#profile-display-name").value.trim();
  const email = $("#profile-email").value.trim();
  const designation = $("#profile-designation").value.trim();
  if (!name || name.length > 60 || email.length > 254 || !$("#profile-email").checkValidity()) {
    profileError.textContent = "Enter a name of 1–60 characters and a valid email address, or leave email blank.";
    return;
  }
  if (designation.length > MAX_DESIGNATION_LENGTH) {
    profileError.textContent = `Keep your work designation to ${MAX_DESIGNATION_LENGTH} characters or fewer.`;
    return;
  }
  const user = currentUser;
  const file = photoInput.files[0];
  let photo = removePhoto ? "" : user.photo;
  if (file) {
    const error = profilePhotoError(file);
    if (error) {
      showPhotoError(error);
      return;
    }
    const fields = profileForm.querySelector(".account-fields");
    fields.inert = true;
    saveProfileButton.disabled = true;
    try {
      photo = await readProfilePhoto(file);
    } catch {
      if (user === currentUser) showPhotoError("This photo could not be opened. Choose a different image.");
      return;
    } finally {
      fields.inert = false;
      saveProfileButton.disabled = false;
    }
  }
  if (user !== currentUser) return;
  try {
    const profile = { name, email, designation, photo };
    await saveAccountSetting(PROFILE_KEY, user.id, profile);
    if (user !== currentUser) return;
    Object.assign(currentUser, profile);
    photoInput.value = "";
    showPhotoError("");
    removePhoto = false;
    renderProfile();
    renderPhotoControls();
    render();
    profileError.textContent = "";
    profileStatus.textContent = "Profile updated.";
  } catch {
    profileError.textContent = "Could not save your profile. Check your connection or storage and try again.";
  }
});
function renderSession() {
  $(".workspace").hidden = !currentUser;
  $("#demo-sign-in").hidden = Boolean(currentUser);
  appearance = loadAppearance();
  renderAppearance();
  if (currentUser) {
    presence = loadPresence();
    renderProfile();
    renderPresence();
  }
  render();
}
function changeSession(user) {
  currentUser = user;
  selectedDirectMessagePeer = null;
  directMessageDrafts.clear();
  sendingDirectMessage = null;
  channelReads = new Map();
  viewedChannelId = null;
  newlyOpenedMessages.clear();
  directMessageReads = user ? loadDirectMessageReads(user.id) : new Map();
  closeProfileMenu();
  closeSettingsPages();
  closeSidebar();
  for (const modal of [dialog, serverInfoDialog, editMessageDialog, addMemberDialog, accessDeniedDialog, directMessageDialog]) {
    if (modal.open) modal.close();
  }
  renderSession();
  if (user) (menuButton.getClientRects().length ? menuButton : profileTrigger).focus();
  else $("#demo-sign-in-title").focus();
}
$("#log-out").addEventListener("click", async () => {
  if (!cloudEnabled) return changeSession(null);
  try {
    await Promise.all([...pendingDrafts.keys()].map(saveCloudDraft));
    await cloud.signOut();
    await openCloudSession(null);
    cloud = primaryCloud;
  } catch {
    workspaceError("Could not sign out. Check your connection and try again.");
  }
});
$("#demo-sign-in-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = $("#sign-in-submit");
  if (!cloud || currentUser || submit.disabled) return;
  const email = $("#demo-account").value.trim().toLowerCase();
  const password = $("#sign-in-password");
  const error = $("#sign-in-error");
  submit.disabled = true;
  error.textContent = "";
  try {
    await signInToWorkspace(email, password.value);
    if (inviteNotice || signInInvitationId) {
      signInInvitationId = undefined;
      signInNotice.hidden = true;
      window.history.replaceState(null, "", window.location.pathname);
    }
    password.value = "";
  } catch (reason) {
    error.textContent = ["invalid_credentials", "legacy_credentials"].includes(reason?.code) ? "The email or password is incorrect."
      : reason?.code === "email_not_confirmed" ? "Open the confirmation link in your email before signing in."
      : reason?.code === "invitation_unavailable" ? "This invitation has expired or was revoked. Ask your team admin for a new link."
      : reason?.code === "PGRST202" ? "The Team Connect database setup is still pending."
      : reason?.code === "42501" ? "This sign-in is not linked to a Team Connect account."
      : "Could not open Team Connect. Check your connection and workspace access.";
    password.focus();
  } finally {
    submit.disabled = false;
  }
});
let menuServerId = null;
let menuChannelId = null;
let menuMessageId = null;
let menuTrigger = null;
const managementOption = $("#open-workspace-management");
const serverInfoOption = $("#open-server-info");
const editMessageOption = $("#edit-message-option");
const archiveChannelOption = $("#archive-channel-option");
const deleteOption = $("#delete-entity");
const serverInfoDialog = $("#server-info-dialog");
const accessDeniedDialog = $("#access-denied-dialog");
const directMessageDialog = $("#direct-message-dialog");
const directMessageHomeButton = $("#open-direct-messages");
const directMessageSearch = $("#direct-message-search");
const directMessageSearchStatus = $("#direct-message-search-status");
const directMessageSearchResults = $("#direct-message-search-results");
let directMessageSearchTimer;
let directMessageSearchVersion = 0;
directMessageHomeButton.addEventListener("click", async () => {
  if (!currentUser || !await updateState(next => { next.activeServerId = null; })) return;
  selectedDirectMessagePeer = null;
  closeSettingsPages();
  render();
});
$("#add-direct-message").addEventListener("click", () => {
  if (!currentUser || directMessageDialog.open) return;
  resetDirectMessageSearch();
  directMessageDialog.showModal();
});
directMessageDialog.addEventListener("close", () => {
  if (!directMessageDialog.open) resetDirectMessageSearch();
});
function resetDirectMessageSearch() {
  clearTimeout(directMessageSearchTimer);
  directMessageSearchVersion += 1;
  directMessageSearch.value = "";
  directMessageSearchStatus.textContent = "";
  directMessageSearchResults.replaceChildren();
}
$("#close-direct-message").addEventListener("click", () => directMessageDialog.close());
directMessageSearch.addEventListener("input", () => {
  clearTimeout(directMessageSearchTimer);
  const version = ++directMessageSearchVersion;
  const query = directMessageSearch.value.trim();
  directMessageSearchResults.replaceChildren();
  directMessageSearchStatus.textContent = query ? "Searching…" : "";
  if (query) directMessageSearchTimer = setTimeout(() => searchDirectMessagePeople(query, version), 180);
});

async function searchDirectMessagePeople(query, version) {
  if (!directMessageDialog.open || version !== directMessageSearchVersion) return;
  try {
    const people = await cloud.searchPeople(query);
    if (!directMessageDialog.open || version !== directMessageSearchVersion) return;
    for (const person of people) {
      const row = node("li");
      const button = node("button", "direct-message-person");
      button.type = "button";
      const avatar = node("span", "avatar");
      avatar.setAttribute("aria-hidden", "true");
      renderAvatar(avatar, person.name, loadUser(person.id)?.photo);
      const identity = node("span");
      identity.append(node("strong", "", person.name), node("small", "", person.email));
      button.append(avatar, identity);
      button.addEventListener("click", () => {
        directMessageDialog.close();
        openDirectConversation(person);
      });
      row.append(button);
      directMessageSearchResults.append(row);
    }
    directMessageSearchStatus.textContent = people.length ? "" : "No matching people.";
  } catch {
    if (directMessageDialog.open && version === directMessageSearchVersion) {
      directMessageSearchStatus.textContent = "Could not search for people. Try again.";
    }
  }
}
$("#close-access-denied").addEventListener("click", () => accessDeniedDialog.close());
const editMessageDialog = $("#edit-message-dialog");
const editMessageInput = $("#edit-message-input");
const editMessageError = $("#edit-message-error");
let editingMessage = null;
function closeContextMenu(restoreFocus = false) {
  $("#context-menu").hidden = true;
  menuServerId = null;
  menuChannelId = null;
  menuMessageId = null;
  if (menuTrigger) menuTrigger.setAttribute("aria-expanded", "false");
  if (restoreFocus) menuTrigger?.focus();
  menuTrigger = null;
}
function openContextMenu(event, serverId, trigger, channelId = null, messageId = null) {
  event.preventDefault();
  if (!currentUser) return;
  const channel = messageChannel(state, { serverId, channelId });
  const message = channel?.messages.find((entry) => entry.id === messageId);
  if (messageId !== null && (!message || channel.archived || message.removedBy ||
    (!isAdmin() && message.authorId !== currentUser.id))) return;
  if (messageId === null && channelId !== null && (!channel || !isAdmin())) return;
  closeProfileMenu();
  closeContextMenu();
  menuServerId = serverId;
  menuChannelId = channelId;
  menuMessageId = messageId;
  const entity = messageId !== null ? "message" : channelId !== null ? "channel" : "server";
  serverInfoOption.hidden = channelId !== null;
  managementOption.hidden = !isAdmin() || entity !== "server";
  editMessageOption.hidden = !message || message.authorId !== currentUser.id;
  archiveChannelOption.hidden = !isAdmin() || !channel || Boolean(message);
  archiveChannelOption.disabled = storageBlocked;
  archiveChannelOption.textContent = channel?.archived ? "Restore channel" : "Archive channel";
  deleteOption.hidden = !message && !isAdmin();
  deleteOption.textContent = message && message.authorId !== currentUser.id ? "Remove message as admin" : `Delete ${entity}`;
  deleteOption.disabled = storageBlocked;
  $("#context-menu").setAttribute("aria-label", `${entity[0].toUpperCase()}${entity.slice(1)} options`);
  menuTrigger = trigger;
  trigger.setAttribute("aria-expanded", "true");
  const menu = $("#context-menu");
  menu.hidden = false;
  const rect = trigger.getBoundingClientRect();
  const keyboard = event.type === "keydown" || (!event.clientX && !event.clientY);
  const x = keyboard ? rect.left : event.clientX;
  const y = keyboard ? rect.bottom : event.clientY;
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - menu.offsetHeight - 8))}px`;
  contextMenuItems()[0]?.focus();
}
function contextMenuItems() {
  return [serverInfoOption, managementOption, editMessageOption, archiveChannelOption, deleteOption].filter((item) => !item.hidden && !item.disabled);
}
function messageChannel(workspace, { serverId, channelId }) {
  return workspace.servers.find((server) => server.id === serverId && canAccess(server))
    ?.channels.find((channel) => channel.id === channelId && canOpenChannel(channel));
}
async function changeMessage(target, change, allowModeration = false) {
  if (!currentUser) return "Sign in to change messages.";
  let changed = false;
  const saved = await updateState((latest) => {
    const channel = messageChannel(latest, target);
    if (!channel || channel.archived) return;
    const index = channel.messages.findIndex((message) =>
      message.id === target.messageId && !message.removedBy &&
      (message.authorId === currentUser.id || (allowModeration && isAdmin())));
    if (index >= 0) {
      changed = change(channel.messages, index);
      if (changed && allowModeration) recordEvent(latest, serverFor(latest, target.serverId), "Moderation", "Removed a message in #" + channel.name);
    }
  });
  if (!saved) return "Could not save your changes. Check your connection or storage and try again.";
  if (!changed) return "This message was changed or removed. Reopen its options to try again.";
  return "";
}
async function deleteServer(serverId) {
  const server = state.servers.find((entry) => entry.id === serverId);
  if (!isAdmin() || storageBlocked || !server || !window.confirm(`Delete server “${server.name}” and all its channels and messages? This cannot be undone.`)) return;
  if (await updateState((next) => {
    recordEvent(next, server, "Servers", "Deleted server");
    if (next.deletedServerIds && !next.deletedServerIds.includes(serverId)) next.deletedServerIds.push(serverId);
    next.servers = next.servers.filter((entry) => entry.id !== serverId);
    if (next.activeServerId === serverId) next.activeServerId = next.servers[0]?.id ?? null;
  })) {
    render();
    $("#add-server").focus();
    $("#message-status").textContent = `Server ${server.name} deleted.`;
  }
}
async function deleteChannel(serverId, channelId) {
  const server = state.servers.find((entry) => entry.id === serverId);
  const channel = server?.channels.find((entry) => entry.id === channelId);
  if (!isAdmin() || storageBlocked || !channel || !window.confirm(`Delete channel #${channel.name} and all its messages? This cannot be undone.`)) return;
  if (await updateState((next) => {
    const target = next.servers.find((entry) => entry.id === serverId);
    if (!target) return;
    recordEvent(next, target, "Channels", "Deleted #" + channel.name);
    target.channels = target.channels.filter((entry) => entry.id !== channelId);
    if (target.activeChannelId === channelId) target.activeChannelId = target.channels[0]?.id ?? null;
  })) {
    render();
    $("#add-channel").focus();
    $("#message-status").textContent = `Channel ${channel.name} deleted.`;
  }
}
archiveChannelOption.addEventListener("click", () => {
  if (!isAdmin() || storageBlocked) return;
  const target = { serverId: menuServerId, channelId: menuChannelId };
  const channel = messageChannel(state, target);
  closeContextMenu(true);
  if (channel) setChannelArchived(target.serverId, target.channelId, !channel.archived);
});
async function setChannelArchived(serverId, channelId, archive) {
  const target = { serverId, channelId };
  const channel = messageChannel(state, target);
  if (!isAdmin() || !channel) return;
  if (archive && !window.confirm(`Archive #${channel.name} and make it read-only?`)) return;
  if (await updateState((latest) => {
    const savedChannel = messageChannel(latest, target);
    if (savedChannel && Boolean(savedChannel.archived) !== archive) {
      savedChannel.archived = archive;
      recordEvent(latest, serverFor(latest, target.serverId), "Channels", (archive ? "Archived #" : "Restored #") + savedChannel.name);
    }
  })) {
    render();
    $("#message-status").textContent = archive ? "Channel archived." : "Channel restored.";
    $("#channel-list").children[activeServer()?.channels.findIndex((entry) => entry.id === channel.id)]?.focus();
  }
}
function openDirectConversation(peer) {
  selectedDirectMessagePeer = peer;
  closeSettingsPages();
  closeSidebar();
  render();
  $("#direct-message-heading").focus();
}

function unreadDirectMessage(conversation) {
  const latest = conversation?.latestIncoming;
  if (!latest) return false;
  const read = directMessageReads.get(conversation.peer.id);
  return !read || compareDirectMessageMarkers(latest, read) > 0;
}

function renderDirectMessages(showConversation) {
  $("#direct-message-navigation").hidden = !currentUser;
  $("#direct-message-home").hidden = !showConversation || !selectedDirectMessagePeer;
  const empty = $("#direct-message-empty");
  empty.hidden = true;
  const list = $("#direct-message-list");
  const scroll = list.scrollTop;
  list.replaceChildren();
  if (!currentUser) return [];

  const conversations = new Map();
  for (const message of state.directMessages ?? []) {
    const peerId = directMessagePeer(message, currentUser.id);
    if (!peerId) continue;
    if (!conversations.has(peerId)) {
      const peer = loadUser(peerId) ?? (peerId === selectedDirectMessagePeer?.id ? selectedDirectMessagePeer : null);
      if (!peer) continue;
      conversations.set(peerId, { peer, messages: [], latest: 0 });
    }
    const conversation = conversations.get(peerId);
    conversation.messages.push(message);
    conversation.latest = Math.max(conversation.latest, Date.parse(message.createdAt));
    if (message.recipientId === currentUser.id &&
      (!conversation.latestIncoming || compareDirectMessageMarkers(message, conversation.latestIncoming) > 0)) {
      conversation.latestIncoming = message;
    }
  }
  const selected = conversations.get(selectedDirectMessagePeer?.id);
  const peer = selected?.peer ?? selectedDirectMessagePeer;
  if (!document.hidden && !chat.hidden && unreadDirectMessage(selected)) {
    const { id, createdAt } = selected.latestIncoming;
    directMessageReads.set(peer.id, { id, createdAt });
    try { localStorage.setItem(scopedKey(DIRECT_MESSAGE_READ_KEY, currentUser.id), JSON.stringify([...directMessageReads])); }
    catch { /* Keep the read position in this tab if storage is unavailable. */ }
  }
  const heading = $("#direct-message-heading");
  heading.textContent = peer?.name ?? "";
  const headerAvatar = $("#direct-message-avatar");
  headerAvatar.hidden = !peer;
  if (peer) renderAvatar(headerAvatar, peer.name, peer.photo ?? loadUser(peer.id)?.photo);
  empty.hidden = !showConversation || !peer || Boolean(selected);
  empty.textContent = "No messages yet.";
  const ordered = [...conversations.values()].sort((a, b) => b.latest - a.latest || a.peer.name.localeCompare(b.peer.name));
  for (const conversation of ordered) {
    const { peer } = conversation;
    const isSelected = peer.id === selectedDirectMessagePeer?.id;
    const button = node("button", `channel-button direct-message-contact${isSelected ? " active" : ""}`);
    const avatar = node("span", "avatar");
    avatar.setAttribute("aria-hidden", "true");
    renderAvatar(avatar, peer.name, peer.photo);
    button.type = "button";
    button.append(avatar, node("span", "", peer.name));
    if (unreadDirectMessage(conversation)) {
      const dot = node("span", "direct-message-unread");
      dot.setAttribute("aria-hidden", "true");
      button.dataset.unread = "true";
      button.setAttribute("aria-label", `${peer.name}, unread messages`);
      button.append(dot);
    }
    if (isSelected) button.setAttribute("aria-current", "page");
    button.addEventListener("click", () => openDirectConversation(peer));
    list.append(button);
  }
  list.scrollTop = scroll;
  return selected?.messages ?? [];
}

function channelReadKey(channelId) {
  return scopedKey(CHANNEL_READ_KEY, currentUser.id) + "/" + channelId;
}

function readMessagesIn(channel) {
  if (!channelReads.has(channel.id)) {
    let ids;
    try { ids = JSON.parse(localStorage.getItem(channelReadKey(channel.id))); }
    catch { /* Keep tracking reads in memory when storage is unavailable. */ }
    channelReads.set(channel.id, new Set(Array.isArray(ids) ? ids : []));
  }
  return channelReads.get(channel.id);
}

function collectChannelNotifications(channel) {
  const visibleId = !document.hidden && !chat.hidden ? channel?.id : null;
  if (visibleId !== viewedChannelId) newlyOpenedMessages.clear();
  const unreadChannels = new Set();
  for (const server of state.servers.filter(canAccess)) {
    for (const entry of server.channels.filter(canOpenChannel)) {
      const seen = readMessagesIn(entry);
      const unread = entry.messages.filter(message =>
        message.authorId !== currentUser.id && !message.removedBy && !seen.has(message.id));
      if (!unread.length) continue;
      if (entry.id !== visibleId) {
        unreadChannels.add(entry.id);
        continue;
      }
      for (const message of unread) {
        if (viewedChannelId !== visibleId) newlyOpenedMessages.add(message.id);
        seen.add(message.id);
      }
      try { localStorage.setItem(channelReadKey(entry.id), JSON.stringify([...seen])); }
      catch { /* The read state still applies in this tab. */ }
    }
  }
  viewedChannelId = visibleId;
  return unreadChannels;
}

function render() {
  refreshAdminSettings();
  closeContextMenu();
  if (serverInfoDialog.open) renderServerInfo();
  if (editMessageDialog.open && editingMessage && !messageChannel(state, editingMessage)) editMessageDialog.close();
  const server = activeServer();
  const channel = activeChannel();
  const unreadChannels = collectChannelNotifications(channel);
  const showDirectMessages = Boolean(currentUser && (!server || selectedDirectMessagePeer));
  const directPeer = showDirectMessages && cloud ? selectedDirectMessagePeer : null;
  const sidebarView = currentUser && !server ? "direct-messages" : "channels";
  if (sidebar.dataset.view !== sidebarView) {
    closeProfileMenu();
    sidebar.dataset.view = sidebarView;
  }
  if (sidebarView === "direct-messages") directMessageHomeButton.setAttribute("aria-current", "page");
  else directMessageHomeButton.removeAttribute("aria-current");
  $("#server-list").replaceChildren(...state.servers.filter(canAccess).map((entry) => {
    const button = node("button", `server-icon${entry.id === server?.id ? " active" : ""}`, entry.name);
    button.type = "button";
    button.title = entry.name;
    button.setAttribute("aria-haspopup", "menu");
    button.setAttribute("aria-expanded", "false");
    button.addEventListener("contextmenu", (event) => openContextMenu(event, entry.id, button));
    button.addEventListener("keydown", (event) => {
      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) openContextMenu(event, entry.id, button);
    });
    const hasUnread = entry.channels.some(channel => unreadChannels.has(channel.id));
    if (hasUnread) button.dataset.unread = "true";
    button.setAttribute("aria-label", hasUnread ? `${entry.name}, unread messages` : entry.name);
    button.setAttribute("aria-pressed", String(entry.id === server?.id));
    button.addEventListener("click", async () => {
      if (await updateState((next) => { next.activeServerId = entry.id; })) {
        selectedDirectMessagePeer = null;
        closeSettingsPages();
        render();
        $("#message-status").textContent = `Switched to ${entry.name}.`;
      }
    });
    return button;
  }));
  menuButton.textContent = server ? "Workspace" : "Direct Messages";
  $("#channel-list").replaceChildren(...(server?.channels ?? []).map((entry) => {
    const button = node("button", `channel-button${entry.id === channel?.id ? " active" : ""}`);
    button.type = "button";
    const hash = node("span", "hash", "#");
    hash.setAttribute("aria-hidden", "true");
    button.append(hash, node("span", "", entry.name));
    if (!canOpenChannel(entry)) {
      const lock = node("span", "channel-lock");
      lock.setAttribute("aria-hidden", "true");
      button.append(lock);
      button.setAttribute("aria-label", "#" + entry.name + " (locked)");
      button.setAttribute("aria-haspopup", "dialog");
      button.addEventListener("click", () => showChannelAccessDenied(entry.name));
      return button;
    }
    if (unreadChannels.has(entry.id)) {
      const dot = node("span", "channel-unread-dot");
      dot.setAttribute("aria-hidden", "true");
      button.append(dot);
      button.setAttribute("aria-label", "#" + entry.name + ", unread messages");
    }
    if (entry.archived) button.append(node("small", "channel-archived", "Archived"));
    if (entry.id === channel?.id) button.setAttribute("aria-current", "page");
    button.addEventListener("click", async () => {
      let selected = false;
      const saved = await updateState(next => {
        if (messageChannel(next, { serverId: server.id, channelId: entry.id })) {
          serverFor(next, server.id).activeChannelId = entry.id;
          selected = true;
        }
      });
      if (!saved) return;
      if (selected) {
        selectedDirectMessagePeer = null;
        closeSettingsPages();
        render(); closeSidebar(); messageInput.focus();
      } else {
        render();
        showChannelAccessDenied(entry.name);
      }
    });
    if (isAdmin()) {
      button.setAttribute("aria-haspopup", "menu");
      button.setAttribute("aria-expanded", "false");
      button.addEventListener("contextmenu", (event) => openContextMenu(event, server.id, button, entry.id));
      button.addEventListener("keydown", (event) => {
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) openContextMenu(event, server.id, button, entry.id);
      });
    }
    return button;
  }));
  chat.setAttribute("aria-label", showDirectMessages ? "Direct Messages" : channel ? `Chat: ${channel.name}` : "Chat");
  chat.dataset.view = showDirectMessages ? "direct-messages" : "channels";
  messageList.setAttribute("aria-label", showDirectMessages ? "Direct messages" : "Channel messages");
  const target = channel ? `#${channel.name}` : (directPeer && (loadUser(directPeer.id)?.name ?? directPeer.name));
  const composerContext = $("#composer-context");
  composerContext.hidden = !channel;
  composerContext.textContent = channel ? `${target} · ${server.name}` : "";
  const canCompose = Boolean(channel || directPeer);
  const directDraft = directMessageDrafts.get(directPeer?.id);
  const composerLabel = $("#composer-label");
  composerLabel.textContent = directPeer ? `Message ${target}` : target || "";
  messageInput.placeholder = target ? `Message ${target}…` : "";
  messageInput.value = directPeer ? directDraft?.text ?? ""
    : pendingDrafts.get(channel?.id)?.text ?? (isAdmin() ? channel?.draft : channel?.drafts?.[currentUser?.id]) ?? "";
  messageForm.style.visibility = canCompose ? "visible" : "hidden";
  messageForm.setAttribute("aria-hidden", String(!canCompose));
  messageForm.inert = !canCompose;
  messageInput.disabled = storageBlocked || !currentUser || !canCompose || Boolean(channel?.archived);
  $("#archived-channel-note").hidden = !channel?.archived;
  $("#add-server").hidden = !isAdmin();
  $("#add-server").disabled = storageBlocked;
  $(".channel-navigation").hidden = !server;
  $("#add-channel").hidden = !isAdmin();
  $("#add-channel").disabled = storageBlocked || !server;
  messageForm.querySelector("button").disabled = messageInput.disabled || (directPeer ? Boolean(sendingDirectMessage) : messageSending);
  $("#message-error").textContent = directDraft?.error ?? "";
  const directMessages = renderDirectMessages(showDirectMessages);
  messageList.hidden = showDirectMessages && !directMessages.length;
  renderMessages(channel?.messages ?? directMessages, channel);
  document.title = channel ? `${server.name} · #${channel.name} | TeamConnect`
    : directPeer ? `${target} | TeamConnect` : server ? `${server.name} | TeamConnect` : "TeamConnect";
}
function showChannelAccessDenied(channelName) {
  if (!currentUser || accessDeniedDialog.open) return;
  $("#access-denied-description").textContent = `Ask a workspace admin for access to #${channelName}.`;
  accessDeniedDialog.showModal();
}
function openCreate(mode, serverId = activeServer()?.id) {
  if (!isAdmin() || storageBlocked || (mode === "channel" && !serverFor(state, serverId))) return;
  dialogMode = mode;
  createServerId = serverId;
  const isServer = mode === "server";
  $("#create-form").reset();
  $("#dialog-title").textContent = isServer ? "Create a server" : "Create a channel";
  $("#dialog-description").textContent = "";
  $("#entity-label").textContent = isServer ? "Server name" : "Channel name";
  const nameInput = $("#entity-name");
  nameInput.placeholder = "";
  nameInput.maxLength = isServer ? MAX_SERVER_NAME_LENGTH : 60;
  $("#dialog-hint").textContent = "";
  $("#create-submit").textContent = `Create ${mode}`;
  $("#dialog-error").textContent = "";
  dialog.showModal();
  $("#entity-name").focus();
}
let infoServerId = null;
function openServerInfo(serverId) {
  infoServerId = serverId;
  if (!renderServerInfo()) return;
  $("#server-members").open = false;
  serverInfoDialog.showModal();
}
serverInfoOption.addEventListener("click", () => {
  const id = menuServerId;
  closeContextMenu(true);
  openServerInfo(id);
});
managementOption.addEventListener("click", () => {
  const serverId = menuServerId;
  if (!isAdmin() || menuChannelId !== null || !serverFor(state, serverId)) return;
  closeContextMenu(true);
  openAdminSection(0, serverId);
});
const addMemberDialog = $("#add-member-dialog");
let memberTargetId = null;
function openAddMember(serverId) {
  const server = serverFor(state, serverId);
  if (!isAdmin() || !server || storageBlocked) return;
  memberTargetId = server.id;
  $("#add-member-title").textContent = "Add member to " + server.name;
  $("#member-email").value = "";
  $("#add-member-error").textContent = "";
  addMemberDialog.showModal();
}
$("#cancel-add-member").addEventListener("click", () => addMemberDialog.close());
$("#add-member-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (!isAdmin() || !addMemberDialog.open) return;
  const email = $("#member-email").value.trim().toLowerCase();
  const directory = cloudEnabled ? cloudAccounts : demoUsers;
  const id = Object.keys(directory).find(id => directory[id].email.toLowerCase() === email);
  const error = $("#add-member-error");
  if (!id) {
    error.textContent = "No account has that sign-in email.";
    return;
  }
  let issue = "";
  const saved = await updateState(latest => {
    const server = latest.servers.find(entry => entry.id === memberTargetId);
    if (!server) issue = "This server no longer exists.";
    else if (memberIds(server).includes(id)) issue = "This person already has access.";
    else {
      server.memberIds = [...memberIds(server), id];
      recordEvent(latest, server, "Membership", "Added " + directory[id].email);
    }
  });
  if (!saved || issue) {
    error.textContent = issue || "Could not save the membership change. Try again.";
    return;
  }
  addMemberDialog.close();
  render();
  $("#admin-status").textContent = directory[id].name + " added to the server.";
  $("#admin-title").focus();
});

function renderServerInfo() {
  const server = state.servers.find(entry => entry.id === infoServerId);
  if (!canAccess(server)) {
    if (serverInfoDialog.open) serverInfoDialog.close();
    return false;
  }
  const ids = memberIds(server);
  $("#server-member-count").textContent = ids.length + (ids.length === 1 ? " member" : " members");
  $("#server-member-list").replaceChildren(...ids.map(id => memberRow(id)));
  const createdAt = typeof server.createdAt === "string" ? Date.parse(server.createdAt) : NaN;
  $("#server-info-name").textContent = server.name;
  $("#server-info-creator").textContent = typeof server.createdBy === "string" && server.createdBy.trim()
    ? server.createdBy
    : "Unavailable";
  $("#server-info-created").textContent = Number.isFinite(createdAt)
    ? new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(createdAt)
    : "Unavailable";
  $("#server-info-channels").textContent = server.channels.length.toLocaleString();
  return true;
}
$("#close-server-info").addEventListener("click", () => serverInfoDialog.close());
editMessageOption.addEventListener("click", () => {
  const target = { serverId: menuServerId, channelId: menuChannelId, messageId: menuMessageId };
  const channel = messageChannel(state, target);
  const message = channel?.messages.find((entry) =>
    entry.id === target.messageId && entry.authorId === currentUser?.id && !entry.removedBy);
  if (!message || channel.archived) return;
  closeContextMenu(true);
  editingMessage = { ...target, text: message.text, editedAt: message.editedAt };
  editMessageInput.value = message.text;
  editMessageError.textContent = "";
  editMessageDialog.showModal();
});
$("#cancel-message-edit").addEventListener("click", () => editMessageDialog.close());
editMessageDialog.addEventListener("close", () => {
  if (!editMessageDialog.open) editingMessage = null;
});
editMessageInput.addEventListener("input", () => { editMessageError.textContent = ""; });
$("#edit-message-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!editingMessage) return;
  const text = editMessageInput.value.trim();
  if (!text || text.length > MAX_MESSAGE_LENGTH) {
    editMessageError.textContent = "Enter a message of 1–2,000 characters.";
    editMessageInput.focus();
    return;
  }
  const target = editingMessage;
  const error = await changeMessage(target, (messages, index) => {
    const message = messages[index];
    if (message.text !== target.text || message.editedAt !== target.editedAt) return false;
    if (message.text !== text) {
      message.text = text;
      message.editedAt = new Date().toISOString();
    }
    return true;
  });
  if (error) {
    editMessageError.textContent = error;
    return;
  }
  editMessageDialog.close();
  refreshAfterMessageChange("Message saved.");
});
function refreshAfterMessageChange(status) {
  const scrollTop = messageList.scrollTop;
  render();
  messageList.scrollTop = scrollTop;
  messageInput.focus({ preventScroll: true });
  $("#message-status").textContent = status;
}
deleteOption.addEventListener("click", async () => {
  const serverId = menuServerId;
  const channelId = menuChannelId;
  const messageId = menuMessageId;
  closeContextMenu(true);
  if (messageId !== null) {
    const target = { serverId, channelId, messageId };
    const message = messageChannel(state, target)?.messages.find((entry) => entry.id === messageId);
    if (!currentUser || !message || (message.authorId !== currentUser.id && !isAdmin())) return;
    const moderation = message.authorId !== currentUser.id;
    if (!window.confirm(moderation
      ? "Remove this message as an admin? The channel will show a removal marker."
      : "Delete this message? This cannot be undone.")) return;
    const error = await changeMessage(target, (messages, index) => {
      if (moderation) {
        messages[index].text = "";
        messages[index].removedBy = currentUser.id;
      } else messages.splice(index, 1);
      return true;
    }, moderation);
    if (error) $("#message-error").textContent = error;
    else refreshAfterMessageChange(moderation ? "Message removed by admin." : "Message deleted.");
  } else if (channelId) {
    deleteChannel(serverId, channelId);
  } else {
    deleteServer(serverId);
  }
});
document.addEventListener("pointerdown", (event) => {
  if (!$("#context-menu").contains(event.target)) closeContextMenu();
});
document.addEventListener("keydown", (event) => {
  if ($("#context-menu").hidden) return;
  if (event.key === "Escape" || event.key === "Tab") {
    if (event.key === "Escape") event.preventDefault();
    closeContextMenu(true);
    return;
  }
  const items = contextMenuItems();
  if (!items.length || !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const current = items.indexOf(document.activeElement);
  if (event.key === "Home") items[0].focus();
  else if (event.key === "End") items.at(-1).focus();
  else if (event.key === "ArrowDown") items[(current + 1) % items.length].focus();
  else items[(current <= 0 ? items.length : current) - 1].focus();
});
window.addEventListener("resize", () => closeContextMenu());
document.addEventListener("scroll", () => closeContextMenu(), true);
$("#add-server").addEventListener("click", () => openCreate("server"));
$("#add-channel").addEventListener("click", () => openCreate("channel"));
$("#cancel-dialog").addEventListener("click", () => dialog.close());
$("#close-dialog").addEventListener("click", () => dialog.close());
$("#create-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!isAdmin()) return;
  const isChannel = dialogMode === "channel";
  let name = $("#entity-name").value.trim();
  if (isChannel) name = name.toLowerCase().replace(/\s+/g, "-");
  if (!name || (isChannel && (name.length > 60 || !/^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u.test(name)))) {
    $("#dialog-error").textContent = isChannel ? "Enter a channel name using letters, numbers, and single hyphens." : "Enter a server name.";
    return;
  }
  if (!isChannel && name.length > MAX_SERVER_NAME_LENGTH) {
    $("#dialog-error").textContent = `Use ${MAX_SERVER_NAME_LENGTH} characters or fewer for the server name.`;
    return;
  }
  const serverId = createServerId;
  let creationError = "";
  const saved = await updateState((next) => {
    if (!isChannel) {
      const created = makeServer(name);
      recordEvent(next, created, "Servers", "Created server");
      next.servers.push(created); next.activeServerId = created.id;
    } else {
      const server = next.servers.find((s) => s.id === serverId);
      if (!server) { creationError = "This server no longer exists."; return; }
      if (server.channels.some((entry) => entry.name.toLowerCase() === name)) {
        creationError = "A channel with this name already exists.";
        return;
      }
      const channel = makeChannel(name);
      recordEvent(next, server, "Channels", "Created #" + name);
      server.channels.push(channel); server.activeChannelId = channel.id;
    }
  });
  if (creationError) { $("#dialog-error").textContent = creationError; return; }
  if (!saved) { $("#dialog-error").textContent = "Could not save. Check your connection or storage and try again."; return; }
  selectedDirectMessagePeer = null;
  const status = `${isChannel ? "Channel" : "Server"} ${name} created.`;
  dialog.close();
  if (isChannel && !$("#admin-page").hidden && adminSection === 0) {
    render();
    $("#admin-status").textContent = status;
    $("#admin-title").focus();
  } else {
    closeSettingsPages();
    render();
    closeSidebar();
    messageInput.focus();
    $("#message-status").textContent = status;
  }
});
async function sendDirectMessage(peer, text) {
  const sender = currentUser;
  const draft = directMessageDrafts.get(peer.id) ?? { text: messageInput.value };
  const attempt = draft.attempt?.text === text ? draft.attempt : { id: id(), senderId: sender.id, recipientId: peer.id, text };
  draft.attempt = attempt;
  draft.error = "";
  directMessageDrafts.set(peer.id, draft);
  sendingDirectMessage = attempt;
  $("#message-error").textContent = "";
  messageForm.querySelector("button").disabled = true;
  let saved = false;
  try {
    saved = await queueCloud(async (_authId, isCurrent) => {
      const message = await cloud.sendDirectMessage(attempt);
      if (!isCurrent()) return false;
      if (!validDirectMessage(message) || message.id !== attempt.id ||
          message.authorId !== sender.id || message.recipientId !== peer.id) throw new Error("Invalid direct message response.");
      if (!state.directMessages.some(entry => entry.id === message.id)) state.directMessages.push(message);
      return true;
    });
  } catch (error) {
    if (sender !== currentUser) return;
    if (error.code === "direct_message_conflict" || error.code === "23505") draft.attempt = null;
    draft.error = "Could not send the message. Try again.";
    refreshCloud();
  }
  if (sendingDirectMessage !== attempt) return;
  sendingDirectMessage = null;
  if (saved) {
    draft.attempt = null;
    if (draft.text.trim() === text) directMessageDrafts.delete(peer.id);
  }
  if (saved || selectedDirectMessagePeer?.id === peer.id) render();
  if (saved && selectedDirectMessagePeer?.id === peer.id && !chat.hidden) {
    $("#message-status").textContent = "Message sent.";
    messageInput.focus();
  }
}

messageForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const channel = activeChannel();
  const peer = selectedDirectMessagePeer;
  if (messageInput.disabled || (peer ? sendingDirectMessage : messageSending) || (!channel && !peer)) return;
  const text = messageInput.value.trim();
  if (!text || text.length > MAX_MESSAGE_LENGTH) {
    $("#message-error").textContent = "Enter a message of 1–2,000 characters.";
    messageInput.focus(); return;
  }
  if (peer) return sendDirectMessage(peer, text);
  const channelId = channel.id;
  const serverId = activeServer()?.id;
  const draft = pendingDrafts.get(channelId);
  if (draft) clearTimeout(draft.timer);
  const previousAttempt = pendingMessages.get(channelId);
  const message = previousAttempt?.text === text ? previousAttempt
    : { id: id(), authorId: currentUser.id, authorName: currentUser.name, text, createdAt: new Date().toISOString() };
  pendingMessages.set(channelId, message);
  const sender = currentUser;
  let sent = false;
  messageSending = true;
  messageForm.querySelector("button").disabled = true;
  const saved = await updateState((next) => {
    const channel = messageChannel(next, { serverId, channelId });
    if (!channel || channel.archived) return;
    if (!channel.messages.some(entry => entry.id === message.id)) {
      channel.messages.push(message);
      if (!cloudEnabled && !isAdmin() && /(?:^|\s)@admin\b/i.test(text)) {
        recordEvent(next, serverFor(next, serverId), "Mentions", "Mentioned @Admin in #" + channel.name);
      }
    }
    if (isAdmin()) channel.draft = "";
    else if (channel.drafts) delete channel.drafts[currentUser.id];
    sent = true;
  });
  messageSending = false;
  if (sender !== currentUser) return;
  if (saved) pendingMessages.delete(channelId);
  messageForm.querySelector("button").disabled = messageInput.disabled;
  if (draft && pendingDrafts.get(channelId) === draft) {
    if (saved && sent) pendingDrafts.delete(channelId);
    else draft.timer = setTimeout(() => { void saveCloudDraft(channelId); }, 400);
  }
  if (saved && sent) {
    render(); $("#message-status").textContent = "Message sent."; messageInput.focus();
  } else if (saved) {
    render();
    $("#message-error").textContent = "This channel is read-only or unavailable.";
  }
});
messageInput.addEventListener("input", () => {
  if (messageInput.disabled) return;
  $("#message-error").textContent = ""; $("#message-status").textContent = "";
  const text = messageInput.value;
  const peer = selectedDirectMessagePeer;
  if (peer) {
    const draft = directMessageDrafts.get(peer.id) ?? {};
    draft.text = text;
    draft.error = "";
    directMessageDrafts.set(peer.id, draft);
    return;
  }
  const channel = activeChannel();
  if (!channel || channel.archived) return;
  const channelId = channel.id;
  const serverId = activeServer()?.id;
  if (cloudEnabled) {
    const previous = pendingDrafts.get(channelId);
    if (previous) clearTimeout(previous.timer);
    const draft = { serverId, text, timer: setTimeout(() => { void saveCloudDraft(channelId); }, 400) };
    pendingDrafts.set(channelId, draft);
  } else {
    updateState(next => applyDraft(next, { serverId, channelId }, text));
  }
});
function applyDraft(workspace, target, text) {
  const channel = messageChannel(workspace, target);
  if (!channel || channel.archived) return;
  if (isAdmin()) channel.draft = text;
  else {
    channel.drafts ??= {};
    channel.drafts[currentUser.id] = text;
  }
}

async function saveCloudDraft(channelId) {
  const draft = pendingDrafts.get(channelId);
  if (!draft) return;
  clearTimeout(draft.timer);
  const saved = await updateState(next => applyDraft(next, { serverId: draft.serverId, channelId }, draft.text));
  if (saved && pendingDrafts.get(channelId) === draft) pendingDrafts.delete(channelId);
}

messageInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); messageForm.requestSubmit(); }
});
menuButton.addEventListener("click", () => {
  const open = sidebar.classList.toggle("open"); menuButton.setAttribute("aria-expanded", String(open));
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && sidebar.classList.contains("open") && !dialog.open && !accessDeniedDialog.open && !directMessageDialog.open) { closeSidebar(); menuButton.focus(); }
});
window.addEventListener("storage", (event) => {
  if (currentUser && event.key?.startsWith(scopedKey(CHANNEL_READ_KEY, currentUser.id) + "/")) {
    channelReads.delete(event.key.slice((scopedKey(CHANNEL_READ_KEY, currentUser.id) + "/").length));
    render();
    return;
  }
  if (cloudEnabled) return;
  if (event.key === PRESENCE_KEY || event.key?.startsWith(PRESENCE_KEY + ".")) {
    if (currentUser && event.key === scopedKey(PRESENCE_KEY, currentUser.id)) {
      presence = loadPresence();
      renderPresence();
    }
    refreshMemberStatuses(event.key);
  }
  if (event.key === null || (currentUser && event.key === scopedKey(APPEARANCE_KEY, currentUser.id))) {
    appearance = loadAppearance();
    renderAppearance();
  }
  if (event.key === STORAGE_KEY || event.key === null) {
    state = loadState();
    if (!storageBlocked) workspaceError("");
    render();
  }
});
initAdminSettings();
renderSession();
if (cloudEnabled) void startCloud();
else {
  $("#sign-in-submit").disabled = true;
  $("#sign-in-error").textContent = "Open Team Connect through its configured server to sign in.";
}

function updateMemberStatus(indicator, userId) {
  const status = loadPresence(userId);
  indicator.setAttribute("data-presence", status);
  indicator.textContent = presenceOptions[status].label;
}

function refreshMemberStatuses(storageKey) {
  for (const indicator of document.querySelectorAll("#admin-results [data-member-status]")) {
    const userId = indicator.getAttribute("data-member-status");
    if (storageKey === scopedKey(PRESENCE_KEY, userId)) updateMemberStatus(indicator, userId);
  }
}

function memberRow(id, server = null) {
  const member = loadUser(id);
  const row = node("li", "member-row");
  const identity = node("div");
  const directory = cloudEnabled ? cloudAccounts : demoUsers;
  const details = directory[id]?.email ? [directory[id].email] : [];
  if (server && member.designation.trim()) details.push(member.designation.trim());
  details.push(member.role);
  const name = node("div", "member-name");
  name.append(node("strong", "", member.name));
  if (server) {
    const status = node("span", "member-status");
    status.setAttribute("data-member-status", id);
    updateMemberStatus(status, id);
    name.append(status);
  }
  identity.append(name, node("small", "", details.join(" · ")));
  row.append(identity);
  if (server && isAdmin() && id !== currentUser.id && id !== ADMIN_ID) {
    const remove = node("button", "button secondary member-remove", "Remove");
    remove.type = "button";
    remove.setAttribute("aria-label", "Remove " + member.name + " from " + server.name);
    remove.addEventListener("click", async () => {
      if (!isAdmin() || !window.confirm("Remove " + member.name + " from " + server.name + "? They will lose access to its channels.")) return;
      const saved = await updateState(latest => {
        const target = latest.servers.find(entry => entry.id === server.id);
        if (target && memberIds(target).includes(id)) {
          target.memberIds = memberIds(target).filter(memberId => memberId !== id);
          recordEvent(latest, target, "Membership", "Removed " + directory[id].email);
        }
      });
      if (saved) {
        render();
        $("#admin-status").textContent = member.name + " removed from the server.";
        $("#admin-title").focus();
      } else $("#admin-status").textContent = "Could not save the membership change. Try again.";
    });
    row.append(remove);
  }
  return row;
}
