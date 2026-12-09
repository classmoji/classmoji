BEGIN;

-- When a git-less classroom's content blob stopped being named by any file.
-- The orphan TTL and byte cap count from here instead of the blob's creation,
-- so a blob unchanged for days that has just been orphaned is still kept for a
-- day (an open editor's merge base). Nullable, no default: old code never
-- reads it, and the next write marks the orphans that exist now.

ALTER TABLE "native_content_blobs" ADD COLUMN "orphaned_at" TIMESTAMPTZ(3);

COMMIT;
