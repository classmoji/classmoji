/**
 * System audit rows the tasks write themselves: changes a scheduled job or a
 * webhook's task made with no person in Classmoji acting (AGENTS.md, "Writing
 * audit rows"). Each row goes through `recordSystem`, after the change is
 * saved and only when this run made it; a failed write is logged as
 * `audit_miss` and never fails or retries the run.
 *
 * Rows a service writes for such a change (a push's submission, an issue
 * webhook's state, an installation change, a member's accepted invite) are
 * written by that service, which the task hands its source.
 */
import { recordSystem } from '@classmoji/services/audit';
import { auditLabel, auditSender } from '@classmoji/services/audit-label';

/** The most ids one list in a system row carries; the row also has the count. */
export const SYSTEM_AUDIT_IDS_MAX = 50;

/** The most grades a deleted submission's row lists. */
export const DELETED_GRADES_MAX = 20;

/** The longest grade code a row records (an emoji shortcode or `score-N`). */
const GRADE_CODE_MAX = 40;

/** The first `SYSTEM_AUDIT_IDS_MAX` of `ids`, deduplicated, in order. */
export function boundedIds(ids: Iterable<string>): string[] {
  return [...new Set(ids)].slice(0, SYSTEM_AUDIT_IDS_MAX);
}

/** The submission a deleted issue removed, as the deleting task loaded it. */
export interface DeletedSubmission {
  id: string;
  assignment_id: string;
  git_repo_id: string;
  status?: string | null;
  closed_at?: Date | string | null;
  grades?: Array<{ emoji?: unknown; grader_id?: unknown }> | null;
  assignment?: { repository?: { classroom_id?: string | null } | null } | null;
}

/**
 * The data of a deleted submission's row: which submission went, its state,
 * and a snapshot of the grades the delete removed with it (each grade's code
 * and grader id, at most `DELETED_GRADES_MAX`, and their count). Never a
 * person's name, a comment or anything else from the row.
 */
export function submissionDeletedAuditData(row: DeletedSubmission, sender?: unknown) {
  const grades = (row.grades ?? []).map(grade => ({
    emoji: typeof grade.emoji === 'string' ? auditLabel(grade.emoji, GRADE_CODE_MAX) : null,
    grader_id: typeof grade.grader_id === 'string' ? grade.grader_id : null,
  }));
  const closedAt =
    row.closed_at instanceof Date
      ? row.closed_at.toISOString()
      : typeof row.closed_at === 'string'
        ? row.closed_at
        : null;
  const login = auditSender(sender);
  return {
    event: 'issue_deleted',
    git_repo_id: row.git_repo_id,
    assignment_id: row.assignment_id,
    status: row.status ?? null,
    closed_at: closedAt,
    grades: grades.slice(0, DELETED_GRADES_MAX),
    grades_count: grades.length,
    ...(login ? { sender: login } : {}),
  };
}

/** What one classroom's part of a release run did. */
interface ClassroomRelease {
  released: string[];
  repositories: string[];
  opened: string[];
  queuedRuns: number;
  failures: number;
}

/**
 * What one release run did, per classroom, for its system rows: the
 * assignments it published, the repositories whose creation it ran, the
 * published assignments it opened in existing repos, and how many runs it
 * queued. `record` writes one row per classroom in which the run released
 * something (ASSIGNMENT / UPDATE, `event: 'release'`; ids and counts only).
 */
export class ReleaseAudit {
  #byClassroom = new Map<string, ClassroomRelease>();

  #for(classroomId: string): ClassroomRelease {
    let entry = this.#byClassroom.get(classroomId);
    if (!entry) {
      entry = { released: [], repositories: [], opened: [], queuedRuns: 0, failures: 0 };
      this.#byClassroom.set(classroomId, entry);
    }
    return entry;
  }

  /** An assignment this run published, with the issue runs it queued for it. */
  released(classroomId: string, assignmentId: string, queuedRuns: number): void {
    const entry = this.#for(classroomId);
    entry.released.push(assignmentId);
    entry.queuedRuns += queuedRuns;
  }

  /** A repository whose student repos this run created (and so published). */
  repository(classroomId: string, repositoryId: string): void {
    this.#for(classroomId).repositories.push(repositoryId);
  }

  /** A published assignment this run put into existing repos. */
  opened(classroomId: string, assignmentId: string, queuedRuns: number): void {
    const entry = this.#for(classroomId);
    entry.opened.push(assignmentId);
    entry.queuedRuns += queuedRuns;
  }

  /** A failure in this classroom (counted on its row when it has one). */
  failed(classroomId: string): void {
    this.#for(classroomId).failures += 1;
  }

  /** The rows this run owes: classrooms in which it released something. */
  rows(source: string) {
    return [...this.#byClassroom.entries()]
      .filter(
        ([, entry]) =>
          entry.released.length > 0 || entry.repositories.length > 0 || entry.opened.length > 0
      )
      .map(([classroomId, entry]) => ({
        classroomId,
        action: 'UPDATE' as const,
        resourceType: 'ASSIGNMENT' as const,
        resourceId: null,
        source,
        data: {
          event: 'release',
          released_assignment_ids: boundedIds(entry.released),
          released_count: new Set(entry.released).size,
          repository_ids: boundedIds(entry.repositories),
          repositories_count: new Set(entry.repositories).size,
          opened_assignment_ids: boundedIds(entry.opened),
          opened_count: new Set(entry.opened).size,
          queued_runs: entry.queuedRuns,
          failures: entry.failures,
        },
      }));
  }

  /** Write this run's rows (never throws for a failed write). */
  async record(source: string): Promise<void> {
    for (const row of this.rows(source)) await recordSystem(row);
  }
}
