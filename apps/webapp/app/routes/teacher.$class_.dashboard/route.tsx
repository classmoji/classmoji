// Re-export from the admin route. Its loader gates on requireClassroomStaff
// (OWNER or TEACHER), so TEACHER passes it here and ASSISTANT does not —
// matching the same gate teacher.$class_.staff, teacher.$class_.students_.$login
// and teacher.$class_.grades already use for re-exporting similarly
// sensitive admin data under /teacher. Everything owner-only inside the
// loader/component (the install banner, the over-limit notice, the
// unpublished-assignments daybook card and summary clause) checks the
// gate's own role, unaffected by this re-export.
//
// No `action`: the source route has none.
export { loader, default } from '../admin.$class.dashboard/route';
