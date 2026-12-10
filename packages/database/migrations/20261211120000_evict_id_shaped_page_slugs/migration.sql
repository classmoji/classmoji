-- No page may hold an id-shaped slug (a uuid, in any case): evict the pages
-- already holding one.
--
-- Why: a class site resolves `/{segment}` slug first, then id
-- (`getPageBySlugForSite`), so a page slugged with another page's id takes that
-- page's id address. A page titled with a uuid got that uuid as its slug from
-- titleToIdentifier. The slug walker (`pageSlugCandidates`) does not offer
-- one, and site links (`sitePageSegment`) never use one, both through
-- `isIdShapedSlug` in packages/utils/src/subdomains.ts. After the eviction a
-- CHECK constraint refuses any write of one, whatever code writes it.
--
-- Modelled on 20261210120000_reserve_health_assets_page_slugs: every incumbent
-- moves to the next free `{slug}-N` in its classroom, and each rename is
-- recorded in `_page_slug_repairs`. A `{uuid}-N` is neither id-shaped nor
-- reserved, so no candidate needs a check beyond being free.
--
-- ⚠ The pattern below is a copy of ID_SHAPED_SLUG_REGEX in
-- packages/utils/src/subdomains.ts, matched case-insensitively (`~*`) as that
-- one is (`/i`). `subdomains.test.ts` asserts the two agree.
-- ---------------------------------------------------------------------------

BEGIN;

-- The audit table the August migration created: these renames change PUBLIC
-- URLs and overwrite the old value in place, so the row is the only record of
-- what a link used to be. IF NOT EXISTS because that migration created it and
-- nothing has dropped it.
CREATE TABLE IF NOT EXISTS "_page_slug_repairs" (
  page_id     TEXT NOT NULL,
  classroom_id TEXT NOT NULL,
  old_slug    TEXT,
  new_slug    TEXT,
  reason      TEXT NOT NULL,  -- 'backfill' | 'duplicate' | 'reserved' | 'id_shaped'
  repaired_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
DECLARE
  -- Mirrors ID_SHAPED_SLUG_REGEX in packages/utils/src/subdomains.ts.
  id_shaped CONSTANT TEXT := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  -- Mirrors PAGE_SLUG_MAX_SUFFIX in packages/services/src/classmoji/page.service.ts.
  max_suffix CONSTANT INT := 50;
  loser  RECORD;
  cands  TEXT[];
  cand   TEXT;
  chosen TEXT;
  n_evicted INT;
BEGIN
  SELECT COUNT(*) INTO n_evicted FROM "pages" WHERE "slug" ~* id_shaped;
  RAISE NOTICE 'evicting id-shaped page slugs: % page(s) hold one', n_evicted;

  -- Every row holding one is evicted: an id-shaped slug has no winner. Ordered
  -- so a dry run, staging and production resolve two pages in one classroom
  -- the same way. A re-apply matches no rows.
  FOR loser IN
    SELECT "id", "classroom_id", "slug" AS old_slug
    FROM "pages"
    WHERE "slug" ~* id_shaped
    ORDER BY "classroom_id", "created_at", "id"
  LOOP
    cands := ARRAY(SELECT loser.old_slug || '-' || n FROM generate_series(2, max_suffix) AS n);
    chosen := NULL;

    FOREACH cand IN ARRAY cands
    LOOP
      -- Reads LIVE state, so an already-present `{uuid}-2` pushes this row onto
      -- `{uuid}-3` rather than onto a 23505.
      IF NOT EXISTS (
        SELECT 1 FROM "pages" other
        WHERE other."id" <> loser.id
          AND other."classroom_id" = loser.classroom_id
          AND other."slug" = cand
      ) THEN
        chosen := cand;
        EXIT;
      END IF;
    END LOOP;

    IF chosen IS NULL THEN
      -- Insurance tail: `id` is a uuid, so this cannot collide. Only reachable
      -- if one classroom already holds 49 variants of the slug.
      chosen := loser.old_slug || '-' || loser.id;
    END IF;

    INSERT INTO "_page_slug_repairs" (page_id, classroom_id, old_slug, new_slug, reason)
    VALUES (loser.id, loser.classroom_id, loser.old_slug, chosen, 'id_shaped');

    UPDATE "pages" SET "slug" = chosen WHERE "id" = loser.id;
  END LOOP;
END $$;

-- The database holds the rule for every writer, the app's slug walker
-- included: a write of an id-shaped slug fails instead of taking another
-- page's address. Same pattern and case rule as `id_shaped` above.
ALTER TABLE "pages" ADD CONSTRAINT "pages_slug_not_id_shaped"
  CHECK ("slug" !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');

COMMIT;
