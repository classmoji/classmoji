-- Invitations to a classroom's teaching staff, by email (`staff_invites`).
-- A table of their own beside the students' `classroom_invites`: an invitation
-- is accepted into a membership, and code that knows only students' never
-- reads one.

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE TABLE "staff_invites" (
    "id" TEXT NOT NULL,
    "classroom_id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT,
    "role" "Role" NOT NULL,
    "invited_by_id" TEXT,
    "sent_at" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "staff_invites_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "staff_invites_classroom_id_email_role_key" ON "staff_invites"("classroom_id", "email", "role");
CREATE INDEX "staff_invites_email_idx" ON "staff_invites"("email");
CREATE INDEX "staff_invites_invited_by_id_idx" ON "staff_invites"("invited_by_id");

ALTER TABLE "staff_invites" ADD CONSTRAINT "staff_invites_classroom_id_fkey"
    FOREIGN KEY ("classroom_id") REFERENCES "classrooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "staff_invites" ADD CONSTRAINT "staff_invites_invited_by_id_fkey"
    FOREIGN KEY ("invited_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;
