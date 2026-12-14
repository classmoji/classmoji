BEGIN;

-- An Ask Moji or quiz-agent token minted for a turn of a confined launch
-- session: the session it was minted under and that session's classroom. The
-- MCP server refuses the token once the session no longer stands, and in any
-- other classroom. Null on every other token.
ALTER TABLE "mcp_internal_tokens" ADD COLUMN "confined_session_id" TEXT;
ALTER TABLE "mcp_internal_tokens" ADD COLUMN "confined_classroom_id" TEXT;

COMMIT;
