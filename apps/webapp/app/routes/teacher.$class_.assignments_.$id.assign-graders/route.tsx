// Re-export from the admin route, whose loader and action are gated by
// requireClassroomStaff (OWNER or TEACHER): bulk grader assignment is a
// teaching-team mutation, not an owner-only one, so both are re-exported here.
export { loader, action, default } from '../admin.$class.assignments_.$id.assign-graders/route';
