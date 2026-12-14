-- LTI 1.3 registry: platforms, installs, course links, identities,
-- launch blocks, counters, tool keys and used nonces; the confined-session
-- fields on sessions; users.lti_created_at and users.session_epoch (better-auth's
-- cookie cache version); verifications.attempts for address codes; the
-- classroom's learner-account mode and learner name display. Additive only.
BEGIN;

-- First, so no lock this file takes waits unbounded on the previous build,
-- which keeps serving while this runs: the columns added to "users",
-- "sessions", "classrooms", "classroom_settings" and "verifications" each
-- take an ACCESS EXCLUSIVE lock. A lock that cannot be had within it fails
-- the file, and the deploy, with nothing written (the failed migration is
-- then marked rolled back before the next deploy: packages/database/README.md).
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "LtiPlatformKind" AS ENUM ('canvas', 'coursera', 'other');

-- CreateEnum
CREATE TYPE "LtiLearnerAccounts" AS ENUM ('lms_only', 'classmoji');

-- CreateEnum
CREATE TYPE "LearnerNameDisplay" AS ENUM ('full', 'first_initial');

-- AlterTable
ALTER TABLE "classroom_settings" ADD COLUMN     "learner_name_display" "LearnerNameDisplay";

-- AlterTable
ALTER TABLE "classrooms" ADD COLUMN     "lti_learner_accounts" "LtiLearnerAccounts";

-- AlterTable
ALTER TABLE "sessions" ADD COLUMN     "lti_acting_id" TEXT,
ADD COLUMN     "lti_classroom_id" TEXT,
ADD COLUMN     "lti_course_link_id" TEXT,
ADD COLUMN     "lti_link_nonce" TEXT,
ADD COLUMN     "lti_user_key" TEXT;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "lti_created_at" TIMESTAMP(3),
ADD COLUMN     "session_epoch" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "verifications" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "lti_platforms" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "auth_url" TEXT NOT NULL,
    "keys_url" TEXT NOT NULL,
    "multi_tenant" BOOLEAN NOT NULL DEFAULT false,
    "api_origin" TEXT NOT NULL,
    "token_url" TEXT NOT NULL,
    "kind" "LtiPlatformKind" NOT NULL,
    "replay_checked_at" TIMESTAMP(3),
    "replay_checked_by" TEXT,
    "disabled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lti_platforms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lti_installs" (
    "id" TEXT NOT NULL,
    "platform_id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "deployment_id" TEXT NOT NULL,
    "tenant" TEXT,
    "api_origin" TEXT,
    "token_url" TEXT,
    "registered_by" TEXT,
    "request_ip" TEXT,
    "proof_launch" JSONB,
    "proven_at" TIMESTAMP(3),
    "approved_at" TIMESTAMP(3),
    "approved_by" TEXT,
    "disabled_at" TIMESTAMP(3),
    "prerollout_user_keys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lti_installs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lti_course_links" (
    "id" TEXT NOT NULL,
    "install_id" TEXT NOT NULL,
    "platform_id" TEXT NOT NULL,
    "tenant" TEXT NOT NULL DEFAULT '',
    "course_key" TEXT NOT NULL,
    "classroom_id" TEXT NOT NULL,
    "bound_by" TEXT,
    "bind_launch" JSONB,
    "approved_at" TIMESTAMP(3),
    "approved_by" TEXT,
    "learner_accounts" "LtiLearnerAccounts" NOT NULL,
    "embedded" BOOLEAN NOT NULL DEFAULT true,
    "test_student_id" TEXT,
    "ags_lineitems_url" TEXT,
    "nrps_memberships_url" TEXT,
    "disabled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lti_course_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lti_classroom_identities" (
    "id" TEXT NOT NULL,
    "classroom_id" TEXT NOT NULL,
    "user_id" TEXT,
    "user_key" TEXT NOT NULL,
    "first_launch_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "undone_at" TIMESTAMP(3),

    CONSTRAINT "lti_classroom_identities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lti_course_identities" (
    "id" TEXT NOT NULL,
    "course_link_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "user_key" TEXT NOT NULL,
    "first_launch_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lti_course_identities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lti_launch_blocks" (
    "id" TEXT NOT NULL,
    "classroom_id" TEXT NOT NULL,
    "user_id" TEXT,
    "user_key" TEXT,
    "written_for" TEXT,
    "written_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lti_launch_blocks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lti_counters" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "window_start" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "lti_counters_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "address_code_counters" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "window_start" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "address_code_counters_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lti_tool_keys" (
    "id" TEXT NOT NULL,
    "kid" TEXT NOT NULL,
    "public_jwk" JSONB NOT NULL,
    "private_key" TEXT,
    "signs_from" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "retired_at" TIMESTAMP(3),

    CONSTRAINT "lti_tool_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lti_used_nonces" (
    "nonce" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "lti_used_nonces_pkey" PRIMARY KEY ("nonce")
);

-- CreateIndex
CREATE UNIQUE INDEX "lti_platforms_issuer_key" ON "lti_platforms"("issuer");

-- CreateIndex
CREATE INDEX "lti_installs_platform_id_client_id_idx" ON "lti_installs"("platform_id", "client_id");

-- CreateIndex
CREATE INDEX "lti_installs_registered_by_idx" ON "lti_installs"("registered_by");

-- CreateIndex
CREATE INDEX "lti_course_links_classroom_id_idx" ON "lti_course_links"("classroom_id");

-- CreateIndex
CREATE INDEX "lti_course_links_install_id_idx" ON "lti_course_links"("install_id");

-- CreateIndex
CREATE INDEX "lti_course_links_platform_id_tenant_course_key_idx" ON "lti_course_links"("platform_id", "tenant", "course_key");

-- CreateIndex
CREATE INDEX "lti_classroom_identities_user_id_idx" ON "lti_classroom_identities"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "lti_classroom_identities_classroom_id_user_id_key" ON "lti_classroom_identities"("classroom_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "lti_classroom_identities_classroom_id_user_key_key" ON "lti_classroom_identities"("classroom_id", "user_key");

-- CreateIndex
CREATE INDEX "lti_course_identities_user_id_idx" ON "lti_course_identities"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "lti_course_identities_course_link_id_user_id_key" ON "lti_course_identities"("course_link_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "lti_course_identities_course_link_id_user_key_key" ON "lti_course_identities"("course_link_id", "user_key");

-- CreateIndex
CREATE INDEX "lti_launch_blocks_classroom_id_user_id_idx" ON "lti_launch_blocks"("classroom_id", "user_id");

-- CreateIndex
CREATE INDEX "lti_launch_blocks_classroom_id_user_key_idx" ON "lti_launch_blocks"("classroom_id", "user_key");

-- CreateIndex
CREATE INDEX "lti_launch_blocks_classroom_id_written_for_idx" ON "lti_launch_blocks"("classroom_id", "written_for");

-- CreateIndex
CREATE INDEX "lti_counters_window_start_idx" ON "lti_counters"("window_start");

-- CreateIndex
CREATE UNIQUE INDEX "lti_counters_kind_key_window_start_key" ON "lti_counters"("kind", "key", "window_start");

-- CreateIndex
CREATE INDEX "address_code_counters_window_start_idx" ON "address_code_counters"("window_start");

-- CreateIndex
CREATE UNIQUE INDEX "address_code_counters_kind_key_window_start_key" ON "address_code_counters"("kind", "key", "window_start");

-- CreateIndex
CREATE UNIQUE INDEX "lti_tool_keys_kid_key" ON "lti_tool_keys"("kid");

-- CreateIndex
CREATE INDEX "lti_used_nonces_expires_at_idx" ON "lti_used_nonces"("expires_at");

-- CreateIndex
CREATE INDEX "sessions_lti_classroom_id_idx" ON "sessions"("lti_classroom_id");

-- CreateIndex
CREATE INDEX "sessions_lti_course_link_id_idx" ON "sessions"("lti_course_link_id");

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_lti_classroom_id_fkey" FOREIGN KEY ("lti_classroom_id") REFERENCES "classrooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_lti_course_link_id_fkey" FOREIGN KEY ("lti_course_link_id") REFERENCES "lti_course_links"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lti_platforms" ADD CONSTRAINT "lti_platforms_replay_checked_by_fkey" FOREIGN KEY ("replay_checked_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lti_installs" ADD CONSTRAINT "lti_installs_platform_id_fkey" FOREIGN KEY ("platform_id") REFERENCES "lti_platforms"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lti_installs" ADD CONSTRAINT "lti_installs_registered_by_fkey" FOREIGN KEY ("registered_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lti_installs" ADD CONSTRAINT "lti_installs_approved_by_fkey" FOREIGN KEY ("approved_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lti_course_links" ADD CONSTRAINT "lti_course_links_install_id_fkey" FOREIGN KEY ("install_id") REFERENCES "lti_installs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lti_course_links" ADD CONSTRAINT "lti_course_links_platform_id_fkey" FOREIGN KEY ("platform_id") REFERENCES "lti_platforms"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lti_course_links" ADD CONSTRAINT "lti_course_links_classroom_id_fkey" FOREIGN KEY ("classroom_id") REFERENCES "classrooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lti_course_links" ADD CONSTRAINT "lti_course_links_bound_by_fkey" FOREIGN KEY ("bound_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lti_course_links" ADD CONSTRAINT "lti_course_links_approved_by_fkey" FOREIGN KEY ("approved_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lti_course_links" ADD CONSTRAINT "lti_course_links_test_student_id_fkey" FOREIGN KEY ("test_student_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lti_classroom_identities" ADD CONSTRAINT "lti_classroom_identities_classroom_id_fkey" FOREIGN KEY ("classroom_id") REFERENCES "classrooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lti_classroom_identities" ADD CONSTRAINT "lti_classroom_identities_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lti_course_identities" ADD CONSTRAINT "lti_course_identities_course_link_id_fkey" FOREIGN KEY ("course_link_id") REFERENCES "lti_course_links"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lti_course_identities" ADD CONSTRAINT "lti_course_identities_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lti_launch_blocks" ADD CONSTRAINT "lti_launch_blocks_classroom_id_fkey" FOREIGN KEY ("classroom_id") REFERENCES "classrooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lti_launch_blocks" ADD CONSTRAINT "lti_launch_blocks_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lti_launch_blocks" ADD CONSTRAINT "lti_launch_blocks_written_for_fkey" FOREIGN KEY ("written_for") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lti_launch_blocks" ADD CONSTRAINT "lti_launch_blocks_written_by_fkey" FOREIGN KEY ("written_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Partial unique keys Prisma's schema cannot express.
-- One proven install per platform + client id + deployment id.
CREATE UNIQUE INDEX "lti_installs_proven_key" ON "lti_installs"("platform_id", "client_id", "deployment_id") WHERE "proven_at" IS NOT NULL;
-- One pending registration of an install per registrant.
CREATE UNIQUE INDEX "lti_installs_pending_registrant_key" ON "lti_installs"("platform_id", "client_id", "deployment_id", "registered_by") WHERE "proven_at" IS NULL;
-- One approved link per LMS course (platform + tenant + course key).
CREATE UNIQUE INDEX "lti_course_links_approved_key" ON "lti_course_links"("platform_id", "tenant", "course_key") WHERE "approved_at" IS NOT NULL;

-- A launch block names a user or an LMS user key, never both or neither.
ALTER TABLE "lti_launch_blocks" ADD CONSTRAINT "lti_launch_blocks_one_subject" CHECK (("user_id" IS NULL) <> ("user_key" IS NULL));

COMMIT;
