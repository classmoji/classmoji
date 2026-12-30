-- Whether the class's pages and decks may run code exercises. Off until the
-- class owner turns it on.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "classrooms" ADD COLUMN "code_exercises_enabled" BOOLEAN NOT NULL DEFAULT false;

COMMIT;
