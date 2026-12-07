const { isIP } = require("node:net");
const { backendConfig, createTeamConnectHandler } = require("./index.cjs");
const { landingConfig } = require("./landing.cjs");
const { createPostgresPool, withDatabaseFiles } = require("./vercel-storage.cjs");

function bufferedResponse() {
  return {
    headers: {},
    headersSent: false,
    setHeader(key, value) { this.headers[key] = value; },
    writeHead(status, headers) {
      this.status = status;
      this.headersSent = true;
      Object.assign(this.headers, headers);
    },
    end(body) { this.body = body; }
  };
}

function createVercelApp(app, env = process.env, connect = createPostgresPool) {
  app.disable("x-powered-by");
  const config = backendConfig({ ...env, TEAM_CONNECT_BACKEND: "sqlite" });
  const landing = landingConfig(env);
  const canonicalHost = env.VERCEL_PROJECT_PRODUCTION_URL;
  const landingUrl = landing.url ?? (canonicalHost && `https://${canonicalHost}/`);
  let pool;

  app.use(async (request, response) => {
    try {
      const path = request.path;
      const writable = request.method === "POST" && path.startsWith("/api/");
      const needsStorage = writable || path.startsWith("/api/") ||
        (path === "/" && request.method === "GET") ||
        (["/request-access/", "/request-access/index.html"].includes(path) && request.query.join !== undefined);
      const origin = `https://${request.headers.host}`;
      const options = {
        origin, config, serverless: true,
        landing: { ...landing, url: landingUrl ?? origin + "/" },
        supabaseSecretKey: env.SUPABASE_SECRET_KEY,
        invitationMail: { key: env.RESEND_API_KEY, from: env.TEAM_CONNECT_INVITE_FROM },
        clientAddress(request) {
          const ip = request.headers["x-vercel-forwarded-for"];
          return typeof ip === "string" && isIP(ip) ? ip : request.socket.remoteAddress;
        }
      };

      if (!needsStorage) {
        const handler = createTeamConnectHandler({ ...options, storage: { workspace: null } });
        return await handler.handle(request, response);
      }
      if (path === "/api/live") return response.status(404).json({ message: "Use /api/revision for live updates." });

      pool ??= connect(env.POSTGRES_URL || env.TEAM_CONNECT_MIGRATION_DATABASE_URL);
      const reply = await withDatabaseFiles(pool, writable, async (paths, rateLimits) => {
        const handler = createTeamConnectHandler({
          ...options, rateLimits, filename: paths.workspace,
          accessFilename: paths.access_requests, feedbackFilename: paths.feedback
        });
        const reply = bufferedResponse();
        try {
          await handler.handle(request, reply);
          return reply;
        } finally {
          await handler.close();
        }
      });
      response.writeHead(reply.status, reply.headers);
      response.end(reply.body);
    } catch (error) {
      console.error("Team Connect could not complete the Vercel request:", error.code ?? error.name);
      if (response.headersSent) return response.end();
      response.set("Cache-Control", "no-store");
      return response.status(503).json({ message: "Team Connect storage is temporarily unavailable." });
    }
  });
  return app;
}

module.exports = { createVercelApp };
