import { useState } from 'react';
import { Link } from 'react-router';
import { Pill, type PillHue } from '@classmoji/ui-components';
import { FolderTabBar, type FolderTabDef } from '~/components/ui/FolderTabs';
import Emoji from '~/components/ui/display/Emoji';
import SeeAllLink from '~/components/ui/links/SeeAllLink';
import QuizGradeEmoji, { CountedEmoji } from '~/components/features/quiz/QuizGradeEmoji';
import { Eyebrow, PanelShell, fromNow, viewLinkClass } from './dashboardPanels';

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

interface FeedbackResubmitCardProps {
  feedback: FeedbackItem[];
  resubmits: ResubmitItem[];
  classSlug: string;
}

type TabKey = 'feedback' | 'resubmits';

const TAB_ORDER: FolderTabDef<TabKey>[] = [
  { key: 'feedback', label: 'Feedback' },
  { key: 'resubmits', label: 'Regrade/Resubmit' },
];

const STATUS_LABEL: Record<string, string> = {
  IN_REVIEW: 'In Review',
  APPROVED: 'Resolved',
  DENIED: 'Denied',
};

// Matches RegradeRequestsTable's Status column: In Review=Indigo,
// Resolved/Approved=Mint, Denied=Rose.
const STATUS_PILL_HUE: Record<string, PillHue> = {
  IN_REVIEW: 'indigo',
  APPROVED: 'mint',
  DENIED: 'rose',
};

/**
 * No grade-summary footer, matching the mockup exactly (resolved design
 * decision — a user-visible regression vs. today's single three-tab card,
 * flagged deliberately rather than silently matched).
 */
const FeedbackPanel = ({ items }: { items: FeedbackItem[] }) => {
  const subtitle = 'Released grades and quiz results';
  if (items.length === 0) {
    return (
      <PanelShell title="Recent feedback" subtitle={subtitle}>
        <div className="h-full flex flex-col items-center justify-center text-center">
          <p className="text-sm text-ink-3">No graded feedback yet</p>
        </div>
      </PanelShell>
    );
  }
  return (
    <PanelShell title="Recent feedback" subtitle={subtitle}>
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
      <SeeAllLink to={`/student/${classSlug}/regrade-requests`}>View all</SeeAllLink>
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
            <Pill hue={STATUS_PILL_HUE[item.status] ?? 'neutral'}>
              {STATUS_LABEL[item.status] ?? item.status}
            </Pill>
          </li>
        ))}
      </ul>
    </PanelShell>
  );
};

const FeedbackResubmitCard = ({ feedback, resubmits, classSlug }: FeedbackResubmitCardProps) => {
  const [active, setActive] = useState<TabKey>('feedback');

  return (
    <div className="h-full flex flex-col">
      <FolderTabBar
        tabs={TAB_ORDER}
        activeKey={active}
        onChange={setActive}
        dataTour="dashboard-feedback-tabs"
      />
      <section className="flex-1 rounded-2xl rounded-tl-none bg-panel border border-line min-h-[400px] flex flex-col">
        <div className="flex-1 p-5 sm:p-6">
          {active === 'feedback' && <FeedbackPanel items={feedback} />}
          {active === 'resubmits' && <ResubmitsPanel items={resubmits} classSlug={classSlug} />}
        </div>
      </section>
    </div>
  );
};

export default FeedbackResubmitCard;
