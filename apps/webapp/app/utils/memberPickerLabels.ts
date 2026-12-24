/**
 * A student picker's label for each student (the team picker, Gradebook →
 * LMS): their name, or their login when they have none. Two students the
 * picker would show alike (a MOOC holds many a "Sam Lee") are told apart by
 * what each has: their login, else their email as the caller hands it (only to
 * the owner, who reads emails on the Students page), else the start of their
 * user id (a learner an LMS launch enrolled with neither, or two whose tells
 * are alike).
 */
export const memberPickerLabels = (
  students: Array<{
    id: string;
    name?: string | null;
    login?: string | null;
    email?: string | null;
  }>
): Map<string, string> => {
  const base = (s: (typeof students)[number]) => s.name?.trim() || s.login || 'Unnamed student';
  const seen = new Map<string, number>();
  for (const student of students) {
    const key = base(student).toLowerCase();
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const idTell = (student: (typeof students)[number]) => `id ${student.id.slice(0, 8)}`;
  const tellOf = (student: (typeof students)[number]) =>
    student.login || student.email || idTell(student);
  // A tell two same-named students share (masked addresses can) is no tell.
  const tells = new Map<string, number>();
  for (const student of students) {
    if ((seen.get(base(student).toLowerCase()) ?? 0) < 2) continue;
    const key = `${base(student).toLowerCase()}\n${tellOf(student)}`;
    tells.set(key, (tells.get(key) ?? 0) + 1);
  }
  return new Map(
    students.map(student => {
      const label = base(student);
      if ((seen.get(label.toLowerCase()) ?? 0) < 2) return [student.id, label];
      const tell = tellOf(student);
      const shared = (tells.get(`${label.toLowerCase()}\n${tell}`) ?? 0) > 1;
      return [student.id, `${label} (${shared ? idTell(student) : tell})`];
    })
  );
};
