// Re-export from the admin route. Its loader now gates on
// requireClassroomTeachingTeam (not requireClassroomAdmin), matching
// admin.$class.assignments_.$id's own pattern, so TEACHER passes it here —
// the /admin namespace layout loader still restricts BROWSING to OWNER, so
// an ASSISTANT can never reach it that way. Everything owner-only inside the
// loader/component (the install banner, the over-limit notice, the
// unpublished-assignments daybook card and summary clause) checks the
// gate's own role, unaffected by this re-export.
//
// No `action`: the source route has none.
export { loader, default } from '../admin.$class.dashboard/route';
