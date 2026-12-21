import { useState } from 'react';
import dayjs from 'dayjs';
import { Link, redirect, useLocation, useNavigate } from 'react-router';
import { Dropdown } from 'antd';
import { navFromItem } from '~/utils/navFrom';
import { spendMenuKey } from '@classmoji/ui-components/menu-key';
import MenuDropdown from '~/components/ui/buttons/MenuDropdown';
import {
  IconChevronDown,
  IconExternalLink,
  IconFileText,
  IconPresentation,
} from '@tabler/icons-react';
import { ClassmojiService } from '@classmoji/services';
import { Pill } from '@classmoji/ui-components';
import { openToStudents } from '@classmoji/utils';
import { isLaunchOnlyUser } from '@classmoji/services/launch-only';
import { NEEDS_GIT_ACCOUNT_MESSAGE } from '~/utils/repoAccess';
import type { Route } from './+types/route';
import { BreadcrumbTrail } from '~/components';
import { assertClassroomAccess } from '~/utils/helpers';
import { gitContextFor } from '~/utils/gitWeb';
import { useGitWeb } from '~/hooks/useGitWeb';
import { loadQuizzesVisible } from '~/utils/classroomProFlag.server';
import { loadPagesNav } from '~/utils/pagesNav.server';
import { courseworkMaterials } from '~/utils/courseworkMaterials.server';
import { useAskMojiViewing } from '~/components/features/ask-moji/viewing';
import {
  PageViewPanel,
  sitePageUrl,
  usePagePeek,
  type PageNavMessage,
} from '~/components/features/pages';
import { CourseworkStatusPill, opensLabel } from '~/components/features/assignments/CourseworkTags';
import { StudentFeedbackLine } from '~/components/features/assignments/SubmissionFeedback';
import Emoji from '~/components/ui/display/Emoji';

/**
 * A REPO assignment's "instructions" screen: a student clicks the assignment
 * name (the Assignments page, the Modules page, Up next) and lands here
 * in-app, windowed inside the classroom layout — never bounced straight out
 * to the git host. See `resolveRepoAssignmentHref` (`@classmoji/utils`),
 * which every one of those rows now points here through.
 *
 * The properties row across the top (repo link, issue link, due date, status)
 * is this screen's own version of the pattern pages-in-window (#1122) set for
 * a page's status chip: the assignment's facts live in chrome THIS route
 * draws, not inside the embedded pages iframe. Below it:
 *
 *   - the assignment's one linked PUBLISHED page (PR #484's heuristic, lowest
 *     link order, first created wins — reused as-is, never a new column), if
 *     one resolves, windowed exactly like `student.$class.pages_.$pageId`; or
 *   - a generic "open the issue/repo" card when none does (0 linked pages, or
 *     every linked one is still a draft) — so legacy data (an assignment
 *     never required to carry exactly one linked page before this) never
 *     degrades to a dead end.
 *
 * Reached once this student already has a submission row (a repo, and in
 * ISSUE mode usually an issue), or once the assignment is published and
 * released even without one yet (PREPARING: the repo is being made, or they
 * have no team) — either way the row-level choke points link here. A
 * SCHEDULED assignment (not released yet) never gets a link; a stale
 * notification or a hand-typed URL for one still might, and gets its own
 * small notice rather than a broken page.
 *
 * REPO only, by design (confirmed with the user): QUIZ and FORM assignments
 * keep their existing click destinations untouched. A quiz, a form, an id
 * from another classroom, or an unpublished assignment all redirect back to
 * the Assignments list rather than 404 — the same "missing" answer a hidden
 * row gets everywhere else in this app, so no id probe tells a visitor
 * whether it belongs to someone else's classroom.
 */
export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const classSlug = params.class!;
  const assignmentId = params.id!;

  // Same gate as the Assignments list this is reached from: a signed-in
  // teaching-team member may browse it to see exactly what their students
  // see (an existing, intentional pattern — see pages-in-window's role
  // ceiling), never anyone else's classroom.
  const { userId, classroom } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
    resourceType: 'STUDENT_ASSIGNMENTS',
    attemptedAction: 'view_assignment_instructions',
  });

  const quizzesVisible = await loadQuizzesVisible(classroom.id);

  // Resolved from the classroom's own published assignments, never trusted
  // from the URL alone: an id for another classroom's assignment, an
  // unpublished one, or one not yet open to students (repository still a
  // draft) all read exactly like one that does not exist.
  const published = await ClassmojiService.studentCoursework.listPublishedAssignments(classroom.id);
  const assignment = published.find(a => a.id === assignmentId);
  if (
    !assignment ||
    assignment.type !== 'REPO' ||
    !openToStudents(assignment, new Date(), { quizzesVisible })
  ) {
    throw redirect(
      `/student/${classSlug}/assignments?assignment=${encodeURIComponent(assignmentId)}`
    );
  }

  const gitOrgLogin = classroom.git_organization?.login ?? null;
  const [row] = await ClassmojiService.studentCoursework.listForStudent({
    classroomId: classroom.id,
    classroomSlug: classSlug,
    userId,
    quizzesVisible,
    gitOrgLogin,
    git: gitContextFor(classroom),
    assignments: [assignment],
    includeUnopened: true,
  });
  if (!row) throw new Response('Assignment not found', { status: 404 });

  // An account an LMS launch made has no Github or Gitlab login: the screen
  // says only that the assignment needs one. No repository, issue or team
  // link, and no instructions, pages or decks to work from.
  const needsGitAccount = await isLaunchOnlyUser(userId).catch(() => false);

  // The one page this assignment resolves to: the pinned instructions page,
  // else the first linked page by the same (order, created_at) heuristic the
  // staff grading view has used since #484 — draft-inclusive, same query as
  // that view, so a pin is picked up exactly as the owner set it. A page
  // that's still a draft is never shown to a student (or staff previewing
  // their view): it is NOT skipped in favor of a different, lower-priority
  // linked page (that would show a page the teacher didn't intend as the
  // instructions), it is treated as if there were no instructions page yet. A
  // page is the assignment's own content, not this student's, so it is looked
  // up whenever this screen would otherwise show it: once the student has a
  // repo, or while one is still being made for them (PREPARING with no team
  // to join). Skipped for SCHEDULED and for a PREPARING row still waiting on
  // a team: both show the notice below instead, with nothing to look up.
  const wantsPage =
    !needsGitAccount && (Boolean(row.repo) || (row.status === 'PREPARING' && !row.teamHref));
  const primaryPages = wantsPage
    ? await ClassmojiService.page.findFirstLinkedByAssignmentIds([assignment.id], {
        classroomId: classroom.id,
      })
    : {};
  const rawPrimaryPage = primaryPages[assignment.id] ?? null;
  const primaryPage = rawPrimaryPage && !rawPrimaryPage.is_draft ? rawPrimaryPage : null;
  const pagesNav = primaryPage ? await loadPagesNav(classroom.id) : null;

  // Every OTHER page and deck the instructor linked here — published only,
  // same gate as the instructions page above. The instructions page itself
  // isn't repeated: it's already the content below.
  const linked = wantsPage
    ? courseworkMaterials(
        (
          await ClassmojiService.studentCoursework.linkedMaterials(classroom.id, [assignment.id])
        ).get(assignment.id),
        classSlug
      )
    : [];
  const otherPages = linked.filter(m => m.kind === 'PAGE' && m.id !== primaryPage?.id);
  const slideDecks = linked.filter(m => m.kind === 'SLIDE');

  return {
    assignment: {
      id: assignment.id,
      title: assignment.title,
      moduleTitle: assignment.module.title,
      isExtraCredit: assignment.is_extra_credit,
      // ISSUE mode gets an Issue badge once ready (and a "Being set up" one
      // in its place meanwhile); push mode never gets one, ready or not.
      submissionMode: assignment.submission_mode,
    },
    status: row.status,
    opensAt: row.opensAt ?? null,
    teamHref: needsGitAccount ? null : (row.teamHref ?? null),
    needsGitAccount,
    deadline: row.deadline,
    // The Grade line's Pending/— split, same rule as the Assignments table's
    // Grade column: submitted (or closed) with nothing released yet is
    // Pending, never submitted is a dash.
    done: row.done,
    numLateHours: row.numLateHours,
    isLateOverride: row.isLateOverride,
    repo:
      !needsGitAccount && row.repo
        ? {
            repositoryTitle: row.repo.repositoryTitle,
            repoUrl: row.repo.repoUrl,
            issueUrl: row.repo.issueUrl,
            commitCount: row.repo.commitCount,
            gradesReleased: row.repo.gradesReleased,
            grades: row.repo.grades,
            feedback: row.repo.feedback,
          }
        : null,
    primaryPage,
    pagesUrl: process.env.PAGES_URL || 'http://localhost:7100',
    siteOrigin: pagesNav?.siteOrigin ?? null,
    siteSlug: primaryPage ? (pagesNav?.siteSlugByPageId[primaryPage.id] ?? null) : null,
    otherPages,
    slideDecks,
  };
};

const NotReadyNotice = ({
  status,
  opensAt,
  teamHref,
}: {
  status: 'SCHEDULED' | 'PREPARING';
  opensAt: string | null;
  teamHref: string | null;
}) => (
  <div className="rounded-2xl bg-white ring-1 ring-stone-200 dark:bg-neutral-900 dark:ring-neutral-800 p-8 text-center">
    <div className="font-medium text-ink-1">
      {status === 'SCHEDULED' ? (opensAt ? opensLabel(opensAt) : 'Scheduled') : 'Being set up'}
    </div>
    <p className="text-sm text-ink-3 mt-1">
      {status === 'SCHEDULED'
        ? 'This assignment hasn’t opened yet. Come back once it does.'
        : teamHref
          ? 'Join a team to get your repository for this assignment.'
          : 'Your repository for this assignment is still being set up.'}
    </p>
    {teamHref && (
      <Link
        to={teamHref}
        className="btn btn-sm btn-primary text-white! hover:text-white! inline-flex mt-4"
      >
        Join a team
      </Link>
    )}
  </div>
);

const NeedsGitAccountNotice = () => (
  <div
    className="rounded-2xl bg-white ring-1 ring-stone-200 dark:bg-neutral-900 dark:ring-neutral-800 p-8 text-center"
    data-testid="assignment-needs-git-account"
  >
    <div className="font-medium text-ink-1">{NEEDS_GIT_ACCOUNT_MESSAGE}</div>
  </div>
);

const FallbackCard = ({
  issueUrl,
  repoUrl,
}: {
  issueUrl: string | null;
  repoUrl: string | null;
}) => {
  const web = useGitWeb();
  const href = issueUrl ?? repoUrl;
  return (
    <div className="rounded-2xl bg-white ring-1 ring-stone-200 dark:bg-neutral-900 dark:ring-neutral-800 p-8 text-center">
      <div className="font-medium text-ink-1">No instructions page yet</div>
      <p className="text-sm text-ink-3 mt-1">
        {href
          ? `Open the linked ${issueUrl ? web.label + ' issue' : web.terms.repo} to view instructions for this assignment.`
          : 'No instructions are available for this assignment yet.'}
      </p>
      {href && (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          className="btn btn-sm btn-primary text-white! hover:text-white! inline-flex items-center gap-1.5 mt-4"
        >
          {issueUrl ? `Open the ${web.label} issue` : `Open your ${web.terms.repo}`}
          <IconExternalLink size={14} />
        </a>
      )}
    </div>
  );
};

const AssignmentInstructions = ({ loaderData, params }: Route.ComponentProps) => {
  const {
    assignment,
    status,
    opensAt,
    teamHref,
    needsGitAccount,
    deadline,
    done,
    numLateHours,
    isLateOverride,
    repo,
    primaryPage,
    pagesUrl,
    siteOrigin,
    siteSlug,
    otherPages,
    slideDecks,
  } = loaderData;
  const classSlug = params.class!;
  const navigate = useNavigate();
  const web = useGitWeb();
  const location = useLocation();
  const peek = usePagePeek();

  // Reached from Modules, Calendar, or its own Assignments tab (each via a
  // link that carries `?from=<section>`) — the breadcrumb leads back to
  // whichever one, Assignments by default where none did.
  const navFrom = navFromItem(location.search);
  const backLabel = navFrom?.label ?? 'Assignments';
  const backTo = navFrom
    ? `/student/${classSlug}${navFrom.link}`
    : `/student/${classSlug}/assignments`;

  useAskMojiViewing({ kind: 'assignment', id: assignment.id, title: assignment.title });

  const [current, setCurrent] = useState(
    primaryPage ? { pageId: primaryPage.id, title: primaryPage.title } : null
  );
  const onNav = (message: PageNavMessage) =>
    setCurrent(previous => ({
      pageId: message.pageId,
      title: message.title || previous?.title || primaryPage!.title,
    }));

  const siteUrl = current ? sitePageUrl(siteOrigin, siteSlug ?? undefined) : null;
  const openTarget = siteUrl ? { url: siteUrl, isSite: true } : null;

  const due = deadline ? dayjs(deadline).format('ddd MMM D, h:mm A') : null;
  const issueNumber = repo?.issueUrl?.match(/\/(\d+)$/)?.[1] ?? null;
  const isLate = numLateHours > 0 && !isLateOverride;
  const pastDeadline = deadline ? new Date(deadline).getTime() <= Date.now() : false;
  const hasReleasedGrade = Boolean(repo?.gradesReleased && repo.grades.length > 0);
  // Not submitted and still open: nothing to grade yet, so the Grade entry
  // itself is left out rather than shown with a dash. Once submitted or past
  // its due date (a zero can be graded), it shows Pending until released.
  const showGrade = hasReleasedGrade || done || pastDeadline;
  // A PREPARING row still waiting on a team can't show instructions at all
  // (there is no repo, and may never be one on this student's current team
  // state) — same placeholder as SCHEDULED. A plain PREPARING row (the repo
  // is simply being made) instead looks exactly like an open assignment: the
  // properties row below swaps in "Being set up" for the Repo/Issue links,
  // and the content area reads the same linked page or fallback card any
  // other row would.
  // A learner with no git account sees the due date and the notice only.
  const blocked =
    needsGitAccount || status === 'SCHEDULED' || (status === 'PREPARING' && !!teamHref);
  const preparing = !needsGitAccount && status === 'PREPARING' && !teamHref;

  return (
    <div className="min-h-full relative">
      <BreadcrumbTrail
        onBack={() => navigate(backTo)}
        backLabel={`Back to ${backLabel}`}
        items={[
          { key: 'root', label: backLabel, to: backTo },
          { key: 'current', label: assignment.title },
        ]}
      />

      {/* Properties row: the same kind of facts line pages-in-window and the
          repository page use for their own status chip, specialised to what
          an assignment carries (repo link, issue link, due date) instead of
          a page's publish state. */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 mb-4 text-sm">
        {repo?.repoUrl ? (
          <span className="inline-flex items-center gap-1 text-ink-3">
            Repo
            <a
              href={repo.repoUrl}
              target="_blank"
              rel="noreferrer"
              title={`Open your ${web.terms.repo} on ${web.label}`}
              className="inline-flex items-center gap-1 text-ink-1 hover:underline underline-offset-2"
            >
              {repo.repositoryTitle || web.terms.repo}
              <IconExternalLink size={13} className="shrink-0 text-gray-400 dark:text-gray-500" />
            </a>
          </span>
        ) : (
          preparing && (
            <span className="inline-flex items-center gap-1 text-ink-3">
              Repo <span className="text-ink-1 font-medium">Being set up</span>
            </span>
          )
        )}
        {repo?.issueUrl ? (
          <span className="inline-flex items-center gap-1 text-ink-3">
            Issue
            <a
              href={repo.issueUrl}
              target="_blank"
              rel="noreferrer"
              title={`Open the ${web.label} issue for this assignment`}
              className="inline-flex items-center gap-1 text-ink-1 hover:underline underline-offset-2"
            >
              {issueNumber ? `#${issueNumber}` : web.terms.issue}
              <IconExternalLink size={13} className="shrink-0 text-gray-400 dark:text-gray-500" />
            </a>
          </span>
        ) : (
          // Only where an issue would show once ready: push-mode assignments
          // never get one, set up or not.
          preparing &&
          assignment.submissionMode === 'ISSUE' && (
            <span className="inline-flex items-center gap-1 text-ink-3">
              Issue <span className="text-ink-1 font-medium">Being set up</span>
            </span>
          )
        )}
        <span className="text-ink-3">
          Due <span className="text-ink-1 font-medium">{due ?? 'No deadline'}</span>
        </span>
        {!blocked && (
          <span className="flex items-center gap-1.5">
            <CourseworkStatusPill status={status!} />
            {isLate && <Pill hue="amber">{numLateHours}h late</Pill>}
          </span>
        )}
        {assignment.isExtraCredit && <span className="text-ink-3">Extra credit</span>}
        {!blocked && showGrade && (
          <span className="flex items-baseline gap-1.5 text-ink-3">
            Grade
            {/* Its own items-center group: the feedback icon centers against
                the grade glyph/text specifically, not against "Grade"'s text
                baseline (which the outer span aligns to instead). */}
            <span className="inline-flex items-center gap-1">
              {hasReleasedGrade ? (
                repo!.grades
                  .slice(0, 4)
                  .map((g, idx) => <Emoji key={g.id ?? idx} emoji={g.emoji} fontSize={16} />)
              ) : (
                <span className="text-ink-1 font-medium">Pending</span>
              )}
              {/* Built by studentFeedbackView: null until grades are released.
                  Icon only: the grader and date are in the popup, not
                  repeated in the header line. */}
              {repo?.feedback && (
                <StudentFeedbackLine feedback={repo.feedback} title={assignment.title} compact />
              )}
            </span>
          </span>
        )}
        {!blocked && otherPages.length > 0 && (
          <MenuDropdown
            trigger={['click']}
            placement="bottomLeft"
            menu={{
              items: otherPages.map(p => ({ key: p.id, label: p.title })),
              // The page opens in the peek drawer, which takes focus.
              onClick: spendMenuKey(({ key }) => {
                const p = otherPages.find(m => m.id === key);
                if (p) peek?.openPeek({ pageId: p.id, title: p.title });
              }),
            }}
          >
            <button
              type="button"
              className="inline-flex items-center gap-1 text-ink-3 hover:text-ink-1"
            >
              <IconFileText size={14} className="shrink-0" />
              Linked pages
              <IconChevronDown size={13} className="shrink-0" />
            </button>
          </MenuDropdown>
        )}
        {!blocked && slideDecks.length > 0 && (
          <Dropdown
            trigger={['click']}
            placement="bottomLeft"
            menu={{
              items: slideDecks.map(d => ({ key: d.id, label: d.title })),
              onClick: ({ key }) => {
                const d = slideDecks.find(m => m.id === key);
                if (d) window.open(d.href, '_blank', 'noreferrer');
              },
            }}
          >
            <button
              type="button"
              className="inline-flex items-center gap-1 text-ink-3 hover:text-ink-1"
            >
              <IconPresentation size={14} className="shrink-0" />
              Linked Slides
              <IconChevronDown size={13} className="shrink-0" />
            </button>
          </Dropdown>
        )}
      </div>

      {needsGitAccount ? (
        <NeedsGitAccountNotice />
      ) : blocked ? (
        <NotReadyNotice
          status={status as 'SCHEDULED' | 'PREPARING'}
          opensAt={opensAt}
          teamHref={teamHref}
        />
      ) : primaryPage ? (
        <div className="min-h-[420px] overflow-hidden rounded-2xl bg-white ring-1 ring-stone-200 dark:bg-neutral-900 dark:ring-neutral-800">
          <PageViewPanel
            variant="docked"
            pagesUrl={pagesUrl}
            classSlug={classSlug}
            pageRef={primaryPage.id}
            title={current?.title ?? primaryPage.title}
            openTarget={openTarget}
            onNav={onNav}
            homeRef={primaryPage.id}
            homeTitle={primaryPage.title}
            showTitle={false}
            autoHeight
            roleCeiling="STUDENT"
            comments={false}
          />
        </div>
      ) : (
        <FallbackCard issueUrl={repo?.issueUrl ?? null} repoUrl={repo?.repoUrl ?? null} />
      )}
    </div>
  );
};

export default AssignmentInstructions;
