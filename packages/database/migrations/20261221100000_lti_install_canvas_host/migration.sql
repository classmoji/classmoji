-- The school's Canvas address an OWNER types when registering a Canvas
-- install: a bare host name, normalised by the service. A new nullable column
-- on lti_installs; existing rows read as having none (a proven install keeps
-- its pins; a pending Canvas install registers again to prove).
BEGIN;

-- First, so the change cannot wait unbounded on the previous build, which
-- keeps serving while this runs.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "lti_installs" ADD COLUMN "canvas_host" TEXT;

COMMIT;
