const { createServer } = require("node:http");
const { readFile } = require("node:fs/promises");
const { resolve } = require("node:path");
const { openDatabase, AppError } = require("./database.cjs");
const { createAccessRequests, landingConfig, renderLanding, messages: accessMessages } = require("./landing.cjs");
const { createFeedback, renderFeedback, feedbackMessages } = require("./feedback.cjs");
const { createInvitationAuth, createInvitationMailer } = require("./invitation-services.cjs");

const root = resolve(__dirname, "..");
// Use a new name so browsers cannot resume cookies issued with a persistent lifetime.
const cookieName = "team_connect_browser_session";
const types = { html: "text/html", js: "text/javascript", css: "text/css", svg: "image/svg+xml" };

function sendJson(response, status, data, headers = {}) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  response.end(JSON.stringify(data));
}

async function jsonBody(request) {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json") {
    throw new AppError(415, "Send JSON for this request.");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1_000_000) throw new AppError(413, "This request is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks));
  } catch {
    throw new AppError(400, "Invalid JSON request.");
  }
}

function backendConfig(env) {
  const url = env.SUPABASE_URL;
  const publishableKey = env.SUPABASE_PUBLISHABLE_KEY;
  const mode = env.TEAM_CONNECT_BACKEND ?? "sqlite";
  const config = { backend: mode };
  for (const [key, variable] of [["terms", "TEAM_CONNECT_TERMS_URL"], ["privacy", "TEAM_CONNECT_PRIVACY_URL"]]) {
    if (!env[variable]) continue;
    let link;
    try { link = new URL(env[variable]); } catch {}
    if (link?.protocol !== "https:" || link.username || link.password) throw new Error(variable + " must be an HTTPS URL.");
    (config.privacyDocuments ??= {})[key] = link.href;
  }
  if (mode !== "sqlite" && mode !== "supabase") throw new Error("TEAM_CONNECT_BACKEND must be supabase or sqlite.");
  if (mode === "sqlite" && !url && !publishableKey) return config;
  let project;
  try { project = new URL(url); } catch {}
  if (!project || project.protocol !== "https:" || !project.hostname.endsWith(".supabase.co") ||
      project.hostname === "your-project-ref.supabase.co" || project.pathname !== "/" || project.search || project.hash ||
      project.username || project.password || !/^sb_publishable_[A-Za-z0-9_-]{12,}$/.test(publishableKey ?? "") ||
      publishableKey === "sb_publishable_your_key_here") {
    throw new Error("Set the Supabase project URL and publishable key in .env.");
  }
  const auth = { url: project.origin, publishableKey };
  return mode === "sqlite" ? { ...config, invitationAuth: auth } : { ...config, ...auth };
}

const browserConfigSource = config => "globalThis.teamConnectConfig = " + JSON.stringify(config) + ";\n";
const supabaseSdkFile = () => resolve(root, "node_modules/@supabase/supabase-js/dist/umd/supabase.js");

function createTeamConnectHandler({
  filename, origin, config = { backend: "sqlite" }, landing = {},
  invitationMail = {}, supabaseSecretKey, fetchProvider = fetch,
  accessFilename = resolve(root, ".data/access-requests.sqlite"),
  feedbackFilename = resolve(root, ".data/feedback.sqlite"),
  storage, serverless = false, rateLimits, clientAddress = request => request.socket.remoteAddress
} = {}) {
  const db = config.backend === "sqlite" ? (storage ? storage.workspace : openDatabase(filename)) : null;
  const invitationAuth = createInvitationAuth(config.invitationAuth, fetchProvider, supabaseSecretKey);
  const siteUrl = landing.url || origin;
  const sendInvitationEmail = invitationAuth && createInvitationMailer({ ...invitationMail, siteUrl }, fetchProvider);
  const publicConfig = { ...config, ...(serverless && { liveUpdates: "poll" }), ...(siteUrl?.startsWith("https://") && { invitationSiteUrl: siteUrl }) };
  const accessRequests = storage?.accessRequests ?? createAccessRequests(accessFilename, rateLimits?.access, clientAddress);
  const feedback = storage?.feedback ?? createFeedback(feedbackFilename, rateLimits?.feedback, clientAddress);
  const secure = origin?.startsWith("https://");
  const streams = new Set();
  const attempts = rateLimits?.login ?? new Map();

  function sessionCookie(token) {
    return `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax${token ? "" : "; Max-Age=0"}${secure ? "; Secure" : ""}`;
  }

  async function pushUpdates(accounts) {
    for (const stream of streams) {
      const account = await db.session(stream.token);
      if (!account) stream.response.end();
      else if (accounts?.has(account.id)) stream.response.write(`data: ${account.revision}\n\n`);
    }
  }

  function throttleLogin(request, email) {
    const now = Date.now();
    for (const [key, entry] of attempts) if (entry.until <= now) attempts.delete(key);
    for (const key of ["ip:" + clientAddress(request), "email:" + email]) {
      const entry = attempts.get(key) ?? { count: 0, until: now + 60_000 };
      entry.count += 1;
      attempts.set(key, entry);
      if (entry.count > (key.startsWith("ip:") ? 30 : 12)) {
        throw new AppError(429, "Too many attempts. Wait a minute and try again.");
      }
    }
  }

  async function finishInvitation(invitationId, user) {
    if (!user?.email_confirmed_at || typeof user.id !== "string" || typeof user.email !== "string") {
      throw new AppError(403, "Confirm your email before joining the team.");
    }
    return db.signUp({ email: user.email, invitationId }, user.id);
  }

  async function api(request, response, pathname) {
    const token = request.headers.cookie?.match(new RegExp("(?:^|;\\s*)" + cookieName + "=([A-Za-z0-9_-]{43})(?:;|$)"))?.[1];
    const account = await db.session(token);
    const session = user => ({ user: { id: user.id } });
    const signIn = request.method === "POST" && pathname === "/api/sign-in";
    if (request.method === "POST") {
      const requestOrigin = request.headers.origin;
      const expectedOrigin = origin || "http://" + request.headers.host;
      if ((requestOrigin && requestOrigin !== expectedOrigin) || request.headers["sec-fetch-site"] === "cross-site") {
        throw new AppError(403, "This request must come from Team Connect.");
      }
    }

    if (request.method === "GET" && pathname === "/api/session") {
      return sendJson(response, 200, { session: account ? session(account) : null });
    }
    if (invitationAuth && request.method === "POST" && pathname === "/api/team-invitation-check") {
      const fields = await jsonBody(request);
      await db.checkInvitation(fields?.invitationId, fields?.email);
      return sendJson(response, 200, {});
    }
    if (invitationAuth && request.method === "POST" && pathname === "/api/team-invitation-accept") {
      const fields = await jsonBody(request);
      if (typeof fields?.accessToken !== "string" || fields.accessToken.length > 8192) {
        throw new AppError(400, "Sign in to accept this invitation.");
      }
      const identity = await invitationAuth.user(fields.accessToken);
      const { id, affected } = await finishInvitation(fields.invitationId, identity);
      await pushUpdates(affected);
      return sendJson(response, 200, await db.invitationConfirmation(id));
    }
    if (request.method === "POST" && pathname === "/api/team-sign-up") {
      if (account) throw new AppError(409, "Sign out before creating another account.");
      const fields = await jsonBody(request);
      if (invitationAuth && fields?.invitationId != null) throw new AppError(409, "Open your invitation to set your password through Supabase Auth.");
      const email = typeof fields?.email === "string" ? fields.email.trim().toLowerCase().slice(0, 254) : "";
      throttleLogin(request, email);
      const { id, affected } = await db.signUp(fields);
      const newToken = await db.issueSession(id);
      await pushUpdates(affected);
      return sendJson(response, 201, { session: session({ id }) }, { "Set-Cookie": sessionCookie(newToken) });
    }
    if (signIn) {
      const fields = await jsonBody(request);
      if (!fields || typeof fields.email !== "string" || fields.email.length > 254 ||
          typeof fields.password !== "string" || fields.password.length > 1024) {
        throw new AppError(400, "Enter your email and password.");
      }
      const email = fields.email.trim().toLowerCase();
      throttleLogin(request, email);
      const authUserId = await db.authUserForEmail(email);
      const canJoin = invitationAuth && authUserId === undefined &&
        (fields.invitationId != null || (!account && await db.hasPendingInvitationForEmail(email)));
      let match;
      if (invitationAuth && (authUserId || canJoin)) {
        const authentication = await invitationAuth.signIn(email, fields.password);
        if (authUserId && authentication?.user?.id === authUserId) {
          match = await db.accountForAuthUser(authUserId);
        } else if (canJoin && authentication?.user) {
          const invitationId = fields.invitationId ?? authentication.user.user_metadata?.team_connect_invitation;
          if (fields.invitationId != null || await db.hasActiveInvitation(invitationId)) {
            match = await finishInvitation(invitationId, authentication.user);
            await pushUpdates(match.affected);
          }
        }
      } else {
        match = await db.verifyPassword(email, fields.password);
      }
      if (!match) {
        const useLegacyAuth = invitationAuth && fields.invitationId == null && await db.canUseLegacyAuth(email);
        throw new AppError(401, "The email or password is incorrect.", useLegacyAuth ? "legacy_credentials" : "invalid_credentials");
      }
      attempts.delete("email:" + email);
      await db.signOut(token);
      await pushUpdates();
      const newToken = await db.issueSession(match.id);
      return sendJson(response, 200, { session: session(match) }, { "Set-Cookie": sessionCookie(newToken) });
    }
    if (request.method === "POST" && pathname === "/api/sign-out") {
      await jsonBody(request);
      await db.signOut(token);
      await pushUpdates();
      return sendJson(response, 200, {}, { "Set-Cookie": sessionCookie("") });
    }
    if (!account) throw new AppError(401, "Sign in to Team Connect.");
    if (request.method === "GET" && pathname === "/api/team") {
      return sendJson(response, 200, await db.team(account));
    }
    if (request.method === "POST" && pathname === "/api/team/profile") {
      const fields = await jsonBody(request);
      const current = await db.session(token);
      if (!current || fields?.accountId !== current.id) {
        throw new AppError(409, "The signed-in account changed. Reopen Manage Teams and try again.");
      }
      await pushUpdates(await db.updateTeamProfile(current, fields));
      return sendJson(response, 200, await db.team(current));
    }
    if (request.method === "POST" && pathname === "/api/team/delete") {
      const fields = await jsonBody(request);
      const current = await db.session(token);
      if (!current || fields?.accountId !== current.id) {
        throw new AppError(409, "The signed-in account changed. Reopen Manage Teams and try again.");
      }
      await db.deleteTeam(current, fields.confirmation);
      await pushUpdates();
      return sendJson(response, 200, {}, { "Set-Cookie": sessionCookie("") });
    }
    if (request.method === "POST" && pathname === "/api/team-members/remove") {
      const fields = await jsonBody(request);
      const current = await db.session(token);
      if (!current || fields?.accountId !== current.id) {
        throw new AppError(409, "The signed-in account changed. Reopen Manage Teams and try again.");
      }
      await pushUpdates(await db.removeMember(current, fields.memberId, invitationAuth?.deleteUser));
      return sendJson(response, 200, {});
    }
    if (request.method === "POST" && pathname === "/api/team-invitations") {
      const fields = await jsonBody(request);
      const current = await db.session(token);
      if (!current || fields?.accountId !== current.id) {
        throw new AppError(409, "The signed-in account changed. Reopen Manage Teams and try again.");
      }
      if (invitationAuth && fields.password !== undefined && fields.password !== "") {
        throw new AppError(400, "Send a signup link so your teammate can choose their password through Supabase Auth.");
      }
      const { affected, ...invitation } = await db.invitePerson(current, fields, token);
      if (affected) await pushUpdates(affected);
      return sendJson(response, 201, invitation);
    }
    if (request.method === "POST" && pathname === "/api/team-invitations/revoke") {
      const fields = await jsonBody(request);
      const current = await db.session(token);
      if (!current || fields?.accountId !== current.id) {
        throw new AppError(409, "The signed-in account changed. Reopen Manage Teams and try again.");
      }
      await db.revokeInvitation(current, fields.invitationId);
      return sendJson(response, 200, {});
    }
    if (request.method === "POST" && pathname === "/api/team-invitations/send") {
      const fields = await jsonBody(request);
      const current = await db.session(token);
      if (!current || fields?.accountId !== current.id) {
        throw new AppError(409, "The signed-in account changed. Reopen Manage Teams and try again.");
      }
      const invitation = await db.invitationForEmail(current, fields.invitationId);
      if (!invitation.email_sent_at) {
        if (!sendInvitationEmail) {
          throw new AppError(409, "Direct email isn’t set up yet. Copy the link to share it.");
        }
        throttleLogin(request, "invite:" + current.id);
        await sendInvitationEmail(invitation);
        await db.markInvitationSent(invitation.id, Date.now());
      }
      return sendJson(response, 200, { message: "Invitation sent by email." });
    }
    if (request.method === "POST" && pathname === "/api/password") {
      const fields = await jsonBody(request);
      const current = await db.session(token);
      if (!current) throw new AppError(401, "Sign in to Team Connect.");
      if (fields?.email !== undefined && fields.email !== current.email) {
        throw new AppError(409, "The signed-in account changed. Sign in again.");
      }
      if (typeof fields?.oldPassword !== "string" || fields.oldPassword.length > 1024 ||
          typeof fields.newPassword !== "string" || fields.newPassword.length > 1024) {
        throw new AppError(400, "Enter your current and new passwords.");
      }
      if (fields.newPassword.length < 12) throw new AppError(400, "Use a password of at least 12 characters.");
      throttleLogin(request, current.email);
      if (current.auth_user_id) {
        const authentication = await invitationAuth?.signIn(current.email, fields.oldPassword);
        if (authentication?.user?.id !== current.auth_user_id) {
          throw new AppError(403, "The current password is incorrect.", "invalid_credentials");
        }
        if (!await invitationAuth.changePassword(authentication.access_token, fields.newPassword)) {
          throw new AppError(400, "Supabase Auth didn’t accept the new password.");
        }
        await db.revokeSessions(current.id);
      } else {
        const verified = await db.verifyPassword(current.email, fields.oldPassword);
        if (!verified) throw new AppError(403, "The current password is incorrect.", "invalid_credentials");
        await db.setPassword(current.id, fields.newPassword, null, verified.password_hash);
      }
      await pushUpdates();
      const newToken = await db.issueSession(current.id);
      return sendJson(response, 200, { session: session(current) }, { "Set-Cookie": sessionCookie(newToken) });
    }
    if (request.method === "GET" && pathname === "/api/workspace") {
      return sendJson(response, 200, await db.snapshot(account));
    }
    if (request.method === "POST" && pathname === "/api/direct-message-search") {
      const fields = await jsonBody(request);
      const current = await db.session(token);
      if (!current) throw new AppError(401, "Sign in to Team Connect.");
      return sendJson(response, 200, { people: await db.searchPeople(current, fields?.query) });
    }
    if (request.method === "POST" && pathname === "/api/direct-messages") {
      const fields = await jsonBody(request);
      const current = await db.session(token);
      if (!current) throw new AppError(401, "Sign in to Team Connect.");
      const { message, affected } = await db.sendDirectMessage(current, fields);
      if (affected.size) await pushUpdates(affected);
      return sendJson(response, 200, { message });
    }
    if (request.method === "GET" && pathname === "/api/revision") {
      return sendJson(response, 200, { account: account.id, revision: account.revision });
    }
    if (request.method === "POST" && pathname === "/api/changes") {
      const fields = await jsonBody(request);
      const current = await db.session(token);
      if (!current) throw new AppError(401, "Sign in to Team Connect.");
      const changed = await db.commit(current, fields?.changes);
      await pushUpdates(changed);
      return sendJson(response, 200, {});
    }
    if (request.method === "POST" && pathname === "/api/delete-activity-log") {
      const fields = await jsonBody(request);
      const current = await db.session(token);
      if (!current) throw new AppError(401, "Sign in to Team Connect.");
      await pushUpdates(await db.deleteActivityLog(current, fields?.serverId));
      return sendJson(response, 200, {});
    }
    if (!serverless && request.method === "GET" && pathname === "/api/live") {
      if ([...streams].filter(stream => stream.token === token).length >= 8) {
        throw new AppError(429, "Too many live connections for this session.");
      }
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no"
      });
      response.write(`retry: 1000\ndata: ${account.revision}\n\n`);
      const stream = { token, response };
      streams.add(stream);
      response.on("close", () => streams.delete(stream));
      return;
    }
    throw new AppError(404, "Unknown Team Connect endpoint.");
  }

  async function handle(request, response) {
    response.setHeader("X-Content-Type-Options", "nosniff");
    try {
      const url = new URL(request.url, "http://localhost");
      const { pathname } = url;
      if (pathname === "/api/access-requests") {
        const { nativeForm, status, state } = await accessRequests.submit(request, origin);
        if (nativeForm) {
          response.writeHead(303, { Location: `/request-access/?access=${state}#access`, "Cache-Control": "no-store" });
          return response.end();
        }
        const headers = status === 429 ? { "Retry-After": "60" } : {};
        return sendJson(response, status, { message: accessMessages[state] }, headers);
      }
      if (pathname === "/api/feedback") {
        const state = await feedback.post(request, origin);
        const redirect = `/?feedback=${state}#feedback`;
        if (request.headers.accept === "application/json") {
          const status = { posted: 201, invalid: 400, rating: 400, busy: 429, error: 503 }[state];
          const headers = state === "busy" ? { "Retry-After": "60" } : {};
          return sendJson(response, status, { message: feedbackMessages[state], redirect }, headers);
        }
        response.writeHead(303, { Location: redirect, "Cache-Control": "no-store" });
        return response.end();
      }
      if (pathname.startsWith("/api/")) {
        if (!db) throw new AppError(404, "Page not found.");
        return await api(request, response, pathname);
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        throw new AppError(405, "This page only supports GET and HEAD.");
      }
      if (pathname === "/js/backendConfig.js") {
        response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
        return response.end(request.method === "HEAD" ? undefined : browserConfigSource(publicConfig));
      }
      if (pathname === "/js/supabase-sdk.js" && (config.backend === "supabase" || invitationAuth)) {
        const body = request.method === "HEAD" ? undefined : await readFile(supabaseSdkFile());
        response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" });
        return response.end(body);
      }
      if (["/landing", "/landing/", "/landing/index.html"].includes(pathname)) {
        response.writeHead(308, { Location: "/" + url.search });
        return response.end();
      }
      if (["/request-access", "/workspace-preview", "/invitation-confirmed", "/privacy", "/terms"].includes(pathname)) {
        response.writeHead(308, { Location: pathname + "/" + url.search });
        return response.end();
      }
      const isAccessPage = ["/request-access/", "/request-access/index.html"].includes(pathname);
      if (pathname === "/invitation-confirmed/") {
        const body = request.method === "HEAD" ? undefined : await readFile(resolve(root, "landing/invitation-confirmed.html"));
        response.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer"
        });
        return response.end(body);
      }
      if (isAccessPage && url.searchParams.has("join") && !await db?.hasActiveInvitation(url.searchParams.get("join"))) {
        const body = request.method === "HEAD" ? undefined : await readFile(resolve(root, "landing/invitation-not-found.html"));
        response.writeHead(404, {
          "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer"
        });
        return response.end(body);
      }
      const legalPage = pathname.match(/^\/(privacy|terms)\/(?:index\.html)?$/)?.[1];
      if (pathname === "/" || isAccessPage || legalPage) {
        const templateFile = legalPage ? `landing/${legalPage}/index.html`
          : isAccessPage ? "landing/request-access/landing.html" : "landing/index.html";
        const template = await readFile(resolve(root, templateFile), "utf8");
        const status = legalPage ? null : url.searchParams.get(isAccessPage ? "access" : "feedback");
        let html = renderLanding(template, {
          ...(isAccessPage ? {} : legalPage ? { contact: landing.contact } : landing), privacyDocuments: config.privacyDocuments, status: isAccessPage ? status : null
        });
        if (pathname === "/" && request.method === "GET") html = renderFeedback(html, await feedback.recent(), status);
        response.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": status ? "no-store" : "no-cache"
        });
        return response.end(request.method === "HEAD" ? undefined : html);
      }
      const isLandingAsset = pathname === "/landing/assets/workspace-brand.svg"
        || /^\/landing\/(?:styles\.css|(?:landing|access|theme|invitation-confirmed)\.js)$/.test(pathname);
      const isPreview = ["/workspace-preview/", "/workspace-preview/index.html"].includes(pathname);
      const isSignIn = ["/sign-in", "/sign-in/", "/sign-in/index.html"].includes(pathname);
      const asset = isPreview ? "/landing/workspace-preview/workspace.html" : isSignIn ? "/index.html" : pathname;
      if (!isLandingAsset && !isPreview && asset !== "/index.html" && !/^\/(?:js\/(?:[\w-]+\/)*[\w-]+\.js|css\/[\w-]+\.css)$/.test(asset)) {
        throw new AppError(404, "Page not found.");
      }
      const body = await readFile(root + asset);
      response.writeHead(200, { "Content-Type": types[asset.split(".").at(-1)] + "; charset=utf-8", "Cache-Control": "no-cache" });
      response.end(request.method === "HEAD" ? undefined : body);
    } catch (error) {
      if (response.headersSent) return response.end();
      const status = error.status || (error.code === "ENOENT" ? 404 : 500);
      if (status === 500) console.error(error);
      sendJson(response, status, {
        message: status === 500 ? "Team Connect could not complete this request." : status === 404 ? "Page not found." : error.message,
        code: error instanceof AppError ? error.code : undefined
      });
    }
  }

  return {
    handle,
    async heartbeat() {
      for (const { token, response } of streams) {
        try {
          if (await db.session(token)) response.write(": keepalive\n\n");
          else response.end();
        } catch {
          response.end();
        }
      }
    },
    closeLiveStreams() {
      for (const { response } of streams) response.end();
    },
    async close() {
      await Promise.all([db?.close(), accessRequests.close(), feedback.close()]);
    }
  };
}

function createTeamConnectServer(options) {
  const app = createTeamConnectHandler(options);
  const server = createServer(app.handle);
  const heartbeat = setInterval(() => void app.heartbeat(), 15000);
  heartbeat.unref();
  server.on("close", () => {
    clearInterval(heartbeat);
    void app.close().catch(error => console.error("Could not close Team Connect storage", error));
  });
  server.closeLiveStreams = app.closeLiveStreams;
  return server;
}

if (require.main === module) {
  try { process.loadEnvFile(resolve(root, ".env")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const config = backendConfig(process.env);
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT || 8000);
  const origin = process.env.TEAM_CONNECT_ORIGIN;
  if (origin && new URL(origin).origin !== origin) throw new Error("TEAM_CONNECT_ORIGIN must be an origin without a trailing slash.");
  const server = createTeamConnectServer({
    origin, config, landing: landingConfig(process.env),
    supabaseSecretKey: process.env.SUPABASE_SECRET_KEY,
    invitationMail: { key: process.env.RESEND_API_KEY, from: process.env.TEAM_CONNECT_INVITE_FROM },
    accessFilename: process.env.TEAM_CONNECT_ACCESS_DB, feedbackFilename: process.env.TEAM_CONNECT_FEEDBACK_DB
  });
  server.listen(port, host, () => console.log("Team Connect (" + config.backend + ") listening at " + (origin || `http://${host}:${port}`)));
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => { server.closeLiveStreams(); server.close(); });
  }
}

module.exports = { backendConfig, browserConfigSource, supabaseSdkFile, createTeamConnectHandler, createTeamConnectServer };
