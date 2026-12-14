// The one-student report by user id (`students/id/:userId`), the path every
// staff link opens: a learner an LMS launch enrolled has no git login for
// `students/:login`. Same module, same gate (requireClassroomStaff: OWNER,
// TEACHER), same audit rows; it reads `params.userId`.
export { loader, action, default } from '../admin.$class.students_.$login/route';
