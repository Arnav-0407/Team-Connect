const entry = document.querySelector("#team-entry");
const accountForm = document.querySelector("#team-account-form");
const companyField = document.querySelector("#company-field");
const company = document.querySelector("#team-name");
const email = document.querySelector("#work-email");
const password = document.querySelector("#team-password");
const passwordToggle = document.querySelector("#team-password-toggle");
const passwordNote = document.querySelector("#team-password-note");
const formError = document.querySelector("#form-error");
const accountSubmit = accountForm.querySelector('[type="submit"]');
const modeSwitch = document.querySelector("#team-mode-switch");
const dashboard = document.querySelector("#team-dashboard");
const teamName = document.querySelector("#team-company-name");
const profileDialog = document.querySelector("#team-profile-dialog");
const profileForm = document.querySelector("#team-profile-form");
const profileName = document.querySelector("#team-profile-name");
const profileJobTitle = document.querySelector("#team-profile-job-title");
const profileError = document.querySelector("#team-profile-error");
const profileCancel = document.querySelector("#team-profile-cancel");
const profileSubmit = profileForm.querySelector('[type="submit"]');
const deleteTeam = document.querySelector("#team-delete");
const deleteDialog = document.querySelector("#team-delete-dialog");
const deleteForm = document.querySelector("#team-delete-form");
const deleteName = document.querySelector("#team-delete-name");
const deleteConfirmation = document.querySelector("#team-delete-confirmation");
const deleteError = document.querySelector("#team-delete-error");
const deleteCancel = document.querySelector("#team-delete-cancel");
const deleteSubmit = document.querySelector("#team-delete-submit");
const addPerson = document.querySelector("#team-add-person");
const teamAccess = document.querySelector("#team-access-panel");
const teamCurrentEmail = document.querySelector("#team-current-email");
const teamSignOut = document.querySelector("#team-sign-out");
const teamSwitchAccount = document.querySelector("#team-switch-account");
const memberPassword = document.querySelector("#member-password");
const memberPasswordToggle = document.querySelector("#member-password-toggle");
const inviteDialog = document.querySelector("#team-invitation-dialog");
const inviteLink = document.querySelector("#team-invite-link");
const inviteRecipient = document.querySelector("#team-invite-recipient");
const copyStatus = document.querySelector("#team-copy-status");
const pageStatus = document.querySelector("#team-page-status");
const memberStatus = document.querySelector("#team-member-status");
const config = globalThis.teamConnectConfig;
const joinId = new URLSearchParams(location.search).get("join");
const inviteId = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(joinId ?? "") ? joinId : null;
const authRedirect = new URLSearchParams(location.hash.slice(1));
const confirmingInvite = Boolean(config?.invitationAuth && (authRedirect.has("access_token") || authRedirect.has("error_code")));
let mode = "";
let accountId;
let editingAccountId;
let authClient;
const authEvents = typeof BroadcastChannel === "function" ? new BroadcastChannel("team-connect-auth") : null;

function showMessage(element, message) {
  element.textContent = message;
  element.hidden = !message;
}

function setMode(next) {
  mode = next;
  const signingIn = mode === "sign-in";
  const creatingCompany = mode === "setup";
  const settingPassword = mode === "join";
  document.querySelector("#access-title").textContent = signingIn ? "Sign in to Manage Teams"
    : creatingCompany ? "Create New Workspace For Your Company" : "Set Your Password";
  companyField.hidden = !creatingCompany;
  company.disabled = !creatingCompany;
  document.querySelector("#team-email-label").textContent = creatingCompany ? "Owner Email"
    : settingPassword ? "Confirm your email" : "Work email";
  document.querySelector("#team-password-label").textContent = settingPassword ? "Set password" : "Password";
  email.placeholder = creatingCompany ? "owner@company.com" : "name@company.com";
  password.autocomplete = signingIn ? "current-password" : "new-password";
  password.minLength = signingIn ? 0 : 12;
  setPasswordVisible(password, passwordToggle, false);
  passwordNote.hidden = signingIn;
  accountSubmit.textContent = signingIn ? "Sign in" : creatingCompany ? "Start Team Setup" : "Set Password";
  modeSwitch.hidden = settingPassword;
  modeSwitch.textContent = signingIn ? (inviteId ? "Create an account to join" : "Create a new workspace")
    : "Already have an account? Sign in";
  showMessage(formError, "");
}

async function request(path, body) {
  const response = await fetch("/api/" + path, body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.message), { status: response.status, code: data.code });
  return data;
}

function failureMessage(error) {
  if (error?.code === "auth_member_delete_failed" || (error?.status && error.status < 500)) return error.message;
  return "Team Connect couldn’t complete this request. Check your connection and try again.";
}

async function invitationAuth() {
  if (authClient) return authClient;
  await new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "/js/supabase-sdk.js";
    script.onload = resolve;
    script.onerror = reject;
    document.head.append(script);
  });
  const { url, publishableKey } = config.invitationAuth;
  authClient = globalThis.supabase.createClient(url, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: true, flowType: "implicit" }
  });
  return authClient;
}

async function openTeam() {
  authEvents?.postMessage("session-changed");
  await loadDashboard();
  if (inviteId) history.replaceState(null, "", location.pathname);
  document.querySelector("#team-title").focus();
}

function openSignIn(status, invitationId) {
  const url = new URL("/sign-in/", location.origin);
  url.searchParams.set("invite", status);
  if (invitationId) url.searchParams.set("join", invitationId);
  location.replace(url.href);
}

async function acceptInvitation(session, id) {
  const confirmation = await request("team-invitation-accept", { accessToken: session.access_token, invitationId: id });
  try {
    sessionStorage.setItem("team-connect.invitation-confirmation", JSON.stringify(confirmation));
  } catch {
    // The confirmation page can still link to sign-in if browser storage is unavailable.
  }
  location.replace(new URL("/invitation-confirmed/", location.origin).href);
}

async function signUpForInvitation(credentials) {
  await request("team-invitation-check", { email: credentials.email, invitationId: inviteId });
  const auth = await invitationAuth();
  const { data, error } = await auth.auth.signUp({
    ...credentials,
    options: {
      emailRedirectTo: new URL("/request-access/", location.origin).href,
      data: { team_connect_invitation: inviteId }
    }
  });
  if (error?.code === "user_already_exists" || error?.code === "email_exists" || data?.user?.identities?.length === 0) {
    openSignIn("existing", inviteId);
    return;
  }
  if (error) throw error;
  if (data.session) await acceptInvitation(data.session, inviteId);
  else openSignIn("confirm-email", inviteId);
}

async function finishEmailConfirmation() {
  if (authRedirect.has("error_code")) {
    openSignIn("confirmation-issue");
    return;
  }
  showMessage(pageStatus, "Confirming your invitation…");
  let pending;
  try {
    const auth = await invitationAuth();
    const { data: { session }, error } = await auth.auth.getSession();
    if (error) throw error;
    pending = session?.user?.user_metadata?.team_connect_invitation;
    if (typeof pending === "string") await acceptInvitation(session, pending);
    else openSignIn("confirmation-issue");
  } catch (error) {
    if (pending && error.code === "invitation_unavailable") {
      const url = new URL(location.pathname, location.origin);
      url.searchParams.set("join", pending);
      location.replace(url.href);
    } else openSignIn("confirmation-issue", pending);
  }
}

function memberRow(person, { pending = false, removable = false, editable = false } = {}) {
  const row = document.createElement("li");
  const details = document.createElement("div");
  const name = document.createElement("strong");
  name.textContent = person.name;
  details.append(name);
  if (person.jobTitle) {
    const title = document.createElement("small");
    title.textContent = person.jobTitle;
    details.append(title);
  }
  if (person.email) {
    const address = document.createElement("small");
    address.textContent = person.email;
    details.append(address);
  }
  const role = document.createElement("span");
  role.className = "team-role";
  role.textContent = person.owner ? "Owner" : person.role;
  row.append(details, role);
  if (editable) {
    const edit = document.createElement("button");
    edit.className = "button secondary small";
    edit.id = "team-edit-profile";
    edit.type = "button";
    edit.textContent = "Edit";
    edit.setAttribute("aria-label", "Edit your name and job title");
    edit.addEventListener("click", () => {
      editingAccountId = person.id;
      profileName.value = person.name;
      profileJobTitle.value = person.jobTitle;
      showMessage(profileError, "");
      profileDialog.showModal();
    });
    row.append(edit);
  }
  if (pending) {
    row.dataset.invitationId = person.id;
    const actions = document.createElement("span");
    actions.className = "team-invitation-row-actions";
    const button = document.createElement("button");
    button.className = "button secondary small invitation-link-button";
    button.type = "button";
    button.textContent = "Share link";
    button.setAttribute("aria-label", "Share invitation for " + person.name);
    button.addEventListener("click", () => shareInvitation(person));
    const revoke = document.createElement("button");
    revoke.className = "button secondary small team-revoke-button";
    revoke.type = "button";
    revoke.textContent = "Revoke link";
    revoke.setAttribute("aria-label", "Revoke invitation for " + person.name);
    revoke.addEventListener("click", async () => {
      if (!window.confirm(`Revoke the invitation for ${person.name}? The link will stop working.`)) return;
      revoke.disabled = true;
      showMessage(memberStatus, "");
      try {
        await request("team-invitations/revoke", { accountId, invitationId: person.id });
        const invitations = document.querySelector("#team-invitations");
        invitations.querySelector(`[data-invitation-id="${CSS.escape(person.id)}"]`)?.remove();
        document.querySelector("#team-pending").hidden = !invitations.children.length;
        document.querySelector("#team-title").focus();
        showMessage(memberStatus, "Invitation revoked.");
      } catch (error) {
        showMessage(memberStatus, failureMessage(error));
        revoke.disabled = false;
      }
    });
    actions.append(button, revoke);
    row.append(actions);
  }
  if (removable) {
    row.dataset.memberId = person.id;
    const remove = document.createElement("button");
    remove.className = "button secondary small team-remove-button";
    remove.type = "button";
    remove.textContent = "Remove member";
    remove.setAttribute("aria-label", "Remove member " + person.name);
    remove.addEventListener("click", async () => {
      const consequence = person.supabaseAuth ? "This permanently deletes their Supabase Auth account."
        : "They’ll lose access to this workspace.";
      if (!window.confirm(`Remove ${person.name} from your team? ${consequence}`)) return;
      remove.disabled = true;
      showMessage(memberStatus, "");
      try {
        await request("team-members/remove", { accountId, memberId: person.id });
        document.querySelector(`#team-members [data-member-id="${CSS.escape(person.id)}"]`)?.remove();
        document.querySelector("#team-title").focus();
        showMessage(memberStatus, "Member removed.");
      } catch (error) {
        showMessage(memberStatus, failureMessage(error));
        remove.disabled = false;
      }
    });
    row.append(remove);
  }
  return row;
}

async function loadDashboard() {
  renderDashboard(await request("team"));
}

function renderDashboard(team) {
  accountId = team.accountId;
  teamName.textContent = team.name;
  const signedIn = team.members.find(person => person.id === accountId);
  const isOwner = signedIn?.owner === true;
  deleteTeam.hidden = !isOwner;
  document.querySelector("#team-members").replaceChildren(...team.members.map(person => memberRow(person, {
    editable: person.id === accountId,
    removable: team.canManage && person.id !== accountId && !person.owner && (isOwner || person.role === "Employee")
  })));
  document.querySelector("#team-invitations").replaceChildren(...team.invitations.map(person => memberRow(person, { pending: true })));
  document.querySelector("#team-pending").hidden = !team.invitations.length;
  addPerson.hidden = !team.canManage;
  teamAccess.hidden = team.canManage;
  teamCurrentEmail.textContent = signedIn?.email ?? "your employee account";
  entry.hidden = true;
  dashboard.hidden = false;
}

profileCancel.addEventListener("click", () => profileDialog.close());
profileDialog.addEventListener("cancel", event => {
  if (profileSubmit.disabled) event.preventDefault();
});
profileForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (profileSubmit.disabled) return;
  const name = profileName.value.trim();
  if (!name) {
    showMessage(profileError, "Enter your name.");
    profileName.focus();
    return;
  }
  profileSubmit.disabled = profileCancel.disabled = profileName.disabled = profileJobTitle.disabled = true;
  showMessage(profileError, "");
  try {
    const team = await request("team/profile", { accountId: editingAccountId, name, jobTitle: profileJobTitle.value.trim() });
    renderDashboard(team);
    profileDialog.close();
    document.querySelector("#team-edit-profile").focus();
    showMessage(memberStatus, "Profile updated.");
  } catch (error) {
    showMessage(profileError, failureMessage(error));
  } finally {
    profileSubmit.disabled = profileCancel.disabled = profileName.disabled = profileJobTitle.disabled = false;
  }
});

function shareInvitation(invitation) {
  const direct = invitation.signIn === true;
  const url = new URL(direct ? "/sign-in/" : "/request-access/", config.invitationSiteUrl || location.origin);
  if (!direct) url.searchParams.set("join", invitation.id);
  inviteLink.value = url.href;
  inviteRecipient.textContent = invitation.email;
  inviteDialog.querySelector(".invitation-status").textContent = direct ? "Account ready" : "Pending";
  document.querySelector("#team-invite-note").textContent = direct
    ? "Share this link and give your teammate their password separately."
    : (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      ? "This link only works on this computer. Use the hosted Team Connect site to invite someone on another device."
      : "This invitation link expires after seven days.");
  document.querySelector("#team-invite-link-label").textContent = direct ? "Sign-in link" : "Invitation link";
  copyStatus.textContent = "";
  inviteDialog.showModal();
  inviteLink.select();
}

modeSwitch.addEventListener("click", () => {
  setMode(mode === "sign-in" ? (inviteId ? "join" : "setup") : "sign-in");
  document.querySelector("#access-title").focus();
});

accountForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (accountSubmit.disabled) return;
  showMessage(formError, "");
  if (mode === "setup" && !company.value.trim()) {
    showMessage(formError, "Enter a company name.");
    company.focus();
    return;
  }
  const credentials = { email: email.value.trim(), password: password.value };
  accountSubmit.disabled = true;
  modeSwitch.disabled = true;
  try {
    if (mode === "join" && config.invitationAuth) {
      await signUpForInvitation(credentials);
      return;
    }
    if (mode === "sign-in") await request("sign-in", { ...credentials, invitationId: inviteId });
    else await request("team-sign-up", {
      ...credentials,
      companyName: inviteId ? undefined : company.value.trim(),
      invitationId: inviteId
    });
    await openTeam();
  } catch (error) {
    if (inviteId && error.code === "invitation_unavailable") location.reload();
    else showMessage(formError, failureMessage(error));
  } finally {
    password.value = "";
    setPasswordVisible(password, passwordToggle, false);
    accountSubmit.disabled = false;
    modeSwitch.disabled = false;
  }
});

function setPasswordVisible(input, toggle, visible) {
  input.type = visible ? "text" : "password";
  const label = visible ? "Hide password" : "Show password";
  toggle.setAttribute("aria-label", label);
  toggle.title = label;
}

passwordToggle.addEventListener("click", () => setPasswordVisible(password, passwordToggle, password.type === "password"));
memberPasswordToggle.addEventListener("click", () => setPasswordVisible(memberPassword, memberPasswordToggle, memberPassword.type === "password"));
addPerson.addEventListener("reset", () => setPasswordVisible(memberPassword, memberPasswordToggle, false));

addPerson.addEventListener("submit", async event => {
  event.preventDefault();
  const submit = addPerson.querySelector('[type="submit"]');
  if (submit.disabled) return;
  const feedback = document.querySelector("#team-invite-error");
  showMessage(feedback, "");
  const fields = new FormData(addPerson);
  submit.disabled = true;
  try {
    const invitation = await request("team-invitations", {
      accountId,
      name: fields.get("fullName"),
      email: fields.get("email"),
      role: fields.get("role"),
      jobTitle: fields.get("jobTitle"),
      password: memberPassword.disabled ? undefined : memberPassword.value || undefined
    });
    addPerson.reset();
    shareInvitation({ ...invitation, email: fields.get("email").trim() });
    await loadDashboard();
  } catch (error) {
    showMessage(feedback, failureMessage(error));
  } finally {
    submit.disabled = false;
  }
});

document.querySelector("#team-copy-link").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(inviteLink.value);
    copyStatus.textContent = "Link copied.";
  } catch {
    inviteLink.select();
    copyStatus.textContent = "Select and copy the link to share it.";
  }
});

function leaveDashboard(next, message = "") {
  accountId = undefined;
  document.querySelector("#team-members").replaceChildren();
  document.querySelector("#team-invitations").replaceChildren();
  showMessage(memberStatus, "");
  dashboard.hidden = true;
  entry.hidden = false;
  addPerson.reset();
  accountForm.reset();
  accountSubmit.disabled = false;
  setMode(next);
  showMessage(pageStatus, message);
  document.querySelector("#access-title").focus();
}

deleteTeam.addEventListener("click", () => {
  deleteForm.reset();
  deleteName.textContent = teamName.textContent;
  deleteSubmit.disabled = true;
  showMessage(deleteError, "");
  deleteDialog.showModal();
});

deleteConfirmation.addEventListener("input", () => {
  deleteSubmit.disabled = deleteConfirmation.value.trim() !== deleteName.textContent;
  showMessage(deleteError, "");
});

deleteCancel.addEventListener("click", () => deleteDialog.close());
deleteDialog.addEventListener("cancel", event => {
  if (deleteCancel.disabled) event.preventDefault();
});

deleteForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (deleteSubmit.disabled) return;
  deleteSubmit.disabled = deleteCancel.disabled = deleteConfirmation.disabled = true;
  showMessage(deleteError, "");
  try {
    await request("team/delete", { accountId, confirmation: deleteConfirmation.value });
    deleteDialog.close();
    authEvents?.postMessage("session-changed");
    if (inviteId) {
      location.replace(location.pathname);
      return;
    }
    leaveDashboard("setup", "Team deleted.");
  } catch (error) {
    showMessage(deleteError, failureMessage(error));
  } finally {
    deleteSubmit.disabled = deleteCancel.disabled = deleteConfirmation.disabled = false;
  }
});

async function signOutOfTeam(next) {
  teamSignOut.disabled = teamSwitchAccount.disabled = true;
  try {
    await request("sign-out", {});
    authEvents?.postMessage("session-changed");
    leaveDashboard(next);
  } catch {
    showMessage(pageStatus, "Couldn’t sign out. Check your connection and try again.");
  } finally {
    teamSignOut.disabled = teamSwitchAccount.disabled = false;
  }
}

teamSignOut.addEventListener("click", () => signOutOfTeam(inviteId ? "join" : "sign-in"));
teamSwitchAccount.addEventListener("click", () => signOutOfTeam("sign-in"));

async function initTeamPage() {
  if (config?.backend !== "sqlite") {
    showMessage(pageStatus, "Manage Teams uses the Team Connect SQLite server.");
    return;
  }
  if (config.invitationAuth) {
    document.querySelector("#team-add-note").textContent = "Your teammate will choose their password when they open the invitation.";
    document.querySelector('label[for="member-password"]').hidden = true;
    memberPassword.closest(".team-password-field").hidden = true;
    document.querySelector("#member-password-hint").hidden = true;
    memberPassword.disabled = true;
  }
  if (confirmingInvite) {
    await finishEmailConfirmation();
    return;
  }
  if (config.invitationAuth && inviteId) {
    setMode("join");
    entry.hidden = false;
    accountSubmit.disabled = false;
    showMessage(pageStatus, "");
    return;
  }
  try {
    await loadDashboard();
    showMessage(pageStatus, inviteId ? "Sign out to continue with this invitation, or open it in a private browser window." : "");
    return;
  } catch (error) {
    if (error.status !== 401) {
      showMessage(pageStatus, "Couldn’t connect to Team Connect. Reload this page to try again.");
      return;
    }
    setMode(inviteId ? "join" : "setup");
    entry.hidden = false;
    accountSubmit.disabled = false;
  }
  showMessage(pageStatus, "");
}

authEvents?.addEventListener("message", () => location.reload());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !dashboard.hidden) {
    void loadDashboard().catch(() => { /* A later refresh can update the member list. */ });
  }
});
void initTeamPage();
