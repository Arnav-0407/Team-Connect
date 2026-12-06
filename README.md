# Team Connect

Team Connect uses Supabase for sign-in, shared history, and live chat when `.env` contains a project URL and publishable key. The previous SQLite server remains available for importing old history or running locally. Use Node.js 24 or newer.

## Run the landing page

Run `npm ci` and `npm start`, then open [Team Connect](http://127.0.0.1:8000/). The landing page opens first. Select **Sign in** at the top right to open the [workspace login](http://127.0.0.1:8000/sign-in/). The landing page uses plain HTML, CSS, and JavaScript. Run it through the Node server for the access form.

The navbar’s **Request access** link opens a separate form that saves the email address, CTA source, and timestamp to `.data/access-requests.sqlite`. Set `TEAM_CONNECT_ACCESS_DB` to a different private, persistent path if needed. The form works with either workspace backend. Requests are deduplicated by email. Review the queue on the server and follow up from your support inbox. The form confirms receipt on the page and sends no automatic email.

```sh
sqlite3 -header -csv .data/access-requests.sqlite \
  'SELECT email, source, requested_at FROM access_requests ORDER BY requested_at DESC;'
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

## Connect the Supabase project

1. Set `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` in `.env`. The app uses the publishable key. Keep the database password and secret keys in Supabase.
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

Run `npm ci` once and `npm run prepare:live-server` after changing `.env` or the frontend files. This prepares the HTML, JavaScript, CSS, Supabase SDK, and publishable connection settings. The workspace setting points Live Server at `.data/live-server`, which contains only browser assets.

If Live Server is already open, stop it and start it again using **Go Live**. Open the address Live Server displays, usually http://127.0.0.1:5500/. Select **Sign in** and use the email and password for one of the linked Supabase accounts. Use `npm start` to test access form submissions.

## Import existing chat history

Export old browser data before clearing site data. In DevTools at the original Team Connect URL and browser profile, run the contents of `scripts/export-browser-history.js`. Repeat for any other profiles with history you want to preserve.

After linking the three accounts, generate a SQL import. With no export argument, the tool reads the previous SQLite database. Set `TEAM_CONNECT_DB` if that database uses a different path.

```sh
node scripts/prepare-history-import.cjs --supabase > /tmp/team-connect-import.sql
node scripts/prepare-history-import.cjs --supabase ~/Downloads/team-connect-history.json > /tmp/team-connect-browser-import.sql
```

Pass multiple browser exports as additional arguments if needed. The tool stops when copies contain conflicting versions of the same record. Check intentional deletions before combining divergent exports. Run the generated SQL in Supabase's SQL Editor. It runs in one transaction and stops on conflicts with existing records. The export and generated SQL contain private chat data and exclude passwords. Keep them outside the repository.

## Run in SQLite mode

```sh
npm run account -- user-arnav
npm run account -- employee-arnav
npm run account -- employee-parth
TEAM_CONNECT_BACKEND=sqlite npm start
```

The account commands prompt for a password without displaying it. An optional email argument replaces the default sign-in address while preserving the account's history. SQLite uses `.data/team-connect.sqlite` by default. Use the same `TEAM_CONNECT_DB` path for the account commands, history import and server if you change it.

## Tests

Run `npm test` to check workspace behavior, server configuration, local live updates, and history import.
