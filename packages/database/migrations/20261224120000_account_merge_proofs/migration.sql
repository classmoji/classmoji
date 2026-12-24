-- Proofs for merging an empty old account into the one a person is signed in
-- to: one row per session, holding first the hash of the state of a Github
-- sign-in under way, then the Github account that signed in. Rows go with
-- their session or their user.

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE TABLE "account_merge_proofs" (
    "id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "state_hash" TEXT,
    "provider_account_id" TEXT,
    "return_to" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "account_merge_proofs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "account_merge_proofs_session_id_key" ON "account_merge_proofs"("session_id");
CREATE UNIQUE INDEX "account_merge_proofs_state_hash_key" ON "account_merge_proofs"("state_hash");
CREATE INDEX "account_merge_proofs_user_id_idx" ON "account_merge_proofs"("user_id");

ALTER TABLE "account_merge_proofs"
  ADD CONSTRAINT "account_merge_proofs_session_id_fkey"
  FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "account_merge_proofs"
  ADD CONSTRAINT "account_merge_proofs_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
