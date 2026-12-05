-- Where a repository assignment's feedback goes (`assignments.feedback_place`)
-- and the teaching team's one shared feedback text per submission
-- (`submission_feedback`, 1:1 with git_repo_assignments, deleted with it).
--
-- The enum carries all three places now; PULL_REQUEST is offered later.
-- Every assignment starts IN_APP (valid under both submission modes), except
-- repository assignments submitted by closing an issue, whose feedback has
-- always lived on that issue: they start ISSUE.

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE TYPE "FeedbackPlace" AS ENUM ('IN_APP', 'PULL_REQUEST', 'ISSUE');

ALTER TABLE "assignments"
  ADD COLUMN "feedback_place" "FeedbackPlace" NOT NULL DEFAULT 'IN_APP';

UPDATE "assignments"
   SET "feedback_place" = 'ISSUE'
 WHERE "type" = 'REPO' AND "submission_mode" = 'ISSUE';

CREATE TABLE "submission_feedback" (
    "id" TEXT NOT NULL,
    "git_repo_assignment_id" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "author_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "submission_feedback_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "submission_feedback_git_repo_assignment_id_key" ON "submission_feedback"("git_repo_assignment_id");

CREATE INDEX "submission_feedback_author_id_idx" ON "submission_feedback"("author_id");

ALTER TABLE "submission_feedback" ADD CONSTRAINT "submission_feedback_git_repo_assignment_id_fkey" FOREIGN KEY ("git_repo_assignment_id") REFERENCES "git_repo_assignments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "submission_feedback" ADD CONSTRAINT "submission_feedback_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;
