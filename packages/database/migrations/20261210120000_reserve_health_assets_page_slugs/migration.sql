-- `health` and `assets` join RESERVED_PAGE_SLUGS: evict the pages already
-- holding either.
--
-- Why: on a class site the pages server answers both paths itself, before the
-- site rewrite ever routes a request to `:pageSlug`. `/health` is the probe,
-- answered on every host (`rewriteSiteRequests` in apps/pages/server/siteHost.ts),
-- so a page slugged `health` is a page nobody can open at its slug. `/assets`
-- is the client build (`express.static` in apps/pages/server.ts), which the
-- site's own documents load their scripts and styles from: the bare `/assets`
-- answers a redirect to `/assets/`, and a page there is reached only by falling
-- through the build's handlers, at an address it shares with the build's files.
-- A page titled "Health" or "Assets" gets that slug from titleToIdentifier.
--
-- Modelled on 20260902180000_reserve_forms_page_slug (itself modelled on
-- 20260821003300_page_slug_backfill_and_unique): the only case is an incumbent
-- on a newly reserved slug.
--
-- ⚠ The reserved list below is a copy of RESERVED_PAGE_SLUGS in
-- packages/utils/src/subdomains.ts, which is the single authority (SQL cannot
-- import it). `subdomains.test.ts` asserts the two agree.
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
  reason      TEXT NOT NULL,  -- 'backfill' | 'duplicate' | 'reserved'
  repaired_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
DECLARE
  -- Mirrors RESERVED_PAGE_SLUGS in packages/utils/src/subdomains.ts, same order.
  reserved CONSTANT TEXT[] := ARRAY['app', 'classmoji', 'sign-in', 'schedule', 'forms', 'health', 'assets', 'robots.txt'];
  -- Mirrors PAGE_SLUG_MAX_SUFFIX in packages/services/src/classmoji/page.service.ts.
  max_suffix CONSTANT INT := 50;
  loser  RECORD;
  cands  TEXT[];
  cand   TEXT;
  chosen TEXT;
  n_evicted INT;
BEGIN
  SELECT COUNT(*) INTO n_evicted FROM "pages" WHERE "slug" = ANY (reserved);
  RAISE NOTICE 'reserving page slugs "health" and "assets": % page(s) on a reserved slug', n_evicted;

  -- Driven off `reserved`, not off the two new literals: that is what makes the
  -- array the eviction set (the cross-file test in packages/utils asserts it).
  -- The earlier entries were evicted before and page.service has refused them
  -- at create since, so they match no rows here, and a re-apply matches none.
  --
  -- Every row holding one is evicted, including the oldest: a reserved slug has
  -- no winner. Ordered so a dry run, staging and production resolve two pages
  -- in one classroom the same way.
  FOR loser IN
    SELECT "id", "classroom_id", "slug" AS old_slug
    FROM "pages"
    WHERE "slug" = ANY (reserved)
    ORDER BY "classroom_id", "created_at", "id"
  LOOP
    cands := ARRAY(SELECT loser.old_slug || '-' || n FROM generate_series(2, max_suffix) AS n);
    chosen := NULL;

    FOREACH cand IN ARRAY cands
    LOOP
      CONTINUE WHEN cand = ANY (reserved);
      -- Reads LIVE state, so an already-present `health-2` pushes this row onto
      -- `health-3` rather than onto a 23505.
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
    VALUES (loser.id, loser.classroom_id, loser.old_slug, chosen, 'reserved');

    UPDATE "pages" SET "slug" = chosen WHERE "id" = loser.id;
  END LOOP;
END $$;

COMMIT;
