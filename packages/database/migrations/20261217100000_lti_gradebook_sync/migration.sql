-- Gradebook sync for LMS course links: the owner's switch and the last course
-- sync's outcome, the LMS columns Classmoji makes per assignment, a grade
-- target for a column (beside a launched resource link), and the course's
-- roster. New tables, new nullable or defaulted columns, and one NOT NULL
-- dropped; the CHECK holds for every existing target (each has a resource
-- link).
BEGIN;

-- First, so the change cannot wait unbounded on the previous build, which
-- keeps serving while this runs (the foreign keys take a short lock on users,
-- assignments and the LTI tables).
SET LOCAL lock_timeout = '5s';

CREATE TYPE "LtiRosterMatch" AS ENUM ('none', 'proposed', 'conflict', 'launch', 'confirmed');

ALTER TABLE "lti_course_links"
  ADD COLUMN "gradebook_sync" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "roster_sync_error" TEXT,
  ADD COLUMN "roster_synced_at" TIMESTAMP(3);

CREATE TABLE "lti_grade_columns" (
    "id" TEXT NOT NULL,
    "course_link_id" TEXT NOT NULL,
    "assignment_id" TEXT NOT NULL,
    "lineitem_url" TEXT NOT NULL,
    "gone_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lti_grade_columns_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "lti_grade_columns_assignment_id_idx" ON "lti_grade_columns"("assignment_id");
CREATE UNIQUE INDEX "lti_grade_columns_course_link_id_assignment_id_key" ON "lti_grade_columns"("course_link_id", "assignment_id");

ALTER TABLE "lti_grade_columns" ADD CONSTRAINT "lti_grade_columns_course_link_id_fkey" FOREIGN KEY ("course_link_id") REFERENCES "lti_course_links"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "lti_grade_columns" ADD CONSTRAINT "lti_grade_columns_assignment_id_fkey" FOREIGN KEY ("assignment_id") REFERENCES "assignments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A target is a launched resource link's or a column's, exactly one. A
-- refusal keeps its reason when the LMS named one Classmoji knows.
ALTER TABLE "lti_grade_targets"
  ADD COLUMN "column_id" TEXT,
  ADD COLUMN "refused_reason" TEXT,
  ALTER COLUMN "resource_link_id" DROP NOT NULL,
  ADD CONSTRAINT "lti_grade_targets_one_source" CHECK (("resource_link_id" IS NULL) <> ("column_id" IS NULL));

CREATE UNIQUE INDEX "lti_grade_targets_column_id_user_key_key" ON "lti_grade_targets"("column_id", "user_key");

ALTER TABLE "lti_grade_targets" ADD CONSTRAINT "lti_grade_targets_column_id_fkey" FOREIGN KEY ("column_id") REFERENCES "lti_grade_columns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The course's roster (LTI Names and Role Provisioning). The LMS email is
-- kept only while a row is unmatched.
CREATE TABLE "lti_roster_members" (
    "id" TEXT NOT NULL,
    "course_link_id" TEXT NOT NULL,
    "user_key" TEXT NOT NULL,
    "lms_user_id" TEXT NOT NULL,
    "name" TEXT,
    "email" TEXT,
    "roles" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "match" "LtiRosterMatch" NOT NULL DEFAULT 'none',
    "matched_user_id" TEXT,
    "proposed_user_id" TEXT,
    "candidate_user_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "proposal_flagged" BOOLEAN NOT NULL DEFAULT false,
    "confirmed_by" TEXT,
    "confirmed_at" TIMESTAMP(3),
    "dropped_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lti_roster_members_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "lti_roster_members_matched_user_id_idx" ON "lti_roster_members"("matched_user_id");
CREATE INDEX "lti_roster_members_proposed_user_id_idx" ON "lti_roster_members"("proposed_user_id");
CREATE INDEX "lti_roster_members_confirmed_by_idx" ON "lti_roster_members"("confirmed_by");
CREATE UNIQUE INDEX "lti_roster_members_course_link_id_user_key_key" ON "lti_roster_members"("course_link_id", "user_key");
CREATE UNIQUE INDEX "lti_roster_members_course_link_id_matched_user_id_key" ON "lti_roster_members"("course_link_id", "matched_user_id");

ALTER TABLE "lti_roster_members" ADD CONSTRAINT "lti_roster_members_course_link_id_fkey" FOREIGN KEY ("course_link_id") REFERENCES "lti_course_links"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "lti_roster_members" ADD CONSTRAINT "lti_roster_members_matched_user_id_fkey" FOREIGN KEY ("matched_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "lti_roster_members" ADD CONSTRAINT "lti_roster_members_proposed_user_id_fkey" FOREIGN KEY ("proposed_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "lti_roster_members" ADD CONSTRAINT "lti_roster_members_confirmed_by_fkey" FOREIGN KEY ("confirmed_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;
