// Re-export from the admin route, whose LOADER reads at the staff tier
// (requireClassroomStaff: OWNER or TEACHER) and builds the same read-only,
// classroom-wide view either way — same summary card, same tabs, same rows.
// It already picks the right prefix for each row's title link (`/admin` or
// `/teacher`) from the gate's own membership role, so nothing here needs to
// adjust for that.
//
// The `action` is deliberately NOT re-exported. This page renders no mutation
// UI of its own (assignment create/edit/delete lives on the Modules page,
// owner-only there too), and a route with no action export has no POST target
// at all under this prefix. Do not add one.
export { loader, default } from '../admin.$class.assignments/route';
