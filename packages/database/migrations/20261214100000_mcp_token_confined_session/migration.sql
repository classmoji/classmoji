BEGIN;

-- Every Ask Moji and quiz agent MCP request reads this table and every chat
-- turn writes it, and the previous build keeps serving while this runs: the
-- ACCESS EXCLUSIVE lock the columns take must not queue unbounded behind an
-- open transaction. A lock
-- that cannot be had within it fails the file, and the deploy, with nothing
-- written (packages/database/README.md says how to mark it rolled back).
SET LOCAL lock_timeout = '5s';

-- An Ask Moji or quiz-agent token minted for a turn of a confined launch
-- session: the session it was minted under and that session's classroom. The
-- MCP server refuses the token once the session no longer stands, and in any
-- other classroom. Null on every other token.
ALTER TABLE "mcp_internal_tokens" ADD COLUMN "confined_session_id" TEXT;
ALTER TABLE "mcp_internal_tokens" ADD COLUMN "confined_classroom_id" TEXT;

COMMIT;
