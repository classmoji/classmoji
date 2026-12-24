// Re-export from the admin route: Gradebook → LMS. Its loader and action are
// both OWNER+TEACHER (requireClassroomStaff, then the accepted roles' rule
// `rosterViewer`), so this prefix serves exactly the roles they admit. The
// OWNER-only parts (LMS emails, drop proposals) are decided in the payload.
export { loader, action, default } from '../admin.$class.grades_.lms/route';
