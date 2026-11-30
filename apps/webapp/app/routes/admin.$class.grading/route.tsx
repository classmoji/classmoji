// Re-export from the assistant route: the loader is gated by
// requireClassroomTeachingTeam, which OWNER passes.
//
// No `action`: the source route has none.
export { loader, default } from '../assistant.$class_.grading/route';
