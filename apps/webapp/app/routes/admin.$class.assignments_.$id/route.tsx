import { Button, Dropdown, Tag, Tooltip } from 'antd';
import { gitContextFor, gitWeb, type ClassroomLike } from '~/utils/gitWeb';
import type { MenuProps } from 'antd';
import dayjs from 'dayjs';
import { IconChevronLeft, IconDotsVertical, IconEyeOff, IconRobot } from '@tabler/icons-react';
import { Link, Outlet, redirect, useLocation, useNavigate, useSearchParams } from 'react-router';
import { useMemo, useState } from 'react';

import { ClassmojiService } from '@classmoji/services';
import { SearchInput } from '~/components';
import AssignmentFormModal from '~/components/features/assignments/AssignmentFormModal';
import GradesReleasedControl, {
  pendingGradeRelease,
  type GradeReleaseChange,
} from '~/components/features/grading/GradesReleasedControl';
import { useAskMojiViewing } from '~/components/features/ask-moji/viewing';
import type { AssignmentRowData } from '~/components/features/assignments/AssignmentsTable';
import { useGlobalFetcher } from '~/hooks';
import { requireClassroomTeachingTeam } from '~/utils/routeAuth.server';
import { loadQuizzesVisible, quizzesVisibleOrThrow } from '~/utils/classroomProFlag.server';
import SubmissionsTable, {
  type SubmissionFilter,
  type SubmissionsRepo,
  matchesFilter,
} from './SubmissionsTable';
import type { Route } from './+types/route';
import { classroomForClient } from '~/utils/classroomForClient';
import { withContributions } from '~/utils/repoContributions.server';
import { recordView } from '~/utils/viewAudit.server';
import { recordMutationRefusal, recordRefusal } from '@classmoji/auth/refusal-audit';
import { canMutate } from '~/utils/mutationRefusal.server';
import { staffFeedbackView } from '~/utils/submissionFeedback';
import { navFromItem } from '~/utils/navFrom';
import { withPagesBackLink } from '~/utils/pagesBackLink';

/**
 * The assignment page: one REPO assignment, every student (or team) copy of
 * its repository once, with that assignment's submission, graders and grade.
 * Reached from the module card, the repositories list, the flat assignments
 * list and the gradebook. Served under /admin, /teacher and /assistant.
 *
 * Quiz and form assignments keep their own screens (attempts, responses); a
 * request for one of those redirects there, or 404s for a quiz in a classroom
 * whose quizzes are hidden, and for a form under /assistant, which has no
 * forms screen.
 */
export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const { class: classSlug, id } = params;

  const { classroom, userId, membership, impersonatedBy } = await requireClassroomTeachingTeam(
    request,
    classSlug!,
    { resourceType: 'ASSIGNMENT', action: 'view_assignment' }
  );

  const assignment = await ClassmojiService.assignment.findByIdInClassroom(id!, classroom.id);
  if (!assignment) throw new Response('Assignment not found', { status: 404 });

  const url = new URL(request.url);
  const rolePrefix = url.pathname.split('/')[1] || 'admin';
  // Whichever screen linked here (its link carries `?from=<section>`) — same
  // lookup the breadcrumb below uses, so a redirect out of this page (to the
  // quiz or form it actually manages) can still say where to go back to.
  const navFrom = navFromItem(url.search);
  const backLabel = navFrom?.label ?? 'Modules';
  const backTo = navFrom
    ? `/${rolePrefix}/${classSlug}${navFrom.link}`
    : `/${rolePrefix}/${classSlug}/modules`;
  if (assignment.type === 'QUIZ') {
    // Where quizzes are hidden, a quiz assignment answers as a missing one does.
    if (!(await quizzesVisibleOrThrow(classroom.id))) {
      throw new Response('Assignment not found', { status: 404 });
    }
    if (assignment.quiz) {
      // Forward `from` as-is: the quiz page is in this same app, so it reads
      // the search string with the same navFromItem lookup.
      throw redirect(`/${rolePrefix}/${classSlug}/quizzes/${assignment.quiz.id}${url.search}`);
    }
  }
  if (assignment.type === 'SUBMISSION') {
    // A hand-in is graded on its own screen, under the same prefix (and gate).
    throw redirect(`/${rolePrefix}/${classSlug}/handins/${assignment.id}${url.search}`);
  }
  if (assignment.type === 'FORM') {
    // Forms are managed under /admin and /teacher only (OWNER | TEACHER); there
    // is no /assistant forms route to send an assistant on to.
    if (rolePrefix === 'assistant') throw new Response('Assignment not found', { status: 404 });
    const slug = assignment.form?.slug ? `/${encodeURIComponent(assignment.form.slug)}` : '';
    // The forms screen lives in a separate app/origin, so it can't resolve
    // `from=<section>` itself — hand it the label and a (still-relative; the
    // forms splat route below makes it absolute) URL back instead.
    throw redirect(withPagesBackLink(`/${rolePrefix}/${classSlug}/forms${slug}`, backLabel, backTo));
  }
  if (!assignment.repository) throw new Response('Assignment has no repository', { status: 404 });

  const repositoryId = assignment.repository.id;
  const [gitRepos, autogradingTests, graderPool, emojiMappings, classroomSettings] =
    await Promise.all([
      // Removed students left out, as list_submissions does (#927).
      ClassmojiService.gitRepo.findByRepository(classSlug!, repositoryId, { onRosterOnly: true }),
      ClassmojiService.autogradingTest.findByRepositoryId(repositoryId),
      // The grader pool spans every staff role that can be flagged as a grader,
      // ASSISTANT and TEACHER, the same pair the RANDOM bulk assignment draws from.
      ClassmojiService.classroomMembership.findUsersByRoles(
        classroom.id,
        ['ASSISTANT', 'TEACHER'],
        { is_grader: true }
      ),
      ClassmojiService.emojiMapping.findByClassroomId(classroom.id),
      // Only this one number reaches the client — getClassroomSettingsForServer's
      // own result (secrets included) never does.
      ClassmojiService.classroom.getClassroomSettingsForServer(classroom.id),
    ]);
  const latePenaltyPointsPerHour = Number(classroomSettings?.late_penalty_points_per_hour ?? 0);
  const autogradingByRepo = await ClassmojiService.autogradingResult.findLatestByGitRepoIds(
    gitRepos.map(r => r.id)
  );

  // One row per student repo: the repo itself plus THIS assignment's
  // submission row (null until the assignment is released to that repo).
  // Team repos also carry who wrote what (the last contributions calculation).
  const { repos: withStats, contributors } = await withContributions({
    request,
    classroom,
    userId,
    role: membership?.role,
    repository: assignment.repository,
    repos: gitRepos,
  });
  const withSubmissions = withStats.map(({ assignments: rows, ...repo }) => ({
    ...repo,
    submission: rows.find(ra => ra.assignment_id === assignment.id) ?? null,
    autograding_result: autogradingByRepo.get(repo.id) ?? null,
  }));
  // The in-app feedback texts, only where feedback goes In Classmoji (a text
  // left from an earlier place is not read). The viewer's own submission
  // carries none until its grades are released. Covered by the page's VIEW row below.
  const feedbackReads =
    assignment.feedback_place === 'IN_APP'
      ? await ClassmojiService.submissionFeedback.findManyForStaff({
          classroomId: classroom.id,
          gitRepoAssignmentIds: withSubmissions.flatMap(r =>
            r.submission ? [r.submission.id] : []
          ),
          viewerId: userId,
        })
      : null;
  const repos = withSubmissions.map(repo => ({
    ...repo,
    staff_feedback: repo.submission
      ? staffFeedbackView(assignment.feedback_place, feedbackReads?.get(repo.submission.id))
      : null,
  }));

  // Every student's submission of this assignment (the MCP's list_submissions
  // row filtered by assignment_id).
  await recordView(
    request,
    { userId, classroom, membership },
    {
      resourceType: 'GIT_REPO_ASSIGNMENT',
      tool: 'web:assignment.submissions',
      data: { assignment_id: assignment.id, count: repos.length },
    }
  );

  // What the assignment modal needs to edit this assignment.
  const [allAssignments, modules, repositories, candidates, students, quizzesVisible, primaryPages] =
    await Promise.all([
      ClassmojiService.assignment.listForClassroom(classroom.id),
      ClassmojiService.module.findByClassroomSlug(classSlug!),
      ClassmojiService.repository.findByClassroomId(classroom.id),
      ClassmojiService.module.getCandidateContent(classroom.id),
      ClassmojiService.classroomMembership.findUsersByRoles(classroom.id, ['STUDENT']),
      loadQuizzesVisible(classroom.id),
      // Draft-inclusive, unlike the student instructions screen: an owner or
      // teacher editing a not-yet-published instructions page still needs to
      // reach it from here.
      ClassmojiService.page.findFirstLinkedByAssignmentIds([assignment.id], {
        classroomId: classroom.id,
      }),
    ]);
  const instructionsPage = primaryPages[assignment.id] ?? null;

  // The creator's own Student view: listed like any student, tagged in the table.
  const testStudentIds = new Set(students.filter(s => s.is_test_student).map(s => s.id));
  return {
    assignment,
    repos: repos.map(repo => ({
      ...repo,
      is_test_student: repo.student_id != null && testStudentIds.has(repo.student_id),
    })),
    contributors,
    // What the grader picker reads of each grader: id, login and name.
    assistants: graderPool
      .filter(({ is_grader }) => is_grader)
      .map(({ id, login, name }) => ({ id, login, name })),
    emojiMappings,
    latePenaltyPointsPerHour,
    classroom: classroomForClient(classroom),
    rolePrefix,
    // Feedback is written where the classroom takes changes, never while
    // viewing as someone (it is shown under its author's name).
    canWriteFeedback: canMutate(classroom, membership?.role) && !impersonatedBy,
    autogradingTestCount: autogradingTests.length,
    studentCount: students.length,
    modules: modules.map(m => ({ id: m.id, title: m.title })),
    repositories: repositories.map(r => ({
      id: r.id,
      title: r.title,
      slug: r.slug,
      type: r.type,
      is_published: r.is_published,
    })),
    // Where the classroom's quizzes are hidden no quiz leaves the loader. (The
    // modal binds no quiz: a quiz's assignment is made in the quiz form.)
    candidates: quizzesVisible ? candidates : { ...candidates, quizzes: [] },
    boundFormIds: allAssignments.map(a => a.form_id).filter(Boolean) as string[],
    instructionsPage,
  };
};

const FILTERS: Array<{ key: SubmissionFilter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'ungraded', label: 'Ungraded' },
  { key: 'late', label: 'Late' },
  { key: 'missing', label: 'Not submitted' },
];

const Stat = ({ label, value, tone }: { label: string; value: React.ReactNode; tone?: string }) => (
  <div className="rounded-2xl bg-panel ring-1 ring-line px-4 py-3 flex flex-col gap-0.5">
    <span className="text-xs font-medium text-ink-3">{label}</span>
    <span className={`text-xl font-bold tabular-nums ${tone ?? 'text-ink-1'}`}>{value}</span>
  </div>
);

const AssignmentPage = ({ loaderData, params }: Route.ComponentProps) => {
  const {
    assignment,
    repos,
    contributors,
    assistants,
    emojiMappings,
    latePenaltyPointsPerHour,
    classroom,
    rolePrefix,
    autogradingTestCount,
    studentCount,
    modules,
    repositories,
    candidates,
    boundFormIds,
    canWriteFeedback,
    instructionsPage,
  } = loaderData;
  const classSlug = classroom.slug;
  useAskMojiViewing({ kind: 'assignment', id: params.id, title: assignment.title });
  const web = gitWeb(gitContextFor(classroom as ClassroomLike));
  const terms = web.terms;
  const { fetcher, notify } = useGlobalFetcher();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  // The gradebook links here with ?q=<login> to land on one student's row.
  const [searchParams] = useSearchParams();
  const [query, setQuery] = useState(searchParams.get('q') ?? '');
  // `?edit=1` (the Edit issue link on the Repositories screen) opens the
  // editor straight away instead of asking for a second click here.
  const [editing, setEditing] = useState(searchParams.get('edit') === '1');
  const [filter, setFilter] = useState<SubmissionFilter>('all');

  const repository = assignment.repository!;
  const isIndividual = repository.type === 'INDIVIDUAL';
  const isAdmin = rolePrefix === 'admin';
  const canManage = isAdmin || rolePrefix === 'teacher';
  // Assistants have no page-editor route to land on, but they do have a
  // read-only reader (`assistant.$class_.pages_.$pageId`, re-exporting the
  // student route's reader, whose `canViewDrafts` already admits ASSISTANT):
  // they see the same "Instructions" fact, just linked to that instead.
  const canViewInstructions = canManage || rolePrefix === 'assistant';
  const gitOrgLogin = classroom.git_organization?.login;
  const rows = repos as unknown as SubmissionsRepo[];

  const stats = useMemo(() => {
    let submitted = 0;
    let late = 0;
    let graded = 0;
    let ungraded = 0;
    for (const repo of rows) {
      const s = repo.submission;
      if (!s) continue;
      const hasGrades = (s.grades?.length ?? 0) > 0;
      if (s.status === 'CLOSED') submitted += 1;
      if (s.is_late && !s.is_late_override) late += 1;
      if (hasGrades) graded += 1;
      // Waiting on a grader: submitted and not yet graded. An unsubmitted
      // row is not "ungraded", it is missing (its own tile and filter).
      if (s.status === 'CLOSED' && !hasGrades) ungraded += 1;
    }
    return { submitted, late, graded, ungraded };
  }, [rows]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter(repo => {
      if (!matchesFilter(repo, filter)) return false;
      if (!q) return true;
      const who = isIndividual
        ? `${repo.student?.name ?? ''} ${repo.student?.login ?? ''}`
        : (repo.team?.name ?? '');
      return `${who} ${repo.name}`.toLowerCase().includes(q);
    });
  }, [rows, filter, query, isIndividual]);

  // Independent of the search box, like the stat tiles above.
  const filterCounts = useMemo(() => {
    const counts = {} as Record<SubmissionFilter, number>;
    for (const f of FILTERS) {
      counts[f.key] = rows.filter(repo => matchesFilter(repo, f.key)).length;
    }
    return counts;
  }, [rows]);

  // Scope the loading state to the autograde request (the fetcher is shared).
  const isAutograding =
    fetcher!.state !== 'idle' && (fetcher!.formAction ?? '').includes('/autograde');

  const postApi = (name: string, body: Record<string, unknown>) =>
    fetcher!.submit(JSON.stringify(body), {
      action: `/api/gitRepoAssignment/${classSlug}?/${name}`,
      method: 'post',
      encType: 'application/json',
    });

  const inFlight = pendingGradeRelease(fetcher);
  const pendingRelease = inFlight?.assignmentId === assignment.id ? inFlight : null;

  const handleGradeRelease = ({ released, emailStudents }: GradeReleaseChange) =>
    postApi('updateGradeRelease', {
      assignment_id: assignment.id,
      grades_released: released,
      email_students: emailStudents,
    });

  const handleAutograde = () => {
    notify('AUTOGRADE_GIT_REPO_ASSIGNMENT', 'Provisioning autograding…');
    postApi('autograde', { repositoryId: repository.id, classroomSlug: classSlug });
  };

  const moreItems: MenuProps['items'] = [
    {
      key: 'autograde',
      label: isAutograding ? 'Provisioning autograding…' : 'Autograde',
      icon: <IconRobot size={15} />,
      disabled: !autogradingTestCount || isAutograding,
    },
    // Repository management (editing its config, pushing template updates to
    // student repos): owner only, like the /admin/repos screens themselves —
    // a teacher can't browse those screens even if they could reach this menu.
    ...(isAdmin
      ? [
          { type: 'divider' as const },
          { key: 'edit-repo', label: `Edit ${terms.repo}` },
          { key: 'update-repos', label: `Update student ${terms.repos}` },
        ]
      : []),
    // Team repos: who wrote what. Owner only, like the actions they call.
    ...(isAdmin && !isIndividual
      ? [
          { type: 'divider' as const },
          { key: 'contributions', label: 'Calculate contributions' },
          {
            key: 'export-commits',
            label: (
              // A plain download: the route answers with the file.
              <a
                href={`/admin/${classSlug}/repos/${encodeURIComponent(repository.title)}/contributions-csv`}
                download
              >
                Export commits (CSV)
              </a>
            ),
          },
        ]
      : []),
  ];
  // The same action the Repositories list posts to (its gate is the owner's).
  const handleCalculateContributions = () => {
    notify('CALCULATE_REPO_CONTRIBUTIONS', 'Calculating contributions…');
    fetcher!.submit(JSON.stringify({ assignment_id: repository.id }), {
      action: `/admin/${classSlug}/repos?/calculateContributions`,
      method: 'post',
      encType: 'application/json',
    });
  };
  const onMoreClick: MenuProps['onClick'] = ({ key }) => {
    if (key === 'autograde') handleAutograde();
    if (key === 'contributions') handleCalculateContributions();
    if (key === 'edit-repo')
      navigate(`/admin/${classSlug}/repos/form?title=${encodeURIComponent(repository.title)}`);
    if (key === 'update-repos') navigate(`/admin/${classSlug}/repos/update?id=${repository.id}`);
  };

  const due = assignment.student_deadline
    ? dayjs(assignment.student_deadline).format('ddd MMM D, h:mm A')
    : null;
  const gradingDue = assignment.grader_deadline
    ? dayjs(assignment.grader_deadline).format('ddd MMM D, h:mm A')
    : null;

  // This page is reached from several screens (the module card, Repositories,
  // Calendar, the flat Assignments list, Grading); the breadcrumb leads back
  // to whichever one linked here (its link carries `?from=<section>`, read
  // the same way the sidebar reads it to light up that section instead of
  // Assignments), Modules by default where none did.
  const navFrom = navFromItem(searchParams.toString());
  const backTo = navFrom
    ? `/${rolePrefix}/${classSlug}${navFrom.link}`
    : `/${rolePrefix}/${classSlug}/modules`;
  const backLabel = navFrom?.label ?? 'Modules';

  return (
    <div className="min-h-full relative">
      {/* Breadcrumb */}
      <nav
        aria-label="Breadcrumb"
        className="flex items-center gap-2 mt-2 mb-3 text-sm text-ink-2 flex-wrap"
      >
        <button
          type="button"
          onClick={() => navigate(backTo)}
          className="hover:text-ink-1"
          aria-label={`Back to ${backLabel.toLowerCase()}`}
        >
          <IconChevronLeft size={18} />
        </button>
        <Link to={backTo} className="hover:text-ink-1">
          {backLabel}
        </Link>
        <span className="text-ink-3">/</span>
        {/* Only the module this assignment is reached FROM is worth a crumb:
            show it when navFrom is unset (Modules is this page's own default)
            or explicitly 'modules', never when it names another section. */}
        {(!navFrom || navFrom.section === 'modules') && (
          <>
            <span className="truncate max-w-[16rem]">{assignment.module.title}</span>
            <span className="text-ink-3">/</span>
          </>
        )}
        <span className="font-semibold text-ink-1">{assignment.title}</span>
        <Tag color={assignment.is_published ? 'green' : 'orange'} className="m-0 ml-1 font-medium">
          {assignment.is_published ? 'Published' : 'Draft'}
        </Tag>
      </nav>

      {/* Header: facts on the left, controls on the right */}
      <div className="flex items-start justify-between gap-4 mb-4 flex-wrap">
        <div className="flex flex-col gap-1.5 min-w-0">
          <h1 className="text-2xl font-bold text-ink-1 truncate">{assignment.title}</h1>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-ink-3">
            <span>
              Repo ·{' '}
              <span className="text-ink-1 font-medium">
                {assignment.submission_mode === 'REPO' ? 'push' : terms.issue}
              </span>
            </span>
            <span>
              {terms.Repo}{' '}
              <a
                href={web.template(repository.template)}
                target="_blank"
                rel="noreferrer"
                className="text-ink-1 font-medium hover:underline underline-offset-2"
              >
                {repository.title}
              </a>
            </span>
            {canViewInstructions && (
              <span className="inline-flex items-center gap-1">
                Instructions{' '}
                {instructionsPage ? (
                  <>
                    <Link
                      to={`/${rolePrefix}/${classSlug}/pages/${instructionsPage.id}?assignmentId=${assignment.id}${navFrom ? `&from=${navFrom.section}` : ''}`}
                      className="text-ink-1 font-medium hover:underline underline-offset-2"
                    >
                      {instructionsPage.title}
                    </Link>
                    {instructionsPage.is_draft && (
                      <Tooltip title="Draft — not visible to students yet">
                        <IconEyeOff size={14} className="text-ink-4 shrink-0" />
                      </Tooltip>
                    )}
                  </>
                ) : (
                  <span className="text-ink-1 font-medium">No instructions yet</span>
                )}
              </span>
            )}
            <span>
              Due <span className="text-ink-1 font-medium">{due ?? 'No deadline'}</span>
            </span>
            <span>
              Grading due{' '}
              <span className="text-ink-1 font-medium">{gradingDue ?? 'No deadline'}</span>
            </span>
            <span>
              Weight <span className="text-ink-1 font-medium">{assignment.weight}%</span>
              {assignment.is_extra_credit && (
                <Tag color="green" variant="filled" className="text-xs m-0 ml-1">
                  EC
                </Tag>
              )}
            </span>
            {
              <span>
                Autograding{' '}
                <span
                  className={`font-medium ${autogradingTestCount ? 'text-green-700 dark:text-green-400' : 'text-ink-1'}`}
                >
                  {autogradingTestCount ? 'on' : 'off'}
                </span>
              </span>
            }
            <span>
              {isIndividual ? 'Student' : 'Team'} {web.isGitLab ? 'projects' : 'repos'}{' '}
              <span className="text-ink-1 font-medium">
                {rows.length}
                {isIndividual ? ` of ${studentCount}` : ''}
              </span>
            </span>
          </div>
        </div>

        {canManage && (
          <div className="flex items-center gap-2 flex-wrap">
            <GradesReleasedControl
              released={assignment.grades_released}
              pendingReleased={pendingRelease?.released ?? null}
              onChange={handleGradeRelease}
            />
            <Button
              onClick={() => navigate(`${pathname.replace(/\/$/, '')}/assign-graders`)}
              disabled={assistants.length === 0}
            >
              Assign graders
            </Button>
            <Button type="primary" onClick={() => setEditing(true)}>
              Edit assignment
            </Button>
            <Dropdown
              trigger={['click']}
              placement="bottomRight"
              menu={{ items: moreItems, onClick: onMoreClick }}
            >
              <Button aria-label="More actions" icon={<IconDotsVertical size={16} />} />
            </Dropdown>
          </div>
        )}
      </div>

      {/* Tiles */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
        <Stat
          label="Submitted"
          value={
            <>
              {stats.submitted}{' '}
              <span className="text-sm font-medium text-ink-3">of {rows.length}</span>
            </>
          }
        />
        <Stat label="Late" value={stats.late} tone={stats.late ? 'text-amber-600' : undefined} />
        <Stat
          label="Graded"
          value={
            <>
              {stats.graded}{' '}
              <span className="text-sm font-medium text-ink-3">of {rows.length}</span>
            </>
          }
        />
        <Stat label="Ungraded" value={stats.ungraded} />
      </div>

      {/* Toolbar */}
      <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
        <div
          role="tablist"
          aria-label="Filter submissions"
          className="flex gap-1 p-1 rounded-lg bg-stone-100 dark:bg-neutral-800"
        >
          {FILTERS.map(f => (
            <button
              key={f.key}
              type="button"
              role="tab"
              aria-selected={filter === f.key}
              onClick={() => setFilter(f.key)}
              className={`h-7 px-2.5 rounded-md text-xs font-medium transition-colors ${
                filter === f.key
                  ? 'bg-white dark:bg-neutral-900 text-ink-1 ring-1 ring-line'
                  : 'text-ink-2 hover:text-ink-1'
              }`}
            >
              {f.label}
              <span className="ml-1.5 tabular-nums text-gray-400 dark:text-gray-500">
                {filterCounts[f.key]}
              </span>
            </button>
          ))}
        </div>
        <SearchInput
          query={query}
          setQuery={setQuery}
          placeholder={isIndividual ? 'Search students' : 'Search teams'}
          // antd's width:100% rule ties a Tailwind width class at the same
          // specificity; the inline `width` prop always wins.
          className=""
          width="18rem"
        />
      </div>

      <div className="rounded-2xl bg-panel ring-1 ring-line p-2 sm:p-3 overflow-x-auto">
        <SubmissionsTable
          autogradingEnabled={autogradingTestCount > 0}
          repositoryType={repository.type}
          assignment={assignment as unknown as AssignmentRowData}
          repos={visible}
          assistants={assistants as Parameters<typeof SubmissionsTable>[0]['assistants']}
          emojiMappings={emojiMappings as Record<string, unknown>}
          latePenaltyPointsPerHour={latePenaltyPointsPerHour}
          org={gitOrgLogin ?? ''}
          contributors={contributors}
          canManageGraders={canManage}
          canDeleteSubmissions={canManage}
          canWriteFeedback={canWriteFeedback}
          total={rows.length}
        />
      </div>

      <AssignmentFormModal
        open={editing}
        onClose={() => setEditing(false)}
        classSlug={classSlug}
        modules={modules}
        repositories={repositories}
        forms={candidates.forms}
        pages={candidates.pages}
        slides={candidates.slides}
        boundFormIds={new Set(boundFormIds)}
        assignment={assignment as unknown as AssignmentRowData}
      />

      <Outlet />
    </div>
  );
};

export default AssignmentPage;
