import { useMemo, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router';
import TableActionButtons from '~/components/ui/buttons/TableActionButtons';
import RowActionButton from '~/components/ui/buttons/RowActionButton';
import { IconLoader2, IconSend } from '@tabler/icons-react';
import { useGitWeb } from '~/hooks/useGitWeb';
import { namedAction } from '~/utils/namedAction.server';
import {
  feedbackPlaceRefusal,
  studentsWithoutGit,
  STUDENTS_WITHOUT_GIT_REFUSAL,
  studentsWithoutGitRefusal,
  openToStudents,
  titleToIdentifier,
} from '@classmoji/utils';

import { ClassmojiService, type CourseworkType } from '@classmoji/services';
import { assignmentCreateIdsRefusal, isScopedId } from '@classmoji/services/scoped-id';
import {
  requireClassroomAdmin,
  requireClassroomStaff,
  assertClassroomMutationAllowed,
} from '~/utils/routeAuth.server';
import { auditActor } from '~/utils/auditActor.server';
import { addClassroomAuditLog } from '~/utils/helpers';
import { gitTerms } from '~/utils/gitWeb';
import { loadQuizzesVisible, quizzesVisibleOrThrow } from '~/utils/classroomProFlag.server';
import { editMayRelease, openInExistingRepos } from '~/utils/assignmentRelease.server';
import { ButtonNew, RequireRole, PageTitle } from '~/components';
import AssignmentFormModal from '~/components/features/assignments/AssignmentFormModal';
import type { AssignmentRowData } from '~/components/features/assignments/AssignmentsTable';
import AssignmentsStatsRow from '~/components/features/assignments/AssignmentsStatsRow';
import AssignmentsTabsCard, {
  type AssignmentRow,
} from '~/components/features/assignments/AssignmentsTabsCard';
import { useRepositoryActions } from '~/components/features/repositories/useRepositoryActions';
import type { Route } from './+types/route';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';
import { feedbackPlaceRefusalMessage } from '~/utils/submissionFeedback';
import { withNavFrom } from '~/utils/navFrom';

/** A `FeedbackPlaceError` from the assignment service, else null. */
const feedbackPlaceError = (error: unknown) =>
  (error as { name?: unknown } | null)?.name === 'FeedbackPlaceError'
    ? ((error as { reason: Parameters<typeof feedbackPlaceRefusalMessage>[0] }).reason ?? null)
    : null;

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const { class: classSlug } = params;

  // OWNER and TEACHER share the exact same view here: the gate admits both
  // (requireClassroomStaff), and the only difference between them is which
  // URL prefix got them here, read below for the title links.
  const { classroom, membership } = await requireClassroomStaff(request, classSlug!, {
    resourceType: 'ASSIGNMENT',
    action: 'view_assignments',
  });
  const rolePrefix = membership!.role === 'OWNER' ? 'admin' : 'teacher';

  const now = new Date();
  const [quizzesVisible, every, modules, repositories, candidates, tags] = await Promise.all([
    loadQuizzesVisible(classroom.id),
    // Every assignment, draft and published alike: unlike the student page
    // (and the loader this replaced), an owner/teacher overview tracks what
    // is not live yet too, by its own lifecycle (Draft / Scheduled /
    // Published), never by a student's submission or grade.
    ClassmojiService.assignment.listForClassroom(classroom.id),
    // For the "New assignment" drawer's module picker, same lightweight read
    // the quiz form uses — every module, not just ones with a row already.
    ClassmojiService.module.findByClassroomSlug(classSlug!),
    ClassmojiService.repository.findByClassroomId(classroom.id),
    ClassmojiService.module.getCandidateContent(classroom.id),
    ClassmojiService.organizationTag.findByClassroomId(classroom.id),
  ]);

  // A classroom without quizzes shows no trace of them, same as the student
  // page (a quiz's assignment is made in the quiz form, so this page binds
  // no quiz).
  const visible = quizzesVisible ? every : every.filter(a => a.type !== 'QUIZ');

  // The owner's classroom-wide view: every assignment's own lifecycle
  // (Draft / Scheduled / Published) and whether ITS grades are released —
  // never any one student's submission, grade or balance. Those fields keep
  // the same "nothing to show" default the service uses for a row with no
  // per-student state (studentCoursework.service.ts's unopenedRow/NO_LATE_FIELDS).
  const rows: AssignmentRow[] = visible.map(a => {
    const deadline = a.student_deadline ? new Date(a.student_deadline).toISOString() : null;
    // A draft never opened, so it has no deadline to be overdue on, and
    // never carries a grades-released reading (the question doesn't apply
    // until it is published).
    const open = a.is_published && openToStudents(a, now, { quizzesVisible });
    const done = open && deadline !== null && new Date(deadline).getTime() <= now.getTime();
    // Past its deadline: CLOSED, the same status (and label) a done QUIZ or
    // FORM row reads for a student, for parity between the two views.
    const status = !a.is_published ? 'DRAFT' : !open ? 'SCHEDULED' : done ? 'CLOSED' : 'PUBLISHED';
    return {
      assignmentId: a.id,
      type: a.type as CourseworkType,
      title: a.title,
      module: { id: a.module.id, title: a.module.title },
      isExtraCredit: a.is_extra_credit,
      deadline,
      status,
      ...(status === 'SCHEDULED' && {
        opensAt: a.release_at ? new Date(a.release_at).toISOString() : null,
      }),
      tracked: open,
      // No one student's submission to be done or not: a row past its
      // deadline reads as "done" only so it lands in the Completed tab
      // (AssignmentsTabsCard's completedLabel/completedEmptyCopy props read
      // "Closed" for this page, same as the status above).
      done,
      gradesReleasedState: !a.is_published ? null : a.grades_released ? 'RELEASED' : 'HIDDEN',
      // REPO only: what the Sync action in the Actions column acts on.
      repositoryId: a.type === 'REPO' ? (a.repository_id ?? null) : null,
      // REPO only: this assignment's own repository type, for the Type column.
      repositoryType: a.type === 'REPO' ? ((a.repository?.type ?? null) as 'INDIVIDUAL' | 'GROUP' | null) : null,
      teamFormationMode: a.type === 'REPO' ? (a.repository?.team_formation_mode ?? null) : null,
      scoredAt: null,
      numLateHours: 0,
      isLateOverride: false,
      tokensPerHour: 0,
      extensionHours: 0,
      submittedAt: null,
      missing: false,
      suggestedExtensionHours: 0,
      extend: null,
      attemptsUsed: null,
      maxAttempts: null,
      // Unlike the student page (which links to where *you* do the work),
      // the title links to this assignment's own admin/grading page — under
      // the viewer's own prefix, since a TEACHER can't browse /admin. `from`
      // tells that page's breadcrumb to lead back here, not to Modules (its
      // default: it's reached from several other screens too).
      href: withNavFrom(`/${rolePrefix}/${classSlug}/assignments/${a.id}`, 'assignments'),
      external: false,
      action: null,
    };
  });

  // "Due this week": open work students still owe, soonest deadlines first —
  // a heads-up for staff on what's coming, never a reading of how any
  // submission is going (that's the Grading tab's "Late" stat, which looks
  // backward at deadlines already missed).
  const weekFromNow = now.getTime() + 7 * 24 * 60 * 60 * 1000;
  const dueThisWeek = rows.filter(r => {
    if (r.status !== 'PUBLISHED' || !r.deadline) return false;
    const due = new Date(r.deadline).getTime();
    return due >= now.getTime() && due <= weekFromNow;
  }).length;
  // Closed (past its deadline) but still Hidden: this assignment's own
  // release toggle, not any one student's grade or submission (that's the
  // Grading tab's job) — an action-prompting count of what's sitting ungraded
  // in the open, not a progress percentage.
  const needsGradesReleased = rows.filter(
    r => r.status === 'CLOSED' && r.gradesReleasedState === 'HIDDEN'
  ).length;

  return {
    counts: {
      open: rows.filter(r => r.status === 'PUBLISHED').length,
      needsGradesReleased,
      scheduled: rows.filter(r => r.status === 'SCHEDULED').length,
      dueThisWeek,
    },
    rows,
    // The raw rows (not the display projection above), so Edit can open the
    // same AssignmentFormModal drawer in place for a REPO/FORM assignment
    // instead of navigating away first (a quiz's own form has no such
    // drawer, so its Edit still navigates — see the component below).
    assignments: visible as unknown as AssignmentRowData[],
    // For the "New assignment" drawer (owner only): the same shape ModuleCard
    // feeds AssignmentFormModal, but with no module preset, so it shows the
    // module picker.
    modules: modules.map(m => ({ id: m.id, title: m.title })),
    repositories: repositories.map(r => ({
      id: r.id,
      title: r.title,
      slug: r.slug,
      type: r.type,
      is_published: r.is_published,
    })),
    pages: candidates.pages,
    slides: candidates.slides,
    forms: candidates.forms,
    tags: tags.map(t => ({ id: t.id, name: t.name })),
    // A form binds to at most one assignment in the classroom.
    boundFormIds: every.map(a => a.form_id).filter(Boolean) as string[],
  };
};

/** A published repository with no assignments left, or null. */
const findOrphanedRepository = async (repositoryId: string, classroomId: string) => {
  const repository = await ClassmojiService.repository.findById(repositoryId);
  if (!repository || repository.classroom_id !== classroomId) return null;
  if (!repository.is_published || repository.assignments.length > 0) return null;
  return { id: repository.id, title: repository.title };
};

/**
 * The assignment fields each action writes: what the assignment form sends
 * (AssignmentFormModal), plus `is_published`. Anything else in the body is
 * left out, so grades are released only through the "Grades released"
 * control (`api.gitRepoAssignment` updateGradeRelease) or MCP
 * assignment_update, and a quiz's close date only through the quiz.
 */
const FORM_FIELDS = [
  'title',
  'weight',
  'is_extra_credit',
  'is_published',
  'description',
  'student_deadline',
  'grader_deadline',
  'release_at',
  'tokens_per_hour',
  'submission_mode',
  'feedback_place',
  'page_ids',
  'slide_ids',
  'instructions_page_id',
] as const;
const CREATE_FIELDS = [
  ...FORM_FIELDS,
  'module_id',
  'type',
  'repository_id',
  'quiz_id',
  'form_id',
  'team_tag_id',
] as const;
const UPDATE_FIELDS = FORM_FIELDS;

const pickFields = (
  body: Record<string, unknown>,
  fields: readonly string[]
): Record<string, unknown> =>
  Object.fromEntries(fields.filter(field => body[field] !== undefined).map(f => [f, body[f]]));

export const action = async ({ params, request }: Route.ActionArgs) => {
  const { class: classSlug } = params;

  const gate = await requireClassroomAdmin(request, classSlug!, {
    resourceType: 'ASSIGNMENT',
    action: 'manage_assignments',
  });
  const { classroom, membership, userId } = gate;
  await recordMutationRefusal(
    request,
    { userId, classroom, role: membership?.role },
    'web:admin.assignments'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });
  const terms = gitTerms(classroom.git_organization?.provider === 'GITLAB');

  // A null body reads as an empty one; any other non-object has none of these
  // fields.
  const data = (await request.json()) ?? {};

  return namedAction(request, {
    // Tags are made where they are needed. A name that exists simply hands
    // back that tag instead of erroring; the tag service records a new one.
    async createTag() {
      const name = typeof data.name === 'string' ? data.name.trim() : '';
      if (!name) return { error: 'Enter a tag name.' };
      try {
        const { tag } = await ClassmojiService.organizationTag.findOrCreate(
          classroom.id,
          name,
          await auditActor(request, gate, 'web:assignments.create_tag')
        );
        return { tag: { id: tag.id, name: tag.name } };
      } catch (error: unknown) {
        console.error('[admin.assignments] Tag create error:', error);
        return { error: 'Could not create the tag. Try again.' };
      }
    },
    async create() {
      try {
        const { template, repo_name, repository_type, team_formation_mode, max_team_size, tag_id } =
          data;
        const assignmentData = pickFields(data, CREATE_FIELDS);
        // A quiz and its assignment are made together in the quiz form; the
        // service refuses a QUIZ assignment on its own too. Type is fixed at
        // creation, so update needs no matching check.
        if (assignmentData.type === 'QUIZ') {
          return { error: 'Add a quiz from the quiz form.' };
        }
        // An id that is not a string is refused before a repository is made
        // below; the service checks the same rule again.
        if (assignmentCreateIdsRefusal(assignmentData)) {
          return { error: 'Failed to create assignment. Please try again.' };
        }
        // A team assignment names one of this classroom's team tags (the
        // service checks the same rule again).
        if (assignmentData.team_tag_id != null) {
          if (
            assignmentData.type !== 'SUBMISSION' ||
            !(await ClassmojiService.organizationTag.isClassroomTag(
              assignmentData.team_tag_id,
              classroom.id
            ))
          ) {
            return { error: 'Please choose a team tag from this classroom.' };
          }
        }
        // A feedback place the assignment cannot have is refused before
        // anything is made: a template or repository created below would
        // otherwise be left without its assignment. The service checks the
        // same rule again (with the same mode default).
        if (assignmentData.feedback_place !== undefined) {
          const reason = feedbackPlaceRefusal({
            type: String(assignmentData.type ?? ''),
            submissionMode: (assignmentData.submission_mode as string | undefined) ?? 'ISSUE',
            place: assignmentData.feedback_place,
          });
          if (reason) return { error: feedbackPlaceRefusalMessage(reason, terms) };
        }
        // A REPO assignment may bring its own repository: created here from
        // the template, named after the assignment, so each student's copy is
        // `<title-slug>-<login>` (or `-<team>` for a team assignment).
        // Published later from the Repositories page.
        // No repositories where students need no git account: say so, rather than fail
        // trying to make a template on a git host it does not have.
        if (assignmentData.type === 'REPO' && studentsWithoutGit(classroom)) {
          return { error: STUDENTS_WITHOUT_GIT_REFUSAL };
        }
        if (assignmentData.type === 'REPO' && !assignmentData.repository_id) {
          const title = String(assignmentData.title ?? '').trim();
          // The repository is named separately from the assignment: the form
          // seeds it from the title but the instructor can name it anything.
          const repoTitle = String(repo_name ?? '').trim() || title;
          const slug = titleToIdentifier(repoTitle);
          if (!slug) return { error: `Enter a name the ${terms.repo} can be created under.` };
          const existing = await ClassmojiService.repository.findByClassroomAndTitle(
            classroom.id,
            repoTitle
          );
          if (existing) {
            return {
              error: `A ${terms.repo} named "${repoTitle}" already exists. Pick it under "Existing ${terms.repo}", or use another name.`,
            };
          }
          // Team config comes from the assignment form; provisioning is
          // per-repository, so it has to land on the repository we create here.
          // The tag is checked before the blank template is made: instructor-
          // assigned teams (the default mode) need one, and it must be one of
          // this classroom's tags (the repository service checks again at the
          // write).
          const isTeam = repository_type === 'GROUP';
          const teamMode = team_formation_mode ?? 'INSTRUCTOR';
          const tagId = isTeam && tag_id ? tag_id : null;
          if (isTeam && teamMode === 'INSTRUCTOR' && !tagId) {
            return { error: `Pick the team tag whose teams each get a ${terms.repo}.` };
          }
          if (
            tagId !== null &&
            !(await ClassmojiService.organizationTag.isClassroomTag(tagId, classroom.id))
          ) {
            return { error: 'Please choose a team tag from this classroom.' };
          }
          // No template picked: make a blank one in the classroom's own org
          // rather than refusing or reaching for a shared default. It is the
          // instructor's to fill in before the assignment is published.
          let templateRef = typeof template === 'string' ? template.trim() : '';
          if (!templateRef) {
            if (!classroom.git_organization) {
              return {
                error:
                  'This classroom has no Github organization or Gitlab group to create a template in.',
              };
            }
            try {
              const blank = await ClassmojiService.templateImport.createBlankTemplateRepository({
                gitOrganization: classroom.git_organization,
                slug,
                assignmentTitle: repoTitle,
                classroomName: classroom.name,
              });
              templateRef = blank.fullName;
            } catch (error: unknown) {
              console.error('[admin.assignments] Blank template creation failed:', error);
              return {
                error: `Could not create a blank template ${terms.repo} in ${classroom.git_organization.login}. Pick a template ${terms.repo} instead.`,
              };
            }
          }
          // The repository service records the repository it made; the
          // assignment's own row below names it (repository_id).
          const { repository } = await ClassmojiService.repository.create(
            {
              title: repoTitle,
              template: templateRef,
              type: isTeam ? 'GROUP' : 'INDIVIDUAL',
              classroom_id: classroom.id,
              ...(isTeam && {
                team_formation_mode: teamMode,
                max_team_size: max_team_size ?? null,
                tag_id: tagId,
              }),
            },
            await auditActor(request, gate, 'web:assignments.create')
          );
          assignmentData.repository_id = repository.id;
        }
        // The service checks the values; this only keeps out fields the form
        // never sends.
        const created = await ClassmojiService.assignment.createInClassroom(
          classroom.id,
          assignmentData as unknown as Parameters<
            typeof ClassmojiService.assignment.createInClassroom
          >[1]
        );
        // Created published into a published repository: put it into the
        // student repos that already exist, as the module card's Publish does.
        const release =
          created.type === 'REPO' && created.is_published
            ? await openInExistingRepos(classroom.id, created.id, terms.repos)
            : null;
        await addClassroomAuditLog({
          request,
          classroomId: classroom.id,
          userId,
          role: membership!.role,
          action: 'CREATE',
          resourceType: 'ASSIGNMENT',
          resourceId: created.id,
          metadata: {
            tool: 'web:assignments.create',
            title: created.title,
            repository_id: created.repository_id ?? null,
            ...(created.team_tag_id ? { team_tag_id: created.team_tag_id } : {}),
            ...(created.type === 'REPO' ? { feedback_place: created.feedback_place } : {}),
            ...(release ? { opened_in_repos: release.queued } : {}),
          },
        });
        return {
          success: `Assignment "${created.title}" created`,
          ...(release?.note ? { info: release.note } : {}),
        };
      } catch (error: unknown) {
        const placeRefusal = feedbackPlaceError(error);
        if (placeRefusal) return { error: feedbackPlaceRefusalMessage(placeRefusal, terms) };
        const noGitRefusal = studentsWithoutGitRefusal(error);
        if (noGitRefusal) return { error: noGitRefusal };
        console.error('[admin.assignments] Assignment create error:', error);
        return { error: 'Failed to create assignment. Please try again.' };
      }
    },
    async update() {
      // A JSON body can carry any value here; an assignment id is a string.
      const id: unknown = data?.id;
      if (!isScopedId(id)) return { error: 'Assignment not found.' };
      try {
        const updates = pickFields(data, UPDATE_FIELDS);
        // A quiz's assignment is written only where the classroom shows
        // quizzes; elsewhere this page lists none, so there is none to write.
        const target = await ClassmojiService.assignment.findByIdInClassroom(id, classroom.id);
        if (target?.type === 'QUIZ' && !(await quizzesVisibleOrThrow(classroom.id))) {
          return { error: 'Failed to update assignment. Please try again.' };
        }
        const updated = await ClassmojiService.assignment.updateInClassroom(
          id,
          classroom.id,
          updates
        );
        // Published, or its release date moved: put it into the student repos
        // that already exist (a no-op until it is released and its repository
        // is published).
        const release =
          target && editMayRelease(target, updates)
            ? await openInExistingRepos(classroom.id, updated.id, terms.repos)
            : null;
        await addClassroomAuditLog({
          request,
          classroomId: classroom.id,
          userId,
          role: membership!.role,
          action: 'UPDATE',
          resourceType: 'ASSIGNMENT',
          resourceId: updated.id,
          metadata: {
            tool: 'web:assignments.update',
            // A mode moved to push takes an Issue place back to In Classmoji
            // in the same write, whether or not a place was sent.
            fields:
              updated.feedbackPlaceReset && !('feedback_place' in updates)
                ? [...Object.keys(updates), 'feedback_place']
                : Object.keys(updates),
            ...(release ? { opened_in_repos: release.queued } : {}),
          },
        });
        return {
          success: `Assignment "${updated.title}" updated`,
          ...(release?.note ? { info: release.note } : {}),
        };
      } catch (error: unknown) {
        const placeRefusal = feedbackPlaceError(error);
        if (placeRefusal) return { error: feedbackPlaceRefusalMessage(placeRefusal, terms) };
        console.error('[admin.assignments] Assignment update error:', error);
        return { error: 'Failed to update assignment. Please try again.' };
      }
    },
    async delete() {
      const id: unknown = data?.id;
      if (!isScopedId(id)) return { error: 'Assignment not found.' };
      try {
        const target = await ClassmojiService.assignment.findByIdInClassroom(id, classroom.id);
        await ClassmojiService.assignment.deleteInClassroom(id, classroom.id);
        await addClassroomAuditLog({
          request,
          classroomId: classroom.id,
          userId,
          role: membership!.role,
          action: 'DELETE',
          resourceType: 'ASSIGNMENT',
          resourceId: id,
          metadata: {
            tool: 'web:assignments.delete',
            title: target?.title ?? null,
            repository_id: target?.repository_id ?? null,
          },
        });
        // The last assignment gone from a published repository leaves students
        // a repository with nothing to hand in. Say so, so the page can offer
        // to unpublish it (useOrphanedRepositoryPrompt).
        const orphanedRepository = target?.repository_id
          ? await findOrphanedRepository(target.repository_id, classroom.id)
          : null;
        return {
          success: 'Assignment deleted',
          ...(orphanedRepository ? { orphanedRepository } : {}),
        };
      } catch (error: unknown) {
        // A quiz's assignment goes with the quiz; the refusal says what to do.
        if ((error as { name?: unknown } | null)?.name === 'QuizAssignmentError') {
          return { error: (error as Error).message };
        }
        console.error('[admin.assignments] Assignment delete error:', error);
        return { error: 'Failed to delete assignment. Please try again.' };
      }
    },
  });
};

const AdminAssignments = ({ loaderData }: Route.ComponentProps) => {
  const {
    counts,
    rows,
    assignments,
    modules,
    repositories,
    pages,
    slides,
    forms,
    tags,
    boundFormIds,
  } = loaderData;
  const { class: classSlug } = useParams();
  const [formOpen, setFormOpen] = useState(false);
  const [editingAssignment, setEditingAssignment] = useState<AssignmentRowData | null>(null);
  const formSet = useMemo(() => new Set(boundFormIds), [boundFormIds]);

  const navigate = useNavigate();
  // Edit opens the same AssignmentFormModal drawer in place — the raw row
  // from the loader, not the display projection — for a REPO/FORM
  // assignment; a quiz has no such drawer (it's edited in the quiz form), so
  // its Edit still navigates to the per-assignment page, which redirects
  // there. Both Edit and Publish are owner-only: the modal always posts to
  // this route's own action (requireClassroomAdmin), and the teacher
  // re-export carries no action at all — so a non-owner's submit would be
  // refused server-side either way, but gating the affordance itself keeps
  // this page's "no mutation UI" promise true for teachers and assistants.
  const rolePrefix = useLocation().pathname.split('/')[1] || 'admin';
  const isOwner = rolePrefix === 'admin';
  const { confirmPublishAssignment, pending } = useRepositoryActions(
    `/${rolePrefix}/${classSlug}/repos`
  );
  const web = useGitWeb();

  return (
    <div className="min-h-full">
      <div className="flex items-center justify-between gap-3 mt-2 mb-4">
        <PageTitle>Assignments</PageTitle>
        <RequireRole roles={['OWNER']}>
          <ButtonNew action={() => setFormOpen(true)}>New assignment</ButtonNew>
        </RequireRole>
      </div>

      <div className="flex flex-col gap-5">
        <AssignmentsStatsRow counts={counts} />
        <AssignmentsTabsCard
          rows={rows}
          balance={0}
          initialTab="all"
          tabOrder={['all', 'draft', 'scheduled', 'current', 'completed']}
          currentLabel="Open"
          completedLabel="Closed"
          completedEmptyCopy="Nothing closed yet."
          gradeColumnLabel="Grades"
          showGraders={false}
          showActions
          narrowDue
          renderRowAction={row => {
            const editAssignment = () => {
              const found = assignments.find(a => a.id === row.assignmentId && a.type !== 'QUIZ');
              if (found) {
                setEditingAssignment(found);
                return;
              }
              navigate(
                withNavFrom(
                  `/${rolePrefix}/${classSlug}/assignments/${row.assignmentId}?edit=1`,
                  'assignments'
                )
              );
            };
            if (pending && (pending.id === row.assignmentId || pending.id === row.repositoryId)) {
              return (
                <span className="inline-flex items-center gap-1.5 text-sm text-ink-3">
                  <IconLoader2 size={14} className="animate-spin" />
                  {pending.label}
                </span>
              );
            }
            // Sync (pushing updated repo content) acts on the repository,
            // not the assignment, and lives only on the Repositories page
            // now — nothing to offer here once published.
            const needsRepo =
              row.type === 'REPO' && row.repositoryId
                ? !(repositories.find(r => r.id === row.repositoryId)?.is_published ?? false)
                : false;
            const isDraft = row.status === 'DRAFT';
            return (
              <TableActionButtons onEdit={isOwner ? editAssignment : undefined}>
                {isOwner && (isDraft || needsRepo) && (
                  <RowActionButton
                    icon={IconSend}
                    label={isDraft ? 'Publish' : `Create ${web.isGitLab ? 'projects' : 'repos'}`}
                    onClick={() =>
                      confirmPublishAssignment(row.assignmentId, {
                        needsRepo,
                        assignmentPublished: !isDraft,
                        kind: row.type,
                        opensAt: row.opensAt,
                      })
                    }
                  />
                )}
              </TableActionButtons>
            );
          }}
        />
      </div>

      <AssignmentFormModal
        open={formOpen}
        onClose={() => setFormOpen(false)}
        classSlug={classSlug!}
        modules={modules}
        repositories={repositories}
        forms={forms}
        pages={pages}
        slides={slides}
        boundFormIds={formSet}
        assignment={null}
        tags={tags}
      />

      <AssignmentFormModal
        open={editingAssignment !== null}
        onClose={() => setEditingAssignment(null)}
        classSlug={classSlug!}
        modules={modules}
        repositories={repositories}
        forms={forms}
        pages={pages}
        slides={slides}
        boundFormIds={formSet}
        assignment={editingAssignment}
        tags={tags}
      />
    </div>
  );
};

export default AdminAssignments;
