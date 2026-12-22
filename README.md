# Madds backend

One Node 24 package with two independently started HTTP APIs. Keep madds-backend, madds-pr and madds-client as siblings. Install dependencies once in this folder with npm ci on a fresh checkout.

| Portal | Local website | API process | Start both from the indicated frontend folder |
|---|---|---|---|
| Socials | http://127.0.0.1:5190 | src/pr/server.mjs on 5200 | madds-pr/Start-PR-Desk.cmd |
| Client | http://127.0.0.1:5191 | src/client/server.mjs on 5201 | madds-client/Start-Madds-Client.cmd |

Run npm run start:pr or npm run start:client here for just one API. Run npm start separately in the corresponding frontend folder. Each frontend serves public files and proxies requests to its own BACKEND_URL. PR forwards cookies, origin, portal and activity headers. Client forwards only report and management requests plus public Firebase config.

The local launcher reads only Firebase settings and admin lists from the ignored .env here. It forces loopback, uses data/local/desk.sqlite and excludes external write credentials, database URLs and scheduled jobs. Both APIs share that local database. The old madds-pr/data folder remains untouched. Local users and assignments are independent of production. Google sign-in still uses the configured Firebase project. Keep .env private.

## Tests

Run npm test here and in each frontend directory. Run npm run test:isolation here with all three folders present. This uses temporary SQLite, mock Firebase and ephemeral ports. It checks PR sessions and Client management across API outages and a PR restart.

## Before hosting

The existing frontend render.yaml files describe the old deployment. Do not deploy this local split using those settings. Plan separate services and service-specific releases for each API. Configure explicit PR_ORIGIN, each frontend BACKEND_URL, Firebase settings and admin allowlists. Preserve the frontend URLs and point the APIs at a staging database first. Direct src entry points can access real services via environment variables. Review existing startup schema changes and migrate once under controlled conditions. Use a single owner for RUN_INSTAGRAM_SYNC and RUN_PROOF_JOBS before enabling scheduled tasks. Test backups, database failover, health checks and rollback before a production cutover.

Check /health on each API and run a separate login check through each portal. A healthy database does not prove the browser origin is accepted. Independent processes isolate crashes, but shared database, identity service, host failures and simultaneous releases can still affect both.

## Hosted verification mode

On Render the default READ_ONLY_MODE=true allows only GET /health and GET /api/firebase-config. A startup probe checks required tables and columns. PostgreSQL queries run in read-only transactions. User traffic, migrations and jobs are blocked. Configure DATABASE_URL and Firebase for both, and PR_ADMIN_EMAILS and PR_ORIGIN for PR. Use node src/pr/server.mjs and node src/client/server.mjs directly.

READ_ONLY_MODE=false is a deliberate activation step after verification. RUN_MIGRATIONS defaults to false on Render even after activation. Only enable migrations during a planned migration. Keep RUN_INSTAGRAM_SYNC and RUN_PROOF_JOBS disabled while legacy instances own those jobs.

## Socials correction deadlines

The PR API requires the `correction_until` columns on both submission tables. Before releasing this version, back up the database and run the existing migration with `READ_ONLY_MODE=false` and `RUN_MIGRATIONS=true` on one controlled instance. Return `RUN_MIGRATIONS` to false after it succeeds. The startup check requires these columns.

A change request grants at least 12 hours from review. Normal task access continues if the original window ends later. The PR API checks deadlines every minute and rejects outstanding requests once both the task window and the correction period have ended. Existing requests without a recorded review time receive 12 hours from the first check after upgrade. Stopped projects and paused tasks remain closed.

Home counts are per member and cover required submissions across assigned projects. Completed submissions are those submitted for review or approved. The completion rate divides completed submissions by required submissions. Approved, rejected and outstanding corrections are reported separately.

The archived-member release adds a nullable `users.archived_at` column. Use the same controlled PR migration process when deploying it. Archival disables member access and retains assignments, submitted proofs, salary history and financial records.

Admins can restore an archived member from Team. This reactivates existing memberships with the same member ID and linked email. Unlinked profiles remain revoked until linked and explicitly enabled. Prior sessions and push subscriptions stay invalid.

Socials accepts multipart screenshots up to 15 MiB and 16 megapixels. The legacy JSON body limit is unchanged. Supported browsers convert HEIC to PNG before upload. Instagram scans use lossless WebP up to 3200 px on the longest edge. On a miss the scanner retries with enhanced contrast, then uses OPENROUTER_FALLBACK_MODEL (default google/gemini-3-flash-preview). A single upload can incur up to three model calls. Instagram screenshot submissions require one clear matching author and a readable comment. Primary errors skip directly to fallback. Unverified uploads are blocked before storage. Filter logs by [proof-scan] and group by scanId. A fallback request indicates an attempt, while http 200 and a matched result indicate successful verification. New proof storage uses a separate WebP encode at quality 92, retrying at 86 above 500 KiB. Existing stored assets are unchanged.

## Monthly payroll
Run the controlled PR migration once before serving the updated API. It adds salary_payments to record confirmed transfers. Keep a database backup and reconcile salary_months and salary_claim_months counts and paise before and after migration. Existing claims retain their snapshots and status. Historical paid claims without a payment record have no invented reference.

New approvals use the original submission date in IST through the 3rd of the following month. Later credits and already claimed periods roll into the current payroll month. Historical credits stay in their original period. New claims open on the 4th. The notification job checks on startup and while the API runs. It sends one opening notice and one reminder from the 6th for the previous month. No bank transfer is initiated. Record only successful payments with distinct references, grouped by payment date and method. Multi-month claims are settled in full. Pending spreadsheets contain bank details and should be shared only with authorized payment operators.
