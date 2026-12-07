# Team Connect

Team Connect uses SQLite for accounts, company workspaces, and live chat by default. Use Node.js 24 or newer. Existing Supabase chat deployments can still opt in to their backend explicitly.

## Run the landing page

Run `npm ci` and `npm start`, then open [Team Connect](http://127.0.0.1:8000/). The landing page opens first. Select **Login** at the top right to open the [workspace login](http://127.0.0.1:8000/sign-in/).

**Manage Teams** lets an owner enter a company name, email and password. Team Connect creates the owner account and its workspace in SQLite, then opens the team dashboard. Returning users with an active session go straight to that dashboard. Owners and admins can create a seven-day invitation and share its link themselves. Invitees enter the invited email and choose their own password. Signup uses salted password hashes and a same-origin session cookie. SQLite signup sends no confirmation email.

### Share invitation links

With `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` configured, invitees set their password through Supabase Auth and go straight to the main **Workspace sign in** page. With email confirmation enabled, they first open the link in their inbox. Team Connect verifies their identity, adds them to the invited company in SQLite and sends them back to **Workspace sign in** to enter their credentials. The company, roles, invitations, and chats stay in SQLite. Pure SQLite installations can still copy and accept links with local authentication.

- Enable email/password signup and **Confirm email** in Supabase Auth. Add your exact `/request-access/` URL under **Authentication → URL Configuration → Redirect URLs**. Configure custom SMTP in Supabase for confirmation emails to public recipients.
- Set `TEAM_CONNECT_LANDING_URL` to the public HTTPS home page with a trailing slash to generate links recipients can open from other devices.
- Restart the Node server. Create an invitation in **Manage Teams**, then choose **Copy link** and share it with the intended recipient. The invited person sets their password on that page and confirms their email to finish joining.

With Supabase Auth configured, the recipient appears in **Authentication → Users** after submitting signup on the invitation page. Recipients who already have a Supabase account for the invited email can use their existing password on the main sign-in page. Links copied from localhost only work on the machine running Team Connect.

**Remove member** permanently deletes a linked Supabase Auth user and revokes their Team Connect sessions. To enable it for Supabase-linked members, set `SUPABASE_SECRET_KEY` in the Node server’s private `.env` to an `sb_secret_…` key from the same project’s **Settings → API Keys**, then restart the server. If Supabase deletion fails, the member stays on the team so you can retry. **Revoke link** cancels a pending invitation.

On SQLite-only installations, fill in **Set password** when adding a person to create their account immediately. Team Connect stores a salted password hash and returns a direct sign-in link. Give the teammate their email address and password separately. They can change the password in **Data & Privacy** after signing in.

The invitation mail API can be configured separately with `RESEND_API_KEY` and `TEAM_CONNECT_INVITE_FROM` using a sender on a verified Resend domain.

Earlier manual setup requests are still in the private SQLite database.

```sh
sqlite3 -header -csv .data/access-requests.sqlite \
  'SELECT team_name AS company_name, admin_email AS owner_email, requested_at FROM team_setup_requests ORDER BY requested_at DESC;'
```

Before sharing the page publicly, set these values in `.env` and restart the server.

| Setting | Value |
| --- | --- |
| `TEAM_CONNECT_CONTACT_EMAIL` | Monitored inbox displayed in the footer |
| `TEAM_CONNECT_LANDING_URL` | Public HTTPS home page URL, such as `https://example.com/`, for canonical and social metadata |
| `TEAM_CONNECT_TERMS_URL` and `TEAM_CONNECT_PRIVACY_URL` | Published HTTPS legal documents |
| `TEAM_CONNECT_ORIGIN` | Public HTTPS origin when serving behind a reverse proxy |

The workspace mockup, fictional names and quotes, and social links are in `landing/index.html`. The blank **Workspace Preview** page is at `/workspace-preview/`. Update the share targets in `landing/landing.js` if you switch the footer from sharing to company profiles.

`landing/landing.js` queues `access_cta_clicked` and `landing/access.js` queues `access_request_submitted` in `window.dataLayer` without email addresses. Connect your analytics provider on both pages to receive these events.

**Feedbacks** shows the five newest submissions below the FAQ. Visitors can select **Add Feedback** from the navbar dropdown to post a 1–5 star rating, a comment, and an optional display name. The Node server saves posts to `.data/feedback.sqlite`. Set `TEAM_CONNECT_FEEDBACK_DB` to a private, persistent path if deploying on a different host. Use `npm start` to post and view saved feedback.

## Deploy to Vercel with Supabase

Use the repository root (`.`), the **Express** framework preset, and Node.js 24 on Vercel. Keep the default build and output settings so Vercel uses `server.js` as the entry point. Connect the Supabase integration and check that `POSTGRES_URL`, `SUPABASE_URL`, and `SUPABASE_PUBLISHABLE_KEY` are available to the deployment. Keep the database URL and Supabase secret in server-side environment variables.

In the connected Supabase project's SQL Editor, run [the Vercel storage schema](deploy/supabase/vercel-storage.sql). It creates a private storage table without browser API access. Vercel runs the existing API against temporary SQLite files and saves committed changes in that table before replying. It serializes writes, so this setup is intended for a small workspace. Browsers check for updates through the existing revision API while the workspace is visible.

To bring over existing data, stop local writes, put the same project's direct or session-pooler URI in your local `.env` as `TEAM_CONNECT_MIGRATION_DATABASE_URL`, and run `npm run import:vercel` **before** writing data on the hosted app. It copies consistent snapshots of the workspace, access requests, and feedback. It refuses to overwrite hosted data. Leave this variable out of Git. For a fresh deployment, skip this import. The relational SQLite export script is a separate migration tool and isn't used by the Vercel runtime.

Deploy a preview and check the homepage, `/sign-in/`, and `/api/session`. Then create a workspace, accept an invitation, exchange a message from two sessions, and post feedback. If Supabase Auth is enabled for invitations, include the app's HTTPS `/request-access/` URL in Supabase Auth's redirect allowlist. For copy links to use a specific production domain, set `TEAM_CONNECT_LANDING_URL` to its full HTTPS URL with a trailing slash.

## Optional legacy Supabase chat

When Supabase Auth is configured for invitations, the main **Workspace sign in** page also supports accounts already linked to the original Supabase workspace. Existing Supabase users open their original workspace and history with their Supabase credentials. If you run a Supabase-only installation, use the following setup.

1. Set `TEAM_CONNECT_BACKEND=supabase`, `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` in `.env`. This mode is for existing chat deployments. Manage Teams signup and invitations use the default SQLite backend.
2. In your Supabase project's **SQL Editor**, run each unapplied file in `supabase/migrations` in filename order. The migrations set up the workspace, enable Member Access, let admins delete activity logs for deleted servers, and add live direct messaging.
3. In **Authentication → Users**, create and confirm the three email/password users. Use individual passwords. Copy `supabase/link-accounts.sql` into the SQL Editor and replace the example addresses there before running it. The script reports the status of each account and can be run again as users are confirmed.

| Account | Example sign-in email |
| --- | --- |
| Admin | admin@example.test |
| Arnav Shaw | employee-one@example.test |
| Parth Singhal | employee-two@example.test |

From the Team Connect folder, run:

```sh
npm ci
npm start
```

If Team Connect was already running, restart it so it reads `.env`. Open http://127.0.0.1:8000 using two different browsers or browser profiles and select **Sign in**. Sign in as Admin in one, create a server and channel, and add an employee. Sign in as that employee in the other browser. Send and edit messages in both browsers, then refresh and verify that the history remains.

To serve the app to other devices, deploy the Node frontend behind HTTPS with the same two Supabase environment variables. The browsers connect to the shared Supabase project for chat and sign-in.

Set `TEAM_CONNECT_TERMS_URL` and `TEAM_CONNECT_PRIVACY_URL` in `.env` to link your published HTTPS documents from **Data & Privacy**. Restart the Node server or regenerate the Live Server frontend after changing these links.

## Open with VS Code Live Server

Run `npm ci` once and `npm run prepare:live-server` after changing `.env` or the frontend files. The workspace setting points Live Server at `.data/live-server`, which contains only browser assets.

If Live Server is already open, stop it and start it again using **Go Live**. Open the address Live Server displays, usually http://127.0.0.1:5500/. In SQLite mode, the navigation links for workspace setup and login open the Node server, which you start with `npm start`.

## Import existing chat history

Export old browser data before clearing site data. In DevTools at the original Team Connect URL and browser profile, run the contents of `scripts/export-browser-history.js`. Repeat for any other profiles with history you want to preserve.

After linking the three accounts, generate a SQL import. With no export argument, the tool reads the previous SQLite database. Set `TEAM_CONNECT_DB` if that database uses a different path.

```sh
node scripts/prepare-history-import.cjs --supabase > /tmp/team-connect-import.sql
node scripts/prepare-history-import.cjs --supabase ~/Downloads/team-connect-history.json > /tmp/team-connect-browser-import.sql
```

Pass multiple browser exports as additional arguments if needed. The tool stops when copies contain conflicting versions of the same record. Check intentional deletions before combining divergent exports. Run the generated SQL in Supabase's SQL Editor. It runs in one transaction and stops on conflicts with existing records. The export and generated SQL contain private chat data and exclude passwords. Keep them outside the repository.

## Set passwords on the original SQLite workspace

```sh
npm run account -- user-arnav
npm run account -- employee-arnav
npm run account -- employee-parth
npm start
```

The account commands prompt for a password without displaying it. An optional email argument replaces the default sign-in address while preserving the account's history. SQLite uses `.data/team-connect.sqlite` by default. Use the same `TEAM_CONNECT_DB` path for the account commands, history import and server if you change it.

## Tests

Run `npm test` to check workspace behavior, server configuration, local live updates, and history import.
