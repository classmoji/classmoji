-- The OWNERs' bell notice for a learner's "This isn't my account": a new
-- notification type. Additive only.
BEGIN;

-- First, so the type change cannot wait unbounded on the previous build,
-- which keeps serving while this runs.
SET LOCAL lock_timeout = '5s';

ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'LTI_PAIRING_REPORTED';

COMMIT;
