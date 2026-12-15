BEGIN;

-- Set when a proven install of the platform is deleted, so the freeze of the
-- platform's kind and multi_tenant outlives it.
ALTER TABLE "lti_platforms" ADD COLUMN "once_proven" BOOLEAN NOT NULL DEFAULT false;

COMMIT;
