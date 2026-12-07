import { useMemo, useState } from 'react';
import { useFetcher, useNavigate, useParams } from 'react-router';
import { Button, Select } from 'antd';
import { IconPlus } from '@tabler/icons-react';
import { namedAction } from '~/utils/namedAction.server';
import { feedbackPlaceRefusal, titleToIdentifier } from '@classmoji/utils';

import { SearchInput } from '~/components';
import AssignmentsTable, {
  type AssignmentRowData,
} from '~/components/features/assignments/AssignmentsTable';
import AssignmentFormModal from '~/components/features/assignments/AssignmentFormModal';
import { ClassmojiService } from '@classmoji/services';
import { requireClassroomAdmin, assertClassroomMutationAllowed } from '~/utils/routeAuth.server';
import { auditActor } from '~/utils/auditActor.server';
import { addClassroomAuditLog } from '~/utils/helpers';
import {
  useOrphanedRepositoryPrompt,
  type OrphanedRepository,
} from '~/components/features/assignments/useOrphanedRepositoryPrompt';
import { gitTerms } from '~/utils/gitWeb';
import { loadQuizzesVisible, quizzesVisibleOrThrow } from '~/utils/classroomProFlag.server';
import { editMayRelease, openInExistingRepos } from '~/utils/assignmentRelease.server';
import type { Route } from './+types/route';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';
import { feedbackPlaceRefusalMessage } from '~/utils/submissionFeedback';

/** A `FeedbackPlaceError` from the assignment service, else null. */
const feedbackPlaceError = (error: unknown) =>
  (error as { name?: unknown } | null)?.name === 'FeedbackPlaceError'
    ? ((error as { reason: Parameters<typeof feedbackPlaceRefusalMessage>[0] }).reason ?? null)
    : null;

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const { class: classSlug } = params;

  const { classroom } = await requireClassroomAdmin(request, classSlug!, {
    resourceType: 'ASSIGNMENT',
    action: 'view_assignments',
  });

  const [assignments, modules, repositories, candidates, tags, quizzesVisible] = await Promise.all([
    ClassmojiService.assignment.listForClassroom(classroom.id),
    ClassmojiService.module.findByClassroomSlug(classSlug!),
    ClassmojiService.repository.findByClassroomSlug(classSlug!),
    ClassmojiService.module.getCandidateContent(classroom.id),
    ClassmojiService.organizationTag.findByClassroomId(classroom.id),
    loadQuizzesVisible(classroom.id),
  ]);

  // A classroom without quizzes shows no trace of them: its quiz assignments
  // never leave the loader. (A quiz's assignment is made in the quiz form, so
  // this page binds no quiz.)
  return {
    assignments: quizzesVisible ? assignments : assignments.filter(a => a.type !== 'QUIZ'),
    modules: modules.map(m => ({ id: m.id, title: m.title, slug: m.slug, position: m.position })),
    repositories: repositories.map(r => ({
      id: r.id,
      title: r.title,
      slug: r.slug,
      type: r.type,
      is_published: r.is_published,
    })),
    forms: candidates.forms,
    pages: candidates.pages,
    slides: candidates.slides,
    tags: tags.map(t => ({ id: t.id, name: t.name })),
    quizzesVisible,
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
] as const;
const CREATE_FIELDS = [
  ...FORM_FIELDS,
  'module_id',
  'type',
  'repository_id',
  'quiz_id',
  'form_id',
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

  const data = await request.json();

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
          // Team config comes from the assignment form; provisioning is
          // per-repository, so it has to land on the repository we create here.
          const isTeam = repository_type === 'GROUP';
          if (isTeam && team_formation_mode === 'INSTRUCTOR' && !tag_id) {
            return { error: `Pick the team tag whose teams each get a ${terms.repo}.` };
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
                team_formation_mode: team_formation_mode ?? 'INSTRUCTOR',
                max_team_size: max_team_size ?? null,
                tag_id: tag_id ?? null,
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
        console.error('[admin.assignments] Assignment create error:', error);
        return { error: 'Failed to create assignment. Please try again.' };
      }
    },
    async update() {
      try {
        const { id } = data;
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
      try {
        const target = await ClassmojiService.assignment.findByIdInClassroom(data.id, classroom.id);
        await ClassmojiService.assignment.deleteInClassroom(data.id, classroom.id);
        await addClassroomAuditLog({
          request,
          classroomId: classroom.id,
          userId,
          role: membership!.role,
          action: 'DELETE',
          resourceType: 'ASSIGNMENT',
          resourceId: data.id,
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
  const { assignments, modules, repositories, forms, pages, slides, tags, quizzesVisible } =
    loaderData;
  const { class: classSlug } = useParams();
  const navigate = useNavigate();
  const deleteFetcher = useFetcher<{
    success?: string;
    error?: string;
    orphanedRepository?: OrphanedRepository | null;
  }>();
  useOrphanedRepositoryPrompt(
    deleteFetcher.state === 'idle' ? deleteFetcher.data : undefined,
    classSlug
  );

  const [query, setQuery] = useState('');
  const [moduleFilter, setModuleFilter] = useState<string | undefined>();
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<AssignmentRowData | null>(null);

  const rows = assignments as unknown as AssignmentRowData[];

  const visible = useMemo(
    () =>
      rows.filter(
        a =>
          (!moduleFilter || a.module.id === moduleFilter) &&
          (!query.trim() || a.title.toLowerCase().includes(query.trim().toLowerCase()))
      ),
    [rows, moduleFilter, query]
  );

  // Non-extra-credit weight across the whole class. It need not be 100, but
  // instructors usually aim for it, so the total is shown with that cue.
  const weightTotal = rows
    .filter(a => !a.is_extra_credit && a.is_published)
    .reduce((sum, a) => sum + a.weight, 0);

  const boundFormIds = new Set(rows.map(a => a.form?.id).filter(Boolean) as string[]);

  const openNew = () => {
    setEditing(null);
    setModalOpen(true);
  };
  const openEdit = (a: AssignmentRowData) => {
    // A quiz's assignment is edited in the quiz form, with the quiz.
    if (a.type === 'QUIZ') {
      if (a.quiz) navigate(`/admin/${classSlug}/quizzes/form?quizId=${a.quiz.id}`);
      return;
    }
    setEditing(a);
    setModalOpen(true);
  };
  const remove = (a: AssignmentRowData) =>
    deleteFetcher.submit(JSON.stringify({ id: a.id }), {
      method: 'post',
      action: `/admin/${classSlug}/assignments?/delete`,
      encType: 'application/json',
    });

  return (
    <div className="min-h-full relative">
      <div className="flex flex-col gap-3 mt-2 mb-4 sm:flex-row sm:items-center sm:justify-between">
        <h1 className="text-base font-semibold text-gray-600 dark:text-gray-400">Assignments</h1>
        <div className="flex items-center gap-3">
          <SearchInput
            query={query}
            setQuery={setQuery}
            placeholder="Search by title"
            className="flex-1 min-w-0 sm:grow-0 sm:basis-56"
          />
          <Select
            allowClear
            placeholder="All modules"
            className="min-w-44"
            value={moduleFilter}
            onChange={setModuleFilter}
            options={modules.map(m => ({ value: m.id, label: m.title }))}
          />
          <Button type="primary" icon={<IconPlus size={16} />} onClick={openNew}>
            New assignment
          </Button>
        </div>
      </div>

      <div className="rounded-2xl bg-white dark:bg-neutral-900 ring-1 ring-stone-200 dark:ring-neutral-800 p-5 sm:p-6 min-h-[calc(100vh-10rem)]">
        <AssignmentsTable
          assignments={visible}
          classSlug={classSlug!}
          onEdit={openEdit}
          onDelete={remove}
          busy={deleteFetcher.state !== 'idle'}
          quizzesVisible={quizzesVisible}
        />
        {rows.length > 0 && (
          <div className="mt-4 flex items-center justify-end gap-2 text-sm text-ink-2">
            <span>Published weight total (excluding extra credit):</span>
            <span
              className={`font-semibold tabular-nums ${
                Math.round(weightTotal * 10) / 10 === 100 ? 'text-green-600' : 'text-amber-600'
              }`}
            >
              {Math.round(weightTotal * 10) / 10}%
            </span>
          </div>
        )}
      </div>

      <AssignmentFormModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        classSlug={classSlug!}
        modules={modules}
        repositories={repositories}
        forms={forms}
        pages={pages}
        slides={slides}
        boundFormIds={boundFormIds}
        assignment={editing}
        tags={tags}
      />
    </div>
  );
};

export default AdminAssignments;
