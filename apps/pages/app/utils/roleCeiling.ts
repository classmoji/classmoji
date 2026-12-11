/**
 * Clamp a viewer's real classroom role down to a ceiling the embedding host
 * asked for — never up. Mirrors the MCP's own `X-Classmoji-Role-Ceiling`
 * pattern (`apps/mcp/src/authz/pure.ts`): same identity, only ever a lower
 * effective role, so an owner or teacher browsing through the webapp's
 * `/student/...` or `/assistant/...` (an intentional, documented way to see
 * what that role sees) gets that role's real capability back, and a genuine
 * student or assistant (whose real role is already at or below any ceiling
 * the prefix could name) is never affected.
 */

const ROLE_RANK: Record<string, number> = {
  OWNER: 3,
  TEACHER: 2,
  ASSISTANT: 1,
  STUDENT: 0,
};

export type RoleCeiling = 'ASSISTANT' | 'STUDENT';

/** Parses the `roleCeiling` query param — anything else is treated as absent. */
export function parseRoleCeiling(value: string | null): RoleCeiling | null {
  return value === 'ASSISTANT' || value === 'STUDENT' ? value : null;
}

/** The real role, clamped down to the ceiling when the ceiling is lower. */
export function applyRoleCeiling(role: string, ceiling: RoleCeiling | null): string {
  if (!ceiling) return role;
  const roleRank = ROLE_RANK[role];
  const ceilingRank = ROLE_RANK[ceiling];
  if (roleRank === undefined || ceilingRank === undefined) return role;
  return ceilingRank < roleRank ? ceiling : role;
}
