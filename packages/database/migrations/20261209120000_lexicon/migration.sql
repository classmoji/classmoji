-- A classroom's lexicon: terms with a short definition (`lexicon_terms`),
-- each member's "Know it" ticks (`lexicon_term_knows`), and the pages that
-- mark each term (`lexicon_term_uses`, derived from page content on save).
--
-- A term is unique per classroom whatever its case: the unique index on
-- (classroom_id, lower(term)) is added by hand, as Prisma cannot describe it.
-- It leads with classroom_id, so it also serves every read of a classroom's
-- terms; there is no separate classroom_id index.

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE TABLE "lexicon_terms" (
    "id" TEXT NOT NULL,
    "classroom_id" TEXT NOT NULL,
    "term" TEXT NOT NULL,
    "aliases" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "definition" TEXT NOT NULL,
    "example" TEXT,
    "module_id" TEXT,
    "related_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "created_by_id" TEXT,
    "updated_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lexicon_terms_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "lexicon_term_knows" (
    "id" TEXT NOT NULL,
    "term_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "classroom_id" TEXT NOT NULL,
    "known_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lexicon_term_knows_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "lexicon_term_uses" (
    "term_id" TEXT NOT NULL,
    "page_id" TEXT NOT NULL,
    "classroom_id" TEXT NOT NULL,

    CONSTRAINT "lexicon_term_uses_pkey" PRIMARY KEY ("term_id","page_id")
);

CREATE INDEX "lexicon_terms_module_id_idx" ON "lexicon_terms"("module_id");

CREATE INDEX "lexicon_terms_created_by_id_idx" ON "lexicon_terms"("created_by_id");

CREATE INDEX "lexicon_terms_updated_by_id_idx" ON "lexicon_terms"("updated_by_id");

CREATE INDEX "lexicon_term_knows_classroom_id_user_id_idx" ON "lexicon_term_knows"("classroom_id", "user_id");

CREATE INDEX "lexicon_term_knows_user_id_idx" ON "lexicon_term_knows"("user_id");

CREATE UNIQUE INDEX "lexicon_term_knows_term_id_user_id_key" ON "lexicon_term_knows"("term_id", "user_id");

CREATE INDEX "lexicon_term_uses_page_id_idx" ON "lexicon_term_uses"("page_id");

CREATE INDEX "lexicon_term_uses_classroom_id_idx" ON "lexicon_term_uses"("classroom_id");

ALTER TABLE "lexicon_terms" ADD CONSTRAINT "lexicon_terms_classroom_id_fkey" FOREIGN KEY ("classroom_id") REFERENCES "classrooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "lexicon_terms" ADD CONSTRAINT "lexicon_terms_module_id_fkey" FOREIGN KEY ("module_id") REFERENCES "modules"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "lexicon_terms" ADD CONSTRAINT "lexicon_terms_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "lexicon_terms" ADD CONSTRAINT "lexicon_terms_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "lexicon_term_knows" ADD CONSTRAINT "lexicon_term_knows_term_id_fkey" FOREIGN KEY ("term_id") REFERENCES "lexicon_terms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "lexicon_term_knows" ADD CONSTRAINT "lexicon_term_knows_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "lexicon_term_knows" ADD CONSTRAINT "lexicon_term_knows_classroom_id_fkey" FOREIGN KEY ("classroom_id") REFERENCES "classrooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "lexicon_term_uses" ADD CONSTRAINT "lexicon_term_uses_term_id_fkey" FOREIGN KEY ("term_id") REFERENCES "lexicon_terms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "lexicon_term_uses" ADD CONSTRAINT "lexicon_term_uses_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "lexicon_term_uses" ADD CONSTRAINT "lexicon_term_uses_classroom_id_fkey" FOREIGN KEY ("classroom_id") REFERENCES "classrooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE UNIQUE INDEX "lexicon_terms_classroom_id_lower_term_key" ON "lexicon_terms"("classroom_id", lower("term"));

COMMIT;
