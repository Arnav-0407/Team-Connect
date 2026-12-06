const { AppError } = require("./database.cjs");

function createInvitationAuth(config, send = fetch, secretKey) {
  if (!config) return null;

  async function request(path, { method = "GET", token, body } = {}) {
    let response;
    try {
      response = await send(new URL("/auth/v1/" + path, config.url), {
        method,
        headers: {
          apikey: config.publishableKey,
          ...(token && { Authorization: "Bearer " + token }),
          ...(body && { "Content-Type": "application/json" })
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(10000)
      });
    } catch {
      throw new AppError(503, "Couldn’t reach Supabase Auth. Try again in a moment.");
    }
    if (response.status === 429) throw new AppError(429, "Too many authentication attempts. Try again later.");
    if (response.status >= 500) throw new AppError(503, "Supabase Auth is temporarily unavailable.");
    const data = await response.json();
    if (data.code === "email_not_confirmed") {
      throw new AppError(403, "Confirm your email to finish joining the team.", "email_not_confirmed");
    }
    return response.ok ? data : null;
  }

  return {
    signIn: (email, password) => request("token?grant_type=password", { method: "POST", body: { email, password } }),
    user: token => request("user", { token }),
    changePassword: (token, password) => request("user", { method: "PUT", token, body: { password } }),
    async deleteUser(id) {
      const failure = (status, message) => new AppError(status, message, "auth_member_delete_failed");
      if (!secretKey?.startsWith("sb_secret_")) {
        throw failure(503, "Set SUPABASE_SECRET_KEY on the Team Connect server before removing a Supabase member.");
      }
      let response;
      try {
        response = await send(new URL("/auth/v1/admin/users/" + encodeURIComponent(id), config.url), {
          method: "DELETE",
          headers: {
            apikey: secretKey,
            Authorization: "Bearer " + secretKey,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ should_soft_delete: false }),
          redirect: "error",
          signal: AbortSignal.timeout(10000)
        });
      } catch {
        throw failure(503, "Couldn’t reach Supabase Auth to remove this member. Try again.");
      }
      if (response.ok) return;
      const data = await response.json().catch(() => null);
      if (response.status === 404 && data?.code === "user_not_found") return;
      if (response.status === 401 || response.status === 403) {
        throw failure(502, "Supabase rejected the server key. Check SUPABASE_SECRET_KEY and try again.");
      }
      throw failure(502, "Supabase Auth couldn’t delete this user. Check the Auth logs before retrying.");
    }
  };
}

function createInvitationMailer({ key, from, siteUrl }, send = fetch) {
  if (!key || !from || !siteUrl?.startsWith("https://")) return null;
  return async invitation => {
    const link = new URL("/request-access/", siteUrl);
    link.searchParams.set("join", invitation.id);
    const company = invitation.companyName.replace(/[\r\n]+/g, " ");
    const message = {
      from,
      to: [invitation.email],
      subject: `You’re invited to join ${company} on Team Connect`,
      text: [
        `${invitation.inviterName} invited you to join ${company} on Team Connect as ${invitation.role}.`,
        `Open the invitation to set your password and join your team:\n${link.href}`,
        `Use the email address that received this invitation: ${invitation.email}.`
      ].join("\n\n")
    };
    try {
      const response = await send("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: "Bearer " + key, "Content-Type": "application/json", "Idempotency-Key": "team-connect-invite/" + invitation.id },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(10000)
      });
      if (response.ok) return;
    } catch { /* A retry uses the same provider idempotency key. */ }
    throw new AppError(502, "The delivery service couldn’t send this invitation. Try again or copy the link.");
  };
}

module.exports = { createInvitationAuth, createInvitationMailer };
