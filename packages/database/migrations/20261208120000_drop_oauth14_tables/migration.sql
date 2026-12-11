-- Drops the OAuth tables of better-auth 1.4's `mcp` plugin: `oauth_applications`,
-- `oauth_access_tokens` and `oauth_consents`. No application code reads or
-- writes them in the release before this one, so the build still serving while
-- this runs never touches them. Their rows live on in the `oauth2_*` tables,
-- into which `20261107180000_oauth2_provider_tables` copied them.
--
-- No CASCADE and no IF EXISTS: an object nobody expected to depend on these
-- tables, or a table already gone, fails the file instead of passing unseen.

BEGIN;

-- First, so no lock this file takes waits unbounded on the previous build,
-- which keeps serving while this runs. A lock that cannot be had within it
-- fails the file, and the deploy, with nothing written. Each table has a
-- foreign key to "users", so each drop takes an ACCESS EXCLUSIVE lock on
-- "users" too: it waits for every open transaction that has touched "users",
-- and queries on "users" queue behind it while it waits.
SET LOCAL lock_timeout = '5s';

-- The two tables that reference "oauth_applications" first.
DROP TABLE "oauth_access_tokens";
DROP TABLE "oauth_consents";
DROP TABLE "oauth_applications";

COMMIT;
