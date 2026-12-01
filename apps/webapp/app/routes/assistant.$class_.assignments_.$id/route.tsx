// Re-export from the admin route: its loader is gated by
// requireClassroomTeachingTeam, which ASSISTANT passes. Grader changes and
// every other mutation on this page go through the shared
// /api/gitRepoAssignment resource route, gated on their own (an assistant's
// request is refused there, same as it was in this page's own action).
export { loader, default } from '../admin.$class.assignments_.$id/route';
