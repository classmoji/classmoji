import { useState } from 'react';
import { useGitContext } from '~/hooks/useGitWeb';
import { useLocation } from 'react-router';
import { Button, Panel } from '@classmoji/ui-components';
import type { Route } from './+types/route';
import { ClassmojiService } from '@classmoji/services';
import { assignmentNeedsGitAccount, isReleased, resolveRepoAssignmentHref } from '@classmoji/utils';
import { withNavFrom } from '~/utils/navFrom';
import PageTitle from '~/components/ui/display/PageTitle';
import { CourseworkStatusPill, opensLabel } from '~/components/features/assignments/CourseworkTags';
import { assertClassroomAccess } from '~/utils/helpers';
import { isLaunchOnlyUser } from '@classmoji/services/launch-only';
import { NEEDS_GIT_ACCOUNT_MESSAGE } from '~/utils/repoAccess';
import { loadQuizzesVisible } from '~/utils/classroomProFlag.server';
import type { ModuleTreeNode } from '~/components/features/modules/ReadOnlyModulesTree';
import StudentModuleCard from '~/components/features/modules/StudentModuleCard';
import SearchInput from '~/components/ui/inputs/SearchInput';
import { normalizeModuleQuery, searchModule } from '~/components/features/modules/moduleSearch';
import {
  buildAssignmentLeaf,
  resourceLeaves,
  type AnyRepoAssignment,
  type StudentTreeCtx,
} from '~/components/features/modules/studentTree';

// `isStaff` MUST be this route's own flag, derived from the membership its gate
// returned — never a prefix sniff or a client-supplied value. It is the single
// thing standing between a student and another student's unpublished work here:
// it is what `listForClassroom` filters on (published modules, items and
// assignments, and a REPO assignment only once its repository is published),
// and repoDraftPolicy.test.ts pins that the flag flips with the role.

type ListedModule = Awaited<ReturnType<typeof ClassmojiService.module.listForClassroom>>[number];
type RepoSubmission = Awaited<
  ReturnType<typeof ClassmojiService.helper.findAllAssignmentsForStudent>
>[number];

const docView = (doc: { id: string; title: string; is_draft: boolean }) => ({
  id: doc.id,
  title: doc.title,
  is_draft: doc.is_draft,
});

/**
 * One module as this page renders it (the card, its assignment rows and its
 * content leaves), field by field: the service returns whole rows, and only
 * these fields leave the loader. Pages and decks attached to an assignment
 * are listed for students only once published, as on every student surface.
 */
const moduleView = (
  m: ListedModule,
  isStaff: boolean,
  /** The assignments already in the viewer's own (or their team's) repo. */
  inViewersRepo: ReadonlySet<string>,
  now: Date,
  /** The viewer has no git account (an LMS launch made it): a REPO row says only that. */
  needsGitAccount = false
) => ({
  id: m.id,
  title: m.title,
  description: m.description,
  is_published: m.is_published,
  assignments: m.assignments.map(a => {
    // A student's view of an assignment that has not reached them yet, the
    // same two states the Assignments page shows. Scheduled: its release date
    // is ahead (a REPO one already in their repo is simply open) — staff see
    // the full row instead, since Modules (unlike Assignments) is where they
    // preview a scheduled or draft row's content before it opens. Preparing: a
    // released REPO assignment not in this viewer's repo yet — computed the
    // same way for everyone, staff included, because it only asks whether
    // THIS viewer's own repo exists yet, the same question
    // studentCoursework.service.ts's PREPARING row asks with no staff
    // exception; it protects nothing a staff view needs to keep hidden.
    const inRepo = a.type === 'REPO' && inViewersRepo.has(a.id);
    const released = isReleased(a.release_at, now);
    const opensAt = !isStaff && !released && !inRepo ? a.release_at : null;
    const preparing = a.type === 'REPO' && released && !inRepo;
    // Until it opens a scheduled assignment is its title and dates, no more:
    // no quiz or form to open, no attached page or deck.
    const scheduled = opensAt !== null;
    // A REPO row for a viewer with no git account: its title and dates, and
    // that it needs one. No setup state, no attached page or deck.
    const needsGit = assignmentNeedsGitAccount(a.type, needsGitAccount);
    return {
      id: a.id,
      type: a.type,
      title: a.title,
      is_published: a.is_published,
      grades_released: a.grades_released,
      student_deadline: a.student_deadline,
      opens_at: opensAt,
      preparing: preparing && !needsGit,
      needs_git_account: needsGit,
      // A quiz takes no new attempt from its assignment's close date on.
      closes_at: a.closes_at,
      repository_id: a.repository_id,
      repository: a.repository ? { id: a.repository.id, type: a.repository.type } : null,
      quiz: a.quiz && !scheduled ? { id: a.quiz.id } : null,
      form:
        a.form && !scheduled ? { id: a.form.id, slug: a.form.slug, status: a.form.status } : null,
      pages:
        scheduled || needsGit
          ? []
          : (a.pages ?? []).flatMap(link =>
              link.page && (isStaff || !link.page.is_draft) ? [{ page: docView(link.page) }] : []
            ),
      slides:
        scheduled || needsGit
          ? []
          : (a.slides ?? []).flatMap(link =>
              link.slide && (isStaff || !link.slide.is_draft)
                ? [{ slide: docView(link.slide) }]
                : []
            ),
    };
  }),
  items: m.items.map(item => ({
    id: item.id,
    item_type: item.item_type,
    page: item.page ? docView(item.page) : null,
    slide: item.slide ? docView(item.slide) : null,
    form: item.form
      ? {
          id: item.form.id,
          title: item.form.title,
          slug: item.form.slug,
          status: item.form.status,
          access: item.form.access,
          closes_at: item.form.closes_at,
        }
      : null,
  })),
});

/** The viewer's submission as the assignment row reads it; grades once released. */
const submissionView = (ra: RepoSubmission) => ({
  status: ra.status,
  provider_issue_number: ra.provider_issue_number,
  git_repo: {
    name: ra.git_repo?.name,
    classroom: {
      git_organization: { login: ra.git_repo?.classroom?.git_organization?.login ?? null },
    },
  },
  grades: ra.assignment?.grades_released
    ? (ra.grades ?? []).map(g => ({ id: g.id, emoji: g.emoji }))
    : [],
});
type SubmissionView = ReturnType<typeof submissionView>;

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const classSlug = params.class!;

  // This loader is re-exported by the assistant and teacher prefixes, which
  // serve it as a STAFF view: it shows unpublished modules and draft items that
  // students never see. Logging those denials as 'STUDENT_REPOSITORIES' would
  // describe the wrong thing, so the staff prefixes are named for what they
  // actually are, using the vocabulary the MCP module tools already write.
  //
  // The student prefix keeps 'STUDENT_REPOSITORIES' exactly as before — this
  // narrows the description of the staff case rather than changing the
  // student one.
  const isStaffPrefix = /^\/(teacher|assistant)\//.test(new URL(request.url).pathname);

  const { userId, classroom, membership } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
    resourceType: isStaffPrefix ? 'MODULES' : 'STUDENT_REPOSITORIES',
    attemptedAction: 'view_modules',
  });

  const showModules = classroom.settings?.show_modules !== false;
  // Staff may preview drafts; students only see published modules and items.
  const isStaff = !!membership && membership.role !== 'STUDENT';

  if (!showModules) {
    return { enabled: false as const };
  }

  // The module list, the student's own repo-assignments and the quiz answer are
  // independent — fetch them in parallel. The list applies the student-
  // visibility rule to the student view's assignments with quizzes counted as
  // visible; the strip below removes every quiz where they are not.
  const [listedModules, repoAssignments, quizzesVisible, needsGitAccount] = await Promise.all([
    ClassmojiService.module.listForClassroom(classSlug, {
      includeUnpublished: isStaff,
      quizzesVisible: true,
      // A student also gets what opens later, listed as "Opens Tue 2:00 PM"
      // (moduleView sends its title and dates only), as on Assignments.
      includeScheduled: true,
    }),
    ClassmojiService.helper.findAllAssignmentsForStudent(userId, classSlug),
    loadQuizzesVisible(classroom.id),
    // Staff are never asked: their view is unchanged.
    isStaff ? false : isLaunchOnlyUser(userId).catch(() => false),
  ]);

  const now = new Date();
  const inViewersRepo = new Set(repoAssignments.map(ra => ra.assignment_id));

  // A classroom without quizzes (not Pro, or switched off) shows no trace of
  // them, staff preview included: its quiz assignments and quiz items never
  // leave the loader, so no row, label or item count can mention one. Every
  // module is then sent as the fields this page renders, no more.
  const modules = (
    quizzesVisible
      ? listedModules
      : listedModules.map(m => ({
          ...m,
          assignments: m.assignments.filter(a => a.type !== 'QUIZ'),
          items: m.items.filter(item => item.item_type !== 'QUIZ'),
        }))
  ).map(m => moduleView(m, isStaff, inViewersRepo, now, needsGitAccount));

  // Self-formed group repos: the viewer's team state per repository, so the
  // assignment row can send them to the team page. Students have no
  // Repositories tab and no repository rows in this tree any more, so this
  // row is the only place they can find team formation (#313).
  const selfFormedByRepositoryId: NonNullable<StudentTreeCtx['selfFormedByRepositoryId']> = {};
  const groupRepoIds = new Set<string>();
  for (const m of modules) {
    for (const a of m.assignments) {
      if (a.type === 'REPO' && a.repository?.type === 'GROUP') groupRepoIds.add(a.repository.id);
    }
  }
  // None for a viewer with no git account: their team page says only that.
  if (groupRepoIds.size > 0 && !needsGitAccount) {
    const selfFormedRepos = (
      await ClassmojiService.repository.findByClassroomId(classroom.id)
    ).filter(r => groupRepoIds.has(r.id) && r.team_formation_mode === 'SELF_FORMED' && r.slug);
    for (const r of selfFormedRepos) {
      // The tag is created lazily by the first team someone forms.
      const tag = await ClassmojiService.organizationTag.findByClassroomIdAndName(
        classroom.id,
        r.slug as string
      );
      const team = tag
        ? await ClassmojiService.team.findUserTeamByTag(classroom.id, tag.id, userId)
        : null;
      selfFormedByRepositoryId[r.id] = {
        slug: r.slug as string,
        hasTeam: !!team,
        deadlinePassed: r.team_formation_deadline
          ? new Date() > new Date(r.team_formation_deadline)
          : false,
      };
    }
  }

  // The student's own repo-assignments power submission status / issue links,
  // sent as the fields the assignment row reads; grades only once released.
  const raByAssignmentId: Record<string, SubmissionView> = {};
  repoAssignments.forEach(ra => {
    raByAssignmentId[ra.assignment_id] = submissionView(ra);
  });

  return {
    enabled: true as const,
    isStaff,
    modules,
    raByAssignmentId,
    slidesUrl: process.env.SLIDES_URL || 'http://localhost:6500',
    pagesUrl: process.env.PAGES_URL || 'http://localhost:7100',
    classSlug,
    selfFormedByRepositoryId,
  };
};

type LoadedModules = Extract<Awaited<ReturnType<typeof loader>>, { enabled: true }>['modules'];

// Build each module's rows in the component — node objects hold JSX, which a
// loader cannot serialize, so the loader only returns plain data. One leaf per
// item: the module's assignments (a REPO one links to the viewer's own issue
// and shows their submission state; quiz and form ones open the quiz or form)
// and its pages and slides.
export const buildModuleLeaves = (
  module: LoadedModules[number],
  raByAssignmentId: Record<string, AnyRepoAssignment>,
  ctx: StudentTreeCtx
): ModuleTreeNode[] => {
  const leaves: ModuleTreeNode[] = [];

  for (const a of module.assignments) {
    // Not open yet: its title, when it opens and when it is due. No link.
    if (a.opens_at) {
      leaves.push({
        key: `assignment-${a.id}`,
        kind: a.type === 'REPO' ? 'assignment' : 'resource',
        resourceIcon: a.type === 'QUIZ' ? 'quiz' : a.type === 'FORM' ? 'form' : undefined,
        level: 0,
        name: a.title,
        submissionNode: <CourseworkStatusPill status="SCHEDULED" label={opensLabel(a.opens_at)} />,
        dueText: a.student_deadline ? new Date(a.student_deadline).toLocaleDateString() : undefined,
      });
      continue;
    }
    // A viewer with no git account: its title, its due date and that it needs
    // one. No link.
    if (a.type === 'REPO' && a.needs_git_account) {
      leaves.push({
        key: `assignment-${a.id}`,
        kind: 'assignment',
        level: 0,
        name: a.title,
        submissionNode: (
          <span className="text-xs text-ink-2" data-testid="assignment-needs-git-account">
            {NEEDS_GIT_ACCOUNT_MESSAGE}
          </span>
        ),
        dueText: a.student_deadline ? new Date(a.student_deadline).toLocaleDateString() : undefined,
      });
      continue;
    }
    if (a.type === 'REPO') {
      // The row itself is the link; the nested "Open issue" action and the
      // attached-resource children belong to the deeper staff tree only.
      const leaf = buildAssignmentLeaf(a, raByAssignmentId[String(a.id)], ctx, 0);
      // A self-formed group assignment keeps its team action: it is the only
      // way from this page to the team page.
      const keepAction = !!(a.repository_id && ctx.selfFormedByRepositoryId?.[a.repository_id]);
      // Released but not in the viewer's repo yet: "Being set up", unless the
      // row already says what is missing (no team yet).
      const selfFormed = a.repository_id
        ? ctx.selfFormedByRepositoryId?.[a.repository_id]
        : undefined;
      const beingSetUp = a.preparing && !(selfFormed && !selfFormed.hasTeam);
      // A being-set-up row still links, same as the Assignments tab
      // (studentCoursework.service.ts's PREPARING row): the destination page
      // itself shows the "being set up" state, so there is always something
      // to land on, even before the viewer has their own repo or issue.
      const href = beingSetUp
        ? withNavFrom(
            resolveRepoAssignmentHref(ctx.classSlug, String(a.id), true, ctx.rolePrefix).href!,
            'modules'
          )
        : leaf.href;
      leaves.push({
        ...leaf,
        href,
        submissionNode: beingSetUp ? (
          <CourseworkStatusPill status="PREPARING" />
        ) : (
          leaf.submissionNode
        ),
        actionNode: keepAction ? leaf.actionNode : undefined,
        children: undefined,
      });
    } else if (a.type === 'QUIZ' && a.quiz) {
      // Everything the leaf shows is the assignment's: published, close date,
      // due date (the title is the quiz's name, kept in step with it).
      leaves.push(
        ...resourceLeaves(
          {
            quizzes: [
              {
                id: a.quiz.id,
                name: a.title,
                published: a.is_published,
                closesAt: a.closes_at,
                due: a.student_deadline,
              },
            ],
          },
          0,
          `asg-${a.id}`,
          ctx
        )
      );
    } else if (a.type === 'SUBMISSION') {
      // A hand-in: students open their hand-in page; staff (any other prefix)
      // the assignment's grading page, which sends them to the hand-ins.
      const prefix = ctx.rolePrefix ?? 'student';
      leaves.push({
        key: `assignment-${a.id}`,
        kind: 'assignment',
        level: 0,
        name: a.title,
        href: withNavFrom(
          prefix === 'student'
            ? `/student/${ctx.classSlug}/handins/${encodeURIComponent(String(a.id))}`
            : `/${prefix}/${ctx.classSlug}/assignments/${encodeURIComponent(String(a.id))}`,
          'modules'
        ),
        dueText: a.student_deadline ? new Date(a.student_deadline).toLocaleDateString() : undefined,
      });
    } else if (a.type === 'FORM' && a.form) {
      leaves.push(
        ...resourceLeaves(
          {
            forms: [
              {
                id: a.form.id,
                title: a.title,
                slug: a.form.slug,
                status: a.form.status,
                access: 'PUBLIC',
                closes_at: a.student_deadline,
              },
            ],
          },
          0,
          `asg-${a.id}`,
          ctx
        )
      );
    }
  }

  for (const item of module.items) {
    switch (item.item_type) {
      case 'PAGE':
        if (item.page)
          leaves.push(...resourceLeaves({ pages: [{ page: item.page }] }, 0, `mi-${item.id}`, ctx));
        break;
      case 'SLIDE':
        if (item.slide)
          leaves.push(
            ...resourceLeaves({ slides: [{ slide: item.slide }] }, 0, `mi-${item.id}`, ctx)
          );
        break;
      // listForClassroom already dropped DRAFT forms for students, so for them
      // anything here is OPEN or CLOSED; staff additionally see drafts, marked
      // as such. The close time is the leaf's deadline; access says who may
      // open it.
      case 'FORM':
        if (item.form)
          leaves.push(
            ...resourceLeaves(
              {
                forms: [
                  {
                    id: item.form.id,
                    title: item.form.title,
                    slug: item.form.slug,
                    status: item.form.status,
                    access: item.form.access,
                    closes_at: item.form.closes_at,
                  },
                ],
              },
              0,
              `mi-${item.id}`,
              ctx
            )
          );
        break;
      // Legacy pointer rows; a repository reaches a module only through its
      // assignments now, and a quiz through its assignment (listForClassroom
      // already leaves QUIZ items out).
      case 'REPOSITORY':
      case 'QUIZ':
        break;
    }
  }

  return leaves;
};

const StudentModules = ({ loaderData }: Route.ComponentProps) => {
  // Hooks first: they must run on every render, including the disabled early
  // return below.
  const rolePrefix = useLocation().pathname.split('/')[1];
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  const gitCtx = useGitContext();

  if (!loaderData.enabled) {
    return (
      <div className="min-h-full">
        <PageTitle className="mt-2 mb-4">Modules</PageTitle>
        <Panel className="p-8 text-center">
          <h3 className="text-lg font-semibold text-ink-1">Modules aren’t enabled</h3>
          <p className="text-sm text-ink-3 mt-1">
            Your instructor hasn’t turned on the Modules view for this course.
          </p>
        </Panel>
      </div>
    );
  }

  const {
    modules,
    raByAssignmentId,
    slidesUrl,
    pagesUrl,
    classSlug,
    isStaff,
    selfFormedByRepositoryId,
  } = loaderData;
  // Served under every prefix this route's gate allows, so resource links stay
  // on the prefix the viewer arrived on. `isStaff` is the loader's own flag —
  // note it travels SEPARATELY from rolePrefix, which is only the URL: a student
  // under /teacher is still a student, and gets no draft chips because the
  // loader gave them no drafts to chip.
  const ctx: StudentTreeCtx = {
    classSlug,
    git: gitCtx,
    slidesUrl,
    pagesUrl,
    rolePrefix,
    isStaff,
    selfFormedByRepositoryId,
  };
  // Search by title: a module's own, or any row it shows (moduleSearch.ts).
  // These are the titles the rows display; drafts and unpublished items never
  // reach a student, so nothing hidden can match.
  const q = normalizeModuleQuery(query);
  const searching = q.length > 0;
  const shown = modules.flatMap(m => {
    const result = searchModule(
      m,
      q,
      item => {
        if (item.item_type === 'PAGE') return [item.page?.title];
        if (item.item_type === 'SLIDE') return [item.slide?.title];
        if (item.item_type === 'FORM') return [item.form?.title];
        return []; // REPOSITORY / QUIZ items are not shown as rows here
      },
      // QUIZ and FORM assignments show a row only with their target loaded.
      a => ((a.type === 'QUIZ' && !a.quiz) || (a.type === 'FORM' && !a.form) ? [] : [a.title])
    );
    return result ? [{ ...m, items: result.items, assignments: result.assignments }] : [];
  });
  const allCollapsed = shown.length > 0 && shown.every(m => collapsed.has(m.id));

  return (
    <div className="min-h-full">
      <div className="flex flex-col gap-3 mt-2 mb-4 sm:flex-row sm:items-center sm:justify-between">
        <PageTitle>Modules</PageTitle>
        {modules.length > 0 && (
          <div className="flex items-center gap-3">
            <SearchInput
              query={query}
              setQuery={setQuery}
              placeholder="Search modules and items"
              className="flex-1 min-w-0 sm:grow-0 sm:basis-56"
            />
            {/* Matches are always shown open, so collapsing waits for the search to clear. */}
            {modules.length > 1 && !searching && (
              <Button
                className="btn-sm"
                onClick={() =>
                  setCollapsed(allCollapsed ? new Set() : new Set(shown.map(m => m.id)))
                }
              >
                {allCollapsed ? 'Expand all' : 'Collapse all'}
              </Button>
            )}
          </div>
        )}
      </div>

      {modules.length === 0 ? (
        <Panel className="p-8 text-center">
          <h3 className="text-lg font-semibold text-ink-1">No modules yet</h3>
          <p className="text-sm text-ink-3 mt-1">
            Modules will appear here once your instructor publishes them.
          </p>
        </Panel>
      ) : shown.length === 0 ? (
        <Panel className="text-center py-12 text-ink-3">
          <div className="font-medium">Nothing matches &lsquo;{query.trim()}&rsquo;</div>
          <div className="text-sm">
            Search looks at the titles of modules, assignments, pages, slides and forms.
          </div>
        </Panel>
      ) : (
        <div className="flex flex-col gap-3">
          {shown.map(m => (
            <StudentModuleCard
              key={m.id}
              module={m}
              // The module's number in the course, not in the search results.
              index={modules.findIndex(full => full.id === m.id)}
              leaves={buildModuleLeaves(
                m,
                raByAssignmentId as Record<string, AnyRepoAssignment>,
                ctx
              )}
              // A match is shown open, whatever was collapsed before the search.
              expanded={searching || !collapsed.has(m.id)}
              onToggle={() => {
                if (searching) return;
                setCollapsed(prev => {
                  const next = new Set(prev);
                  if (next.has(m.id)) next.delete(m.id);
                  else next.add(m.id);
                  return next;
                });
              }}
              isStaff={isStaff}
              classSlug={classSlug}
              rolePrefix={rolePrefix}
            />
          ))}
        </div>
      )}
    </div>
  );
};

export default StudentModules;
