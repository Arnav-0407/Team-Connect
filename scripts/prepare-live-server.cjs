const { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { backendConfig, browserConfigSource, supabaseSdkFile } = require("../server/index.cjs");
const { landingConfig, renderLanding } = require("../server/landing.cjs");

const project = resolve(__dirname, "..");
const output = join(project, ".data", "live-server");

try {
  try { process.loadEnvFile(join(project, ".env")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const config = backendConfig(process.env);
  const landing = landingConfig(process.env);
  const host = "http://127.0.0.1:" + (Number(process.env.PORT) || 8000);

  const signIn = join(output, "sign-in");
  mkdirSync(signIn, { recursive: true, mode: 0o700 });
  copyFileSync(join(project, "index.html"), join(signIn, "index.html"));
  const template = readFileSync(join(project, "landing", "index.html"), "utf8");
  let staticLanding = template
    .replace("No feedback yet. Be the first to share yours.", "Open Team Connect through its Node server to post and view feedback.")
    .replace('<button class="button primary" type="submit">Post feedback</button>', '<button class="button primary" type="submit" disabled>Post feedback</button>');
  if (config.backend === "sqlite") {
    staticLanding = staticLanding.replaceAll('href="/sign-in/"', `href="${host}/sign-in/"`);
  }
  staticLanding = staticLanding.replace('href="/request-access/"', `href="${host}/request-access/"`);
  writeFileSync(join(output, "index.html"), renderLanding(staticLanding, { ...landing, privacyDocuments: config.privacyDocuments }));
  const access = join(output, "request-access");
  mkdirSync(access, { recursive: true });
  const accessTemplate = readFileSync(join(project, "landing", "request-access", "landing.html"), "utf8");
  const previewAccess = accessTemplate
    .replace(/  <script src="\/(?:js\/backendConfig|landing\/access)\.js" defer><\/script>\n/g, "")
    .replace(/<main\b[\s\S]*?<\/main>/, `<main class="section wrap">
      <h1>Manage Teams</h1>
      <p>Open Team Connect through its Node server to create or manage a workspace.</p>
      <a class="text-link" href="${host}/request-access/">Open Manage Teams</a>
    </main>`);
  writeFileSync(join(access, "index.html"), previewAccess);
  const preview = join(output, "workspace-preview");
  mkdirSync(preview, { recursive: true });
  copyFileSync(join(project, "landing", "workspace-preview", "workspace.html"), join(preview, "index.html"));
  for (const page of ["privacy", "terms"]) {
    const directory = join(output, page);
    mkdirSync(directory, { recursive: true });
    const template = readFileSync(join(project, "landing", page, "index.html"), "utf8");
    writeFileSync(join(directory, "index.html"), renderLanding(template, { contact: landing.contact }));
  }
  for (const directory of ["css", "js"]) {
    cpSync(join(project, directory), join(output, directory), { recursive: true });
  }
  const landingAssets = join(output, "landing");
  mkdirSync(landingAssets, { recursive: true });
  for (const file of ["styles.css", "landing.js", "access.js", "theme.js"]) {
    copyFileSync(join(project, "landing", file), join(landingAssets, file));
  }
  const brandAssets = join(landingAssets, "assets");
  mkdirSync(brandAssets, { recursive: true });
  copyFileSync(join(project, "landing", "assets", "workspace-brand.svg"), join(brandAssets, "workspace-brand.svg"));
  if (config.backend === "supabase") copyFileSync(supabaseSdkFile(), join(output, "js", "supabase-sdk.js"));
  writeFileSync(join(output, "js", "backendConfig.js"), browserConfigSource(config));
  console.log("Prepared the frontend preview in .data/live-server.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
