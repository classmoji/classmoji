-- One date of a repeating event can have its own title, description and type.
-- NULL means "as the series", so existing rows need no backfill.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "calendar_event_overrides"
  ADD COLUMN "new_title" TEXT,
  ADD COLUMN "new_description" TEXT,
  ADD COLUMN "new_event_type" "EventType";

COMMIT;
