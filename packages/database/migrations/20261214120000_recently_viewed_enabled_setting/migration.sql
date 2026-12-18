-- Splits the dashboard's own "Recently Viewed" read off the older "who else
-- viewed this page" presence read: both have shared one flag
-- (recent_viewers_enabled), so turning off the presence feature silently
-- starved Recently Viewed too. New, independent default-true column; writes
-- to resource_views keep firing whenever either flag is on.
-- ---------------------------------------------------------------------------

BEGIN;

ALTER TABLE "classroom_settings" ADD COLUMN "recently_viewed_enabled" BOOLEAN NOT NULL DEFAULT true;

COMMIT;
