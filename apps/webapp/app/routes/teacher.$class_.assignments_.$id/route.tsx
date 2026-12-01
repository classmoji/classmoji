// Re-export from the admin route: its loader is gated by
// requireClassroomTeachingTeam, which TEACHER passes. Grader changes and
// every other mutation on this page go through the shared
// /api/gitRepoAssignment resource route, gated on their own.
export { loader, default } from '../admin.$class.assignments_.$id/route';
