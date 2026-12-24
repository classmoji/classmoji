-- Team hand-ins: a SUBMISSION assignment may name a team set (`team_tag_id`),
-- and then each of that set's teams hands in together, one hand-in per team
-- (`assignment_submissions.team_id`), with one comment thread per team
-- (`assignment_submission_comments.team_id`).
--
-- A tag that is an assignment's team set cannot be deleted on its own: its
-- teams' hand-ins hang on it. The check waits for the commit (DEFERRABLE
-- INITIALLY DEFERRED, which Prisma's schema cannot say): deleting the
-- classroom cascades to the tag before it reaches the assignment through the
-- module, and an immediate check would refuse that.
--
-- One hand-in per assignment and team, and one per assignment and student
-- among the hand-ins with no team: two partial unique indexes in place of the
-- one over (assignment_id, student_id), which a member who handed in for one
-- team and then moved to another would break.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "assignments" ADD COLUMN "team_tag_id" TEXT;
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_team_tag_id_fkey"
  FOREIGN KEY ("team_tag_id") REFERENCES "tags"("id") ON DELETE NO ACTION ON UPDATE CASCADE
  DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE "assignment_submissions" ADD COLUMN "team_id" TEXT;
ALTER TABLE "assignment_submissions" ADD CONSTRAINT "assignment_submissions_team_id_fkey"
  FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DROP INDEX "assignment_submissions_assignment_id_student_id_key";
CREATE INDEX "assignment_submissions_assignment_id_student_id_idx"
  ON "assignment_submissions"("assignment_id", "student_id");
CREATE INDEX "assignment_submissions_assignment_id_team_id_idx"
  ON "assignment_submissions"("assignment_id", "team_id");
CREATE UNIQUE INDEX "assignment_submissions_one_per_student"
  ON "assignment_submissions"("assignment_id", "student_id") WHERE "team_id" IS NULL;
CREATE UNIQUE INDEX "assignment_submissions_one_per_team"
  ON "assignment_submissions"("assignment_id", "team_id") WHERE "team_id" IS NOT NULL;

ALTER TABLE "assignment_submission_comments" ADD COLUMN "team_id" TEXT;
-- A team's thread has no one student.
ALTER TABLE "assignment_submission_comments" ALTER COLUMN "student_id" DROP NOT NULL;
ALTER TABLE "assignment_submission_comments" ADD CONSTRAINT "assignment_submission_comments_team_id_fkey"
  FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- A thread is a student's or a team's, never both or neither.
ALTER TABLE "assignment_submission_comments" ADD CONSTRAINT "assignment_submission_comments_owner_check"
  CHECK (("student_id" IS NULL) <> ("team_id" IS NULL));
CREATE INDEX "assignment_submission_comments_assignment_id_team_id_create_idx"
  ON "assignment_submission_comments"("assignment_id", "team_id", "created_at");

COMMIT;
