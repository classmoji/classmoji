/**
 * The team picker's label for each student: their name, or their login when
 * they have none. Two students the picker would show alike (a MOOC holds many
 * a "Sam Lee") are told apart by what each has: their login, else their email
 * (the picker is the owner's, who reads emails on the Students page), else the
 * start of their user id (a learner an LMS launch enrolled with neither).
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
  return new Map(
    students.map(student => {
      const label = base(student);
      if ((seen.get(label.toLowerCase()) ?? 0) < 2) return [student.id, label];
      const tell = student.login || student.email || `id ${student.id.slice(0, 8)}`;
      return [student.id, `${label} (${tell})`];
    })
  );
};
