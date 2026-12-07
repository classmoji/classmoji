BEGIN;

-- The content store of git-less (NATIVE) classrooms: the files a content repo
-- would hold, and their bytes by git blob sha. New tables only: no existing
-- code reads them, so old code runs unchanged on this schema.

CREATE TABLE "native_content_files" (
    "classroom_id" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "sha" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "native_content_files_pkey" PRIMARY KEY ("classroom_id","path")
);

CREATE TABLE "native_content_blobs" (
    "classroom_id" TEXT NOT NULL,
    "sha" TEXT NOT NULL,
    "bytes" BYTEA NOT NULL,
    "size" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "native_content_blobs_pkey" PRIMARY KEY ("classroom_id","sha")
);

CREATE INDEX "native_content_files_classroom_id_sha_idx" ON "native_content_files"("classroom_id", "sha");

CREATE INDEX "native_content_blobs_classroom_id_created_at_idx" ON "native_content_blobs"("classroom_id", "created_at");

ALTER TABLE "native_content_files" ADD CONSTRAINT "native_content_files_classroom_id_fkey" FOREIGN KEY ("classroom_id") REFERENCES "classrooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "native_content_blobs" ADD CONSTRAINT "native_content_blobs_classroom_id_fkey" FOREIGN KEY ("classroom_id") REFERENCES "classrooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
