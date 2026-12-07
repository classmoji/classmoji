import { useState } from 'react';
import { Link } from 'react-router';
import { Avatar, Tooltip } from 'antd';
import dayjs from 'dayjs';
import { IconArrowRight, IconBrandGithub } from '@tabler/icons-react';
import type { StudentGradeSummary } from '@classmoji/utils';
import Emoji from '~/components/ui/display/Emoji';
import QuizGradeEmoji, { CountedEmoji } from '~/components/features/quiz/QuizGradeEmoji';
import { GitlabLogo } from '~/components/ui/display/GitlabLogo';
import { useGitWeb } from '~/hooks/useGitWeb';

/**
 * A recent grade: a repo assignment's released emoji grades (as on the
 * Assignments page), or a quiz's counting grade as the classroom's emoji,
 * shown as soon as the attempt completes. Never a number (E1).
 */
export interface FeedbackItem {
  id: string;
  /** A quiz grade; absent for a repo grade. */
  kind?: 'QUIZ';
  assignmentTitle: string;
  /** When it was submitted (repo) or when the counting attempt completed (quiz). */
  closedAt: string | Date | null;
  graders: { id: string; name: string | null }[];
  grades: { id?: string; emoji: string }[];
  /** The issue or repo on GitHub, for a repo grade. */
  issueUrl: string | null;
  /** A quiz's grade as the classroom's emoji (the adjustment when staff adjusted it). */
  scoreEmoji?: string | null;
  /** The AI's original grade, shown beside an adjusted one. */
  originalScoreEmoji?: string | null;
  /** Staff adjusted the counting attempt. */
  adjusted?: boolean;
  /** A late quiz: what it counts for after the late penalty, when that differs. */
  countedScoreEmoji?: string | null;
  /** A quiz's late hours (its counting attempt's). */
  lateHours?: number;
  /** In-app link for a quiz grade (the quiz list). */
  href?: string | null;
}

export interface ResubmitItem {
  id: string;
  /** A request on a repo submission or on a quiz attempt. */
  kind: 'REPO' | 'QUIZ';
  assignmentTitle: string;
  /** The quiz attempt's number; null for a repo request. */
  attemptNumber: number | null;
  status: string;
  createdAt: string | Date;
}

export interface TeamMemberLite {
  id: string;
  name: string | null;
  login: string | null;
  image: string | null;
}

export interface TeamSummary {
  moduleTitle: string;
  moduleSlug: string | null;
  teamName: string;
  members: TeamMemberLite[];
  repoUrl: string | null;
}

export interface SelfFormedNeedsTeam {
  moduleTitle: string;
  moduleSlug: string | null;
}

interface RetroTabsCardProps {
  feedback: FeedbackItem[];
  team: TeamSummary | null;
  needsTeam: SelfFormedNeedsTeam | null;
  resubmits: ResubmitItem[];
  gradeSummary: StudentGradeSummary | null;
  classSlug: string;
}

type TabKey = 'feedback' | 'team' | 'resubmits';

const TAB_ORDER: { key: TabKey; label: string }[] = [
  { key: 'feedback', label: 'Feedback' },
  { key: 'team', label: 'Team' },
  { key: 'resubmits', label: 'Regrade/Resubmit' },
];

const statusStyles: Record<string, string> = {
  IN_REVIEW: 'bg-amber-50 text-amber-700 ring-amber-200 dark:bg-amber-900/30 dark:text-amber-200',
  APPROVED:
    'bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-900/30 dark:text-emerald-200',
  DENIED: 'bg-rose-50 text-rose-700 ring-rose-200 dark:bg-rose-900/30 dark:text-rose-200',
};

const fromNow = (date: string | Date) => {
  const diffMs = Date.now() - dayjs(date).valueOf();
  const diffMin = Math.round(diffMs / 60000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return dayjs(date).format('MMM D');
};

const initials = (name: string | null, login: string | null) => {
  const source = name || login || '?';
  return source
    .split(/\s+/)
    .map(p => p[0])
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase();
};

const Eyebrow = ({ children }: { children: React.ReactNode }) => (
  <div className="text-xs font-semibold tracking-[0.18em] text-ink-4 mb-2">{children}</div>
);

const PanelShell = ({
  title,
  subtitle,
  children,
  footer,
}: {
  title: string;
  subtitle?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) => (
  <div className="h-full flex flex-col">
    <h3 className="text-base sm:text-lg font-semibold text-ink-0 tracking-tight">{title}</h3>
    {subtitle && <div className="text-xs text-ink-3 mt-0.5">{subtitle}</div>}
    <div className="flex-1 mt-4 min-h-0">{children}</div>
    {footer && (
      <div className="mt-3 pt-3 border-t border-line/60 flex items-center justify-between gap-2">
        {footer}
      </div>
    )}
  </div>
);

const viewLinkClass =
  'text-xs font-medium text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-gray-100 px-2 py-1 rounded ring-1 ring-line hover:bg-nav-hover transition-colors';

/** The student's final or estimated grade, as one summary line under the feedback list. */
const GradeSummaryFooter = ({ summary }: { summary: StudentGradeSummary }) => {
  if (summary.kind === 'final') {
    return (
      <>
        <span className="text-xs text-ink-3">Final grade</span>
        <span className="text-base font-bold text-accent-ink">{summary.letter}</span>
      </>
    );
  }
  const label = `Estimated grade · ${summary.count} released ${
    summary.count === 1 ? 'grade' : 'grades'
  }`;
  return (
    <>
      <span className="text-xs text-ink-3">{label}</span>
      {summary.kind === 'letter' ? (
        <span className="text-base font-bold text-accent-ink">{summary.letter}</span>
      ) : (
        <Emoji emoji={summary.emoji} fontSize={18} />
      )}
    </>
  );
};

const FeedbackPanel = ({
  items,
  summary,
}: {
  items: FeedbackItem[];
  summary: StudentGradeSummary | null;
}) => {
  const subtitle = 'Released grades and quiz results';
  const footer = summary ? <GradeSummaryFooter summary={summary} /> : undefined;
  if (items.length === 0) {
    return (
      <PanelShell title="Recent feedback" subtitle={subtitle} footer={footer}>
        <div className="h-full flex flex-col items-center justify-center text-center">
          <p className="text-sm text-ink-3">No graded feedback yet</p>
        </div>
      </PanelShell>
    );
  }
  return (
    <PanelShell title="Recent feedback" subtitle={subtitle} footer={footer}>
      <Eyebrow>RECENT GRADES</Eyebrow>
      <ul className="flex flex-col">
        {items.map(item => {
          const isQuiz = item.kind === 'QUIZ';
          return (
            <li
              key={item.id}
              className="flex items-center gap-3 py-2.5 border-b border-line/60 last:border-0"
            >
              <div className="flex items-center gap-1 shrink-0">
                {isQuiz ? (
                  // Own gap-1.5, matching CountedEmoji's internal arrow gap.
                  <span className="inline-flex items-center gap-1.5">
                    <QuizGradeEmoji
                      emoji={item.scoreEmoji ?? null}
                      originalEmoji={item.originalScoreEmoji ?? null}
                      adjusted={item.adjusted === true}
                      lateHours={item.lateHours ?? 0}
                      size="md"
                    />
                    <CountedEmoji emoji={item.countedScoreEmoji} size={20} />
                  </span>
                ) : (
                  item.grades
                    .slice(0, 3)
                    .map((g, idx) => <Emoji key={g.id ?? idx} emoji={g.emoji} fontSize={18} />)
                )}
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium text-ink-0 truncate">
                  {item.assignmentTitle}
                </div>
                <div className="text-xs text-ink-3 truncate">
                  {isQuiz
                    ? 'Quiz'
                    : item.graders
                        .map(g => g.name)
                        .filter(Boolean)
                        .join(', ') || 'Graded'}
                  {item.closedAt && <> · {fromNow(item.closedAt)}</>}
                </div>
              </div>
              {item.href ? (
                <Link to={item.href} className={viewLinkClass}>
                  View
                </Link>
              ) : item.issueUrl ? (
                <a href={item.issueUrl} target="_blank" rel="noreferrer" className={viewLinkClass}>
                  View
                </a>
              ) : null}
            </li>
          );
        })}
      </ul>
    </PanelShell>
  );
};

const TeamPanel = ({
  team,
  needsTeam,
  classSlug,
}: {
  team: TeamSummary | null;
  needsTeam: SelfFormedNeedsTeam | null;
  classSlug: string;
}) => {
  const web = useGitWeb();
  // A team still to form outranks one already formed: it is what the student
  // has to act on.
  if (team && !needsTeam) {
    const footer = (
      <>
        <Link
          to={
            team.moduleSlug
              ? `/student/${classSlug}/repos/${team.moduleSlug}/team`
              : `/student/${classSlug}/modules`
          }
          className="text-xs font-medium text-gray-700 dark:text-gray-200 px-3 py-1.5 rounded-full ring-1 ring-line hover:bg-nav-hover transition-colors"
        >
          View group
        </Link>
        {team.repoUrl ? (
          <a
            href={team.repoUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-white px-3 py-1.5 rounded-full bg-gray-900 dark:bg-gray-100 dark:text-gray-900 hover:bg-gray-800 dark:hover:bg-gray-200 transition-colors"
          >
            {web.isGitLab ? (
              <GitlabLogo size={14} />
            ) : (
              // Takes the button's text colour: on this dark button a
              // near-black logo would vanish.
              <IconBrandGithub size={14} />
            )}
            Go to repo
            <IconArrowRight size={12} />
          </a>
        ) : (
          <span />
        )}
      </>
    );
    return (
      <PanelShell
        title={team.teamName}
        subtitle={<span className="font-mono text-xs text-ink-3">{team.moduleTitle}</span>}
        footer={footer}
      >
        <Eyebrow>MEMBERS</Eyebrow>
        <div className="flex items-center gap-2">
          <Avatar.Group max={{ count: 6 }}>
            {team.members.map(m => (
              <Tooltip key={m.id} title={m.name || m.login || ''}>
                <Avatar src={m.image ?? undefined} size={32}>
                  {initials(m.name, m.login)}
                </Avatar>
              </Tooltip>
            ))}
          </Avatar.Group>
          <span className="text-xs text-ink-3 ml-1">
            {team.members.length} {team.members.length === 1 ? 'member' : 'members'}
          </span>
        </div>
      </PanelShell>
    );
  }
  if (needsTeam) {
    return (
      <PanelShell title="No team yet" subtitle={`${needsTeam.moduleTitle} is self-formed.`}>
        <div className="h-full flex flex-col items-center justify-center text-center">
          <Link
            to={
              needsTeam.moduleSlug
                ? `/student/${classSlug}/repos/${needsTeam.moduleSlug}/team`
                : `/student/${classSlug}/modules`
            }
            className="inline-flex items-center gap-1.5 text-xs font-medium text-gray-700 dark:text-gray-200 px-3 py-1.5 rounded-full ring-1 ring-line hover:bg-nav-hover transition-colors"
          >
            Choose a team
            <IconArrowRight size={12} />
          </Link>
        </div>
      </PanelShell>
    );
  }
  return (
    <PanelShell title="Team" subtitle={`No group ${web.terms.repos} in this class`}>
      <div className="h-full flex flex-col items-center justify-center text-center">
        <p className="text-sm text-ink-3">Nothing to show here yet.</p>
      </div>
    </PanelShell>
  );
};

const ResubmitsPanel = ({ items, classSlug }: { items: ResubmitItem[]; classSlug: string }) => {
  if (items.length === 0) {
    return (
      <PanelShell title="Regrade/Resubmit requests" subtitle="Track your requests and their status">
        <div className="h-full flex flex-col items-center justify-center text-center">
          <p className="text-sm text-ink-3">No regrade/resubmit requests yet</p>
        </div>
      </PanelShell>
    );
  }
  const footer = (
    <>
      <span />
      <Link
        to={`/student/${classSlug}/regrade-requests`}
        className="inline-flex items-center gap-1.5 text-xs font-medium text-gray-700 dark:text-gray-200 px-3 py-1.5 rounded-full ring-1 ring-line hover:bg-nav-hover transition-colors"
      >
        View all
        <IconArrowRight size={12} />
      </Link>
    </>
  );
  return (
    <PanelShell
      title="Regrade/Resubmit requests"
      subtitle={`${items.length} total`}
      footer={footer}
    >
      <Eyebrow>RECENT</Eyebrow>
      <ul className="flex flex-col">
        {items.slice(0, 5).map(item => (
          <li
            key={item.id}
            className="flex items-center gap-3 py-2.5 border-b border-line/60 last:border-0"
          >
            <div className="flex-1 min-w-0">
              <div className="text-sm font-medium text-ink-0 truncate">{item.assignmentTitle}</div>
              <div className="text-xs text-ink-3">
                {item.kind === 'QUIZ' && (
                  <>Quiz{item.attemptNumber != null ? ` · Attempt ${item.attemptNumber}` : ''} · </>
                )}
                {fromNow(item.createdAt)}
              </div>
            </div>
            <span
              className={`text-xs font-bold tracking-wider px-2 py-0.5 rounded-full ring-1 ${
                statusStyles[item.status] ?? 'bg-gray-50 text-gray-700 ring-gray-200'
              }`}
            >
              {item.status.replace('_', ' ')}
            </span>
          </li>
        ))}
      </ul>
    </PanelShell>
  );
};

const RetroTabsCard = ({
  feedback,
  team,
  needsTeam,
  resubmits,
  gradeSummary,
  classSlug,
}: RetroTabsCardProps) => {
  // A team still to form opens on the Team tab: otherwise the prompt sits
  // behind a tab nobody has reason to click.
  const [active, setActive] = useState<TabKey>(needsTeam ? 'team' : 'feedback');

  return (
    <div className="h-full flex flex-col">
      <div data-tour="dashboard-activity-tabs" className="flex -mb-px relative">
        {TAB_ORDER.map(({ key, label }, idx) => {
          const isActive = key === active;
          const activeIdx = TAB_ORDER.findIndex(t => t.key === active);
          const distance = Math.abs(idx - activeIdx);
          const zClass = isActive ? 'z-10' : distance === 1 ? 'z-[5]' : 'z-[2]';
          return (
            <button
              key={key}
              type="button"
              onClick={() => setActive(key)}
              style={
                isActive ? { color: 'var(--accent)', borderTopColor: 'var(--accent)' } : undefined
              }
              className={`relative ${zClass} px-4 py-2 text-sm font-medium rounded-t-[15px] border transition-colors ${
                idx > 0 ? '-ml-2' : ''
              } ${
                isActive
                  ? 'bg-panel border-line border-b-transparent'
                  : 'bg-nav-hover text-ink-3 border-line hover:text-gray-800 dark:hover:text-gray-200'
              }`}
            >
              {label}
            </button>
          );
        })}
      </div>
      <section className="flex-1 rounded-2xl rounded-tl-none bg-panel border border-line min-h-[400px] flex flex-col">
        <div className="flex-1 p-5 sm:p-6">
          {active === 'feedback' && <FeedbackPanel items={feedback} summary={gradeSummary} />}
          {active === 'team' && (
            <TeamPanel team={team} needsTeam={needsTeam} classSlug={classSlug} />
          )}
          {active === 'resubmits' && <ResubmitsPanel items={resubmits} classSlug={classSlug} />}
        </div>
      </section>
    </div>
  );
};

export default RetroTabsCard;
