BEGIN;

-- Git-less classrooms: a GitOrganization of this provider has no git host
-- behind it (see GitProvider in schema.prisma). Adding an enum value is safe
-- inside a transaction; nothing in this migration uses it.
ALTER TYPE "GitProvider" ADD VALUE IF NOT EXISTS 'NATIVE';

COMMIT;
