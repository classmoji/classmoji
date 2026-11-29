/**
 * System audit rows the tasks write themselves: changes a scheduled job or a
 * webhook's task made with no person in Classmoji acting (AGENTS.md, "Writing
 * audit rows"). Each row goes through `recordSystem`, after the change is
 * saved and only when this run made it; a failed write is logged as
 * `audit_miss` and never fails or retries the run.
 *
 * Rows a service writes for such a change (a push's submission, an issue
 * webhook's state or a deleted issue's submission, an installation change, a
 * member's accepted invite) are written by that service, which the task hands
 * its source.
 */
import { recordSystem } from '@classmoji/services/audit';

/** The most ids one list in a system row carries; the row also has the count. */
export const SYSTEM_AUDIT_IDS_MAX = 50;

/** The first `SYSTEM_AUDIT_IDS_MAX` of `ids`, deduplicated, in order. */
export function boundedIds(ids: Iterable<string>): string[] {
  return [...new Set(ids)].slice(0, SYSTEM_AUDIT_IDS_MAX);
}

/** What one classroom's part of a release run did, since its last row. */
interface ClassroomRelease {
  released: string[];
  repositories: string[];
  issueRuns: number;
  queuedToOpen: string[];
  openRuns: number;
  failures: number;
}

/**
 * What one release run did, per classroom, for its system rows
 * (ASSIGNMENT / UPDATE, `event: 'release'`; ids and counts only):
 *
 * - `released`: drafts this run's own write published, and the due drafts a
 *   repository's first release published inside its creation run;
 * - `repositories`: repositories whose creation this run ran and that
 *   reported repos created or the repository published;
 * - `queuedToOpen`: published assignments for which this run queued runs to
 *   open them in existing repos (`openRuns` of them);
 * - `issueRuns`: runs queued to add released drafts to student repos.
 *
 * `flush` writes a classroom's row as soon as its work in a phase of the run
 * is done (so a classroom with drafts and assignments to open gets one row
 * for each); `record` writes what an interrupted run left unwritten.
 */
export class ReleaseAudit {
  #byClassroom = new Map<string, ClassroomRelease>();

  #for(classroomId: string): ClassroomRelease {
    let entry = this.#byClassroom.get(classroomId);
    if (!entry) {
      entry = {
        released: [],
        repositories: [],
        issueRuns: 0,
        queuedToOpen: [],
        openRuns: 0,
        failures: 0,
      };
      this.#byClassroom.set(classroomId, entry);
    }
    return entry;
  }

  /** Runs this run queued to add a released draft to student repos. */
  issueRuns(classroomId: string, queuedRuns: number): void {
    this.#for(classroomId).issueRuns += queuedRuns;
  }

  /** A draft this run published (its write found it unpublished). */
  released(classroomId: string, assignmentId: string): void {
    this.#for(classroomId).released.push(assignmentId);
  }

  /**
   * A repository whose creation this run ran, with the due drafts its
   * creation run published.
   */
  repository(classroomId: string, repositoryId: string, publishedAssignmentIds: string[]): void {
    const entry = this.#for(classroomId);
    entry.repositories.push(repositoryId);
    entry.released.push(...publishedAssignmentIds);
  }

  /** A published assignment for which this run queued runs to open it in existing repos. */
  queuedToOpen(classroomId: string, assignmentId: string, queuedRuns: number): void {
    const entry = this.#for(classroomId);
    entry.queuedToOpen.push(assignmentId);
    entry.openRuns += queuedRuns;
  }

  /** A failure in this classroom (counted on its row when it has one). */
  failed(classroomId: string): void {
    this.#for(classroomId).failures += 1;
  }

  #row(source: string, classroomId: string, entry: ClassroomRelease) {
    if (
      entry.released.length === 0 &&
      entry.repositories.length === 0 &&
      entry.queuedToOpen.length === 0 &&
      entry.issueRuns === 0
    ) {
      return null;
    }
    return {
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
        issue_runs_queued: entry.issueRuns,
        queued_to_open_assignment_ids: boundedIds(entry.queuedToOpen),
        queued_to_open_count: new Set(entry.queuedToOpen).size,
        open_runs_queued: entry.openRuns,
        failures: entry.failures,
      },
    };
  }

  /** The rows this run still owes: classrooms with work not yet written. */
  rows(source: string) {
    return [...this.#byClassroom.entries()].flatMap(([classroomId, entry]) => {
      const row = this.#row(source, classroomId, entry);
      return row ? [row] : [];
    });
  }

  /** Write `classroomId`'s row now, if it owes one, and start it afresh (never throws). */
  async flush(source: string, classroomId: string): Promise<void> {
    const entry = this.#byClassroom.get(classroomId);
    if (!entry) return;
    this.#byClassroom.delete(classroomId);
    const row = this.#row(source, classroomId, entry);
    if (row) await recordSystem(row);
  }

  /** Write every row this run still owes (never throws for a failed write). */
  async record(source: string): Promise<void> {
    const rows = this.rows(source);
    this.#byClassroom.clear();
    for (const row of rows) await recordSystem(row);
  }
}
