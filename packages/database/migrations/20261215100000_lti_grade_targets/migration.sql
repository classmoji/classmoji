BEGIN;

-- The foreign keys below take a short SHARE ROW EXCLUSIVE lock on users,
-- assignments and pages, which the previous build keeps writing while this
-- runs: the lock must not queue unbounded behind an open transaction. A lock
-- that cannot be had within it fails the file, and the deploy, with nothing
-- written (packages/database/README.md says how to mark it rolled back).
SET LOCAL lock_timeout = '5s';

-- Where a learner's score on one LMS item goes: the line item of the resource
-- link they launched, for their LMS user (`lms_user_id` is the launch's `sub`,
-- AGS's userId). Written by the launch; a score posts only for a target. The
-- item is the assignment or page the launch resolved, exactly one of the two.
-- `last_score_sent` is null until a score is sent, and after a cleared one.
CREATE TABLE "lti_grade_targets" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "user_key" TEXT NOT NULL,
    "lms_user_id" TEXT NOT NULL,
    "course_link_id" TEXT NOT NULL,
    "resource_link_id" TEXT NOT NULL,
    "lineitem_url" TEXT NOT NULL,
    "assignment_id" TEXT,
    "page_id" TEXT,
    "last_score_sent" DOUBLE PRECISION,
    "last_sent_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lti_grade_targets_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "lti_grade_targets_one_item" CHECK (("assignment_id" IS NULL) <> ("page_id" IS NULL))
);

CREATE UNIQUE INDEX "lti_grade_targets_user_key_resource_link_id_key" ON "lti_grade_targets"("user_key", "resource_link_id");
CREATE INDEX "lti_grade_targets_assignment_id_user_id_idx" ON "lti_grade_targets"("assignment_id", "user_id");
CREATE INDEX "lti_grade_targets_page_id_user_id_idx" ON "lti_grade_targets"("page_id", "user_id");
CREATE INDEX "lti_grade_targets_user_id_idx" ON "lti_grade_targets"("user_id");
CREATE INDEX "lti_grade_targets_course_link_id_idx" ON "lti_grade_targets"("course_link_id");

ALTER TABLE "lti_grade_targets" ADD CONSTRAINT "lti_grade_targets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "lti_grade_targets" ADD CONSTRAINT "lti_grade_targets_course_link_id_fkey" FOREIGN KEY ("course_link_id") REFERENCES "lti_course_links"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "lti_grade_targets" ADD CONSTRAINT "lti_grade_targets_assignment_id_fkey" FOREIGN KEY ("assignment_id") REFERENCES "assignments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "lti_grade_targets" ADD CONSTRAINT "lti_grade_targets_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
