# apps/backup-monitor

A Cloudflare Worker (`classmoji-backup-monitor`) that checks once a day that
the production database backup reached R2, and emails an alert when it did
not. It runs on Cloudflare rather than Trigger.dev so that it still alerts when
Trigger.dev itself stops running the backup.

The backup, restore and setup runbook is
[docs/db-backups.md](../../docs/db-backups.md); this file covers only the
monitor.

## What it does

- Schedule: `17 16 * * *` (16:17 UTC), six hours after the `db-backup` task's
  10:17 UTC run (`wrangler.jsonc`). It has no HTTP surface.
- `src/index.js` lists the `BACKUPS` bucket (`classmoji-db-backups-prod`, read
  only) and passes the newest backup to `src/check.js`.
- `src/check.js` (pure) decides: a backup is an object at the bucket root named
  for the UTC second its dump started (`2026-11-09T101703Z.dump`,
  `BACKUP_KEY_PATTERN`, the same pattern as
  `packages/tasks/src/helpers/dbBackup.ts`). It is a problem when there is
  none, when the newest started more than `MAX_AGE_HOURS` (26) ago, or when it
  is smaller than `MIN_BYTES` (10 MB).
- On a problem it sends one email through Resend. With `RESEND_API_KEY` or
  `ALERT_EMAIL` unset it throws, so the failure shows in the Worker's logs.

## Configuration

| Name | Kind | Value |
|---|---|---|
| `BACKUPS` | R2 binding | `classmoji-db-backups-prod` |
| `ALERT_FROM` | var | sender address (`wrangler.jsonc`) |
| `RESEND_API_KEY` | secret | Resend key |
| `ALERT_EMAIL` | secret | recipients, comma-separated |

Set a secret with
`npx wrangler secret put ALERT_EMAIL --config apps/backup-monitor/wrangler.jsonc`.

## Test and deploy

There is no `package.json`: it is plain JavaScript with no dependencies and is
not an npm workspace.

- Test: `node --test apps/backup-monitor/test/*.test.js`
- Deploy (by hand; no workflow deploys it):
  `npx wrangler@4 deploy --config apps/backup-monitor/wrangler.jsonc`

## Constraints

- If the backup's schedule changes, change this Worker's cron with it.
- No Sentry; its only output is the email and the Worker's logs.
