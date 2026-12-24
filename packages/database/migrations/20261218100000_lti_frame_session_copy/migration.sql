-- A Coursera plugin frame's copy of a learner's launch session: the session it
-- was copied from. One copy per source, ended with it. A new nullable column on
-- sessions, its unique index and its foreign key.
BEGIN;

-- First, so the change cannot wait unbounded on the previous build, which
-- keeps serving while this runs (the foreign key takes a short lock on
-- sessions).
SET LOCAL lock_timeout = '5s';

ALTER TABLE "sessions" ADD COLUMN "lti_source_session_id" TEXT;

CREATE UNIQUE INDEX "sessions_lti_source_session_id_key" ON "sessions"("lti_source_session_id");

ALTER TABLE "sessions" ADD CONSTRAINT "sessions_lti_source_session_id_fkey"
  FOREIGN KEY ("lti_source_session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
