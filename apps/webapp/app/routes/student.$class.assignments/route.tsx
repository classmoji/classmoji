import { Suspense } from 'react';
import { gitContextFor } from '~/utils/gitWeb';
import { Await, useSearchParams } from 'react-router';
import { Skeleton } from 'antd';
import { namedAction } from '~/utils/namedAction.server';
import PageTitle from '~/components/ui/display/PageTitle';
import {
  ClassmojiService,
  type LinkedMaterial,
  type StudentCourseworkRow,
} from '@classmoji/services';
import type { Route } from './+types/route';
import { assertClassroomAccess, assertClassroomMutationAllowed } from '~/utils/helpers';
import { auditActor } from '~/utils/auditActor.server';
import { loadQuizzesVisible } from '~/utils/classroomProFlag.server';
import { courseworkMaterials } from '~/utils/courseworkMaterials.server';
import ProgressStatsRow, { type BucketCounts, type NextDue } from './ProgressStatsRow';
import AssignmentsTabsCard, {
  type AssignmentRow,
} from '~/components/features/assignments/AssignmentsTabsCard';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';
import { isLaunchOnlyUser } from '@classmoji/services/launch-only';
import { withRepoAccess } from '~/utils/repoAccess';

interface AssignmentsData {
  counts: BucketCounts;
  /** The soonest-due, not-yet-done assignment, or none (studentCoursework.upNext). */
  nextDue: NextDue | null;
  /** Every row, each with the published pages and decks linked to its assignment. */
  rows: AssignmentRow[];
  balance: number;
}

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const classSlug = params.class!;

  const { userId, classroom } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
    resourceType: 'STUDENT_ASSIGNMENTS',
    attemptedAction: 'view_assignments',
  });

  const gitOrgLogin = classroom.git_organization?.login ?? null;

  const dataPromise = (async (): Promise<AssignmentsData> => {
    const context = { classroomId: classroom.id, userId };
    const [courseworkRead, balance, launchOnly] = await Promise.all([
      // Every assignment the student can see, every type. Where quizzes are
      // hidden (not Pro, or switched off) no quiz row is built. The quiz answer
      // and the assignment listing are read together. A failed read is logged
      // and degrades to an empty list rather than failing the deferred render
      // (a failed quiz or form read alone already leaves the other rows).
      Promise.all([
        loadQuizzesVisible(classroom.id),
        ClassmojiService.studentCoursework.listPublishedAssignments(classroom.id),
      ])
        .then(([quizzesVisible, assignments]) =>
          ClassmojiService.studentCoursework.listForStudent({
            classroomId: classroom.id,
            classroomSlug: classSlug,
            userId,
            quizzesVisible,
            gitOrgLogin,
            git: gitContextFor(classroom),
            assignments,
            // Also what has not opened yet ("Opens Tue 2:00 PM") and what is
            // released but not in the student's repo yet, so this page and
            // the Modules page list the same work.
            includeUnopened: true,
          })
        )
        .catch((error): StudentCourseworkRow[] => {
          console.error('[student assignments] coursework read failed', context, error);
          return [];
        }),
      ClassmojiService.token.getBalance(classroom.id, userId).catch(() => 0),
      // An account an LMS launch made has no Github or Gitlab login yet.
      isLaunchOnlyUser(userId).catch(() => false),
    ]);
    // Its repository assignments say only that they need one.
    const coursework = withRepoAccess(courseworkRead, launchOnly);

    // The pages and decks linked to each row's assignment, read for the rows
    // just built here and nothing else. Published ones only, whoever is
    // looking: staff opening this page see what their students see, drafts
    // left out (the Modules page is where staff see those). A failed read is
    // logged and leaves the rows without them.
    // None for a scheduled row: until it opens it shows its title and dates
    // only. None for a row that needs a git account: it says only that.
    const opened = coursework.filter(row => row.status !== 'SCHEDULED' && !row.needsGitAccount);
    const materials = opened.length
      ? await ClassmojiService.studentCoursework
          .linkedMaterials(
            classroom.id,
            opened.map(row => row.assignmentId)
          )
          .catch((error): Map<string, LinkedMaterial[]> => {
            console.error('[student assignments] linked materials failed', context, error);
            return new Map();
          })
      : new Map<string, LinkedMaterial[]>();
    // The soonest-due, not-yet-done assignment, same pick and order as the
    // dashboard's "Up next" card — before `score` is stripped below, since
    // upNext only reads `tracked`/`done`/`action`/`deadline`/`title`. Picked
    // from the rows as read, so a repository assignment still owed by a
    // learner with no git account counts, as it does in Up next.
    const [nextDueRow] = ClassmojiService.studentCoursework.upNext(courseworkRead, 1);
    const nextDue: NextDue | null = nextDueRow
      ? { title: nextDueRow.title, deadline: nextDueRow.deadline }
      : null;

    // A quiz row's raw percentage (`score`) stays on the server: the page
    // shows its emoji (`scoreEmoji`), never a number (E1).
    const rows: AssignmentRow[] = coursework.map(({ score: _score, ...row }) => ({
      ...row,
      materials: row.needsGitAccount
        ? []
        : courseworkMaterials(materials.get(row.assignmentId), classSlug),
    }));

    // An untracked row (a PUBLIC form, open or closed) is neither owed nor
    // done by this student, so it does not count toward their progress.
    const completed = rows.filter(r => r.tracked && r.done).length;
    const current = rows.filter(r => r.tracked && !r.done).length;
    // Still-owed work due in the next 7 days — forward-looking, so it isn't
    // just "current" restated (same count the owner/teacher row's own "Due
    // this week" widget reads, for consistency across the two views).
    const now = Date.now();
    const weekFromNow = now + 7 * 24 * 60 * 60 * 1000;
    const dueThisWeek = rows.filter(r => {
      if (!r.tracked || r.done || !r.deadline) return false;
      const due = new Date(r.deadline).getTime();
      return due >= now && due <= weekFromNow;
    }).length;
    const counts: BucketCounts = { completed, current, total: completed + current, dueThisWeek };

    return {
      counts,
      nextDue,
      rows,
      balance,
    };
  })();

  return { data: dataPromise };
};

const StudentAssignments = ({ loaderData }: Route.ComponentProps) => {
  const { data } = loaderData;
  // `?assignment=<id>`: where a notification's link lands.
  const [searchParams] = useSearchParams();
  const focusAssignmentId = searchParams.get('assignment');

  return (
    <div className="min-h-full">
      <PageTitle className="mt-2 mb-4">Assignments</PageTitle>

      <Suspense fallback={<Skeleton active paragraph={{ rows: 6 }} />}>
        <Await resolve={data} errorElement={null}>
          {(d: AssignmentsData) => (
            <div className="flex flex-col gap-5">
              <ProgressStatsRow counts={d.counts} nextDue={d.nextDue} balance={d.balance} />
              <AssignmentsTabsCard
                rows={d.rows}
                balance={d.balance}
                focusAssignmentId={focusAssignmentId}
                showGraders={false}
              />
            </div>
          )}
        </Await>
      </Suspense>
    </div>
  );
};

/** The most hours one purchase buys; the same cap the MCP extension_purchase tool has. */
export const MAX_EXTENSION_HOURS = 1000;

/** A non-empty string id from the body, or null. */
const idFrom = (value: unknown): string | null =>
  typeof value === 'string' && value ? value : null;

export const action = async ({ request, params }: Route.ActionArgs) => {
  const data = await request.json();
  const classSlug = params.class!;

  return namedAction(request, {
    async purchaseExtensionHours() {
      // What the hours are bought on: a repo submission or a quiz assignment,
      // exactly one of the two.
      const gitRepoAssignmentId = idFrom(data.git_repo_assignment_id);
      const assignmentId = idFrom(data.assignment_id);
      const metadata = {
        // Recorded by the gate as a number, or null for anything else.
        hours_requested:
          typeof data.hours_purchased === 'number' && Number.isFinite(data.hours_purchased)
            ? data.hours_purchased
            : null,
        ...(gitRepoAssignmentId ? { git_repo_assignment_id: gitRepoAssignmentId } : {}),
        ...(assignmentId ? { assignment_id: assignmentId } : {}),
      };

      const checkBody = (classroomId: string) => {
        const hours = data.hours_purchased;
        if (
          typeof hours !== 'number' ||
          !Number.isInteger(hours) ||
          hours <= 0 ||
          hours > MAX_EXTENSION_HOURS
        ) {
          throw new Error(
            `Invalid hours: Must be a positive whole number, at most ${MAX_EXTENSION_HOURS}.`
          );
        }
        if (Boolean(gitRepoAssignmentId) === Boolean(assignmentId)) {
          throw new Error('Name one repository assignment or one quiz assignment.');
        }
        if (idFrom(data.classroom_id) !== classroomId) {
          throw new Error('Invalid classroom ID.');
        }
        return hours;
      };

      // Price and eligibility are recomputed server-side in the service: the
      // client never sends a price, and every gate (a price is set, a
      // deadline, no late override on a repo, the submission or quiz is the
      // student's to extend) is re-enforced there so it cannot be bypassed by
      // posting a crafted request body.

      if (assignmentId && !gitRepoAssignmentId) {
        // A quiz: students buy hours for themselves only. The payer is the
        // signed-in student (their STUDENT membership); a body naming anyone
        // else is refused by the gate (and audited) and again below.
        const claimed = data.student_id;
        if (claimed !== undefined && claimed !== null && !idFrom(claimed)) {
          throw new Error('Invalid student ID.');
        }
        const gate = await assertClassroomAccess({
          request,
          classroomSlug: classSlug,
          allowedRoles: ['STUDENT'],
          resourceType: 'TOKEN_PURCHASE',
          attemptedAction: 'purchase_extension_hours',
          metadata,
          ...(idFrom(claimed) ? { resourceOwnerId: claimed, requireOwnership: true } : {}),
        });
        const { userId, classroom, membership } = gate;
        if (idFrom(claimed) && claimed !== userId) {
          throw new Response('Forbidden', { status: 403 });
        }
        await recordMutationRefusal(
          request,
          { userId, classroom, role: membership?.role },
          'web:student.assignments'
        );
        assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });
        const hours = checkBody(classroom.id);

        // The service records the purchase for the person the gate admitted.
        await ClassmojiService.token.purchaseQuizExtensionHours({
          classroomId: classroom.id,
          studentId: userId,
          assignmentId,
          hours,
          actor: await auditActor(request, gate, 'web:assignments.purchase_extension'),
        });
      } else {
        // A repo submission: the student themselves, or staff on their behalf.
        const studentId = idFrom(data.student_id);
        if (!studentId) {
          throw new Error('Invalid student ID.');
        }
        const gate = await assertClassroomAccess({
          request,
          classroomSlug: classSlug,
          allowedRoles: ['OWNER', 'TEACHER'],
          resourceType: 'TOKEN_PURCHASE',
          attemptedAction: 'purchase_extension_hours',
          metadata,
          resourceOwnerId: studentId,
          selfAccessRoles: ['STUDENT'],
        });
        const { classroom, membership } = gate;
        await recordMutationRefusal(
          request,
          { userId: gate.userId, classroom, role: membership?.role },
          'web:student.assignments'
        );
        assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });
        const hours = checkBody(classroom.id);

        // The service records the purchase for the person the gate admitted.
        await ClassmojiService.token.purchaseExtensionHours({
          classroomId: classroom.id,
          studentId,
          gitRepoAssignmentId: gitRepoAssignmentId!,
          hours,
          actor: await auditActor(request, gate, 'web:assignments.purchase_extension'),
        });
      }
      return {
        action: 'PURCHASE_EXTENSION_HOURS',
        success: 'Successfully purchased hour(s).',
      };
    },
  });
};

export default StudentAssignments;
