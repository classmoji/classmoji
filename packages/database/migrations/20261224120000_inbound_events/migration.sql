BEGIN;

-- Deliveries the web app accepted (Gitlab webhooks, autograding reports),
-- stored before the sender is answered and handed to Trigger.dev after.
CREATE TABLE "inbound_events" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "scope_id" TEXT NOT NULL,
    "dedup_key" TEXT NOT NULL,
    "event" TEXT,
    "payload" JSONB NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dispatched_at" TIMESTAMP(3),

    CONSTRAINT "inbound_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "inbound_events_source_scope_id_dedup_key_key" ON "inbound_events"("source", "scope_id", "dedup_key");
CREATE INDEX "inbound_events_source_scope_id_received_at_idx" ON "inbound_events"("source", "scope_id", "received_at");
CREATE INDEX "inbound_events_dispatched_at_received_at_idx" ON "inbound_events"("dispatched_at", "received_at");

-- A Gitlab's own webhook address and credentials on the web app.
ALTER TABLE "gitlab_instances" ADD COLUMN "webhook_id" TEXT;
ALTER TABLE "gitlab_instances" ADD COLUMN "webhook_signing_token" TEXT;
ALTER TABLE "gitlab_instances" ADD COLUMN "webhook_signed_delivery_at" TIMESTAMP(3);
ALTER TABLE "gitlab_instances" ADD COLUMN "webhook_signatures_required_at" TIMESTAMP(3);

-- A repo's autograding report token: what it is derived from, and its hash.
ALTER TABLE "git_repos" ADD COLUMN "autograde_token_salt" TEXT;
ALTER TABLE "git_repos" ADD COLUMN "autograde_token_hash" TEXT;

COMMIT;
