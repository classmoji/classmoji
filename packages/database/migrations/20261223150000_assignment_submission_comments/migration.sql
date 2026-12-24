-- The private comment thread between one student and the classroom's teaching
-- team about that student's work on a SUBMISSION assignment
-- (`assignment_submission_comments`). A thread is the (assignment, student)
-- pair, not the hand-in row, so a student can ask before handing in.

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE TABLE "assignment_submission_comments" (
    "id" TEXT NOT NULL,
    "classroom_id" TEXT NOT NULL,
    "assignment_id" TEXT NOT NULL,
    "student_id" TEXT NOT NULL,
    "author_id" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "assignment_submission_comments_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "assignment_submission_comments_assignment_id_student_id_cre_idx" ON "assignment_submission_comments"("assignment_id", "student_id", "created_at");
CREATE INDEX "assignment_submission_comments_classroom_id_idx" ON "assignment_submission_comments"("classroom_id");
CREATE INDEX "assignment_submission_comments_author_id_idx" ON "assignment_submission_comments"("author_id");

ALTER TABLE "assignment_submission_comments" ADD CONSTRAINT "assignment_submission_comments_classroom_id_fkey" FOREIGN KEY ("classroom_id") REFERENCES "classrooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "assignment_submission_comments" ADD CONSTRAINT "assignment_submission_comments_assignment_id_fkey" FOREIGN KEY ("assignment_id") REFERENCES "assignments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "assignment_submission_comments" ADD CONSTRAINT "assignment_submission_comments_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "assignment_submission_comments" ADD CONSTRAINT "assignment_submission_comments_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
