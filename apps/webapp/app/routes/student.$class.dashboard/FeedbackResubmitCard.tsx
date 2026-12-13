import { useState } from 'react';
import { Link } from 'react-router';
import { IconEye } from '@tabler/icons-react';
import { Pill, type PillHue } from '@classmoji/ui-components';
import { FolderTabBar, type FolderTabDef } from '~/components/ui/FolderTabs';
import RowActionAnchor from '~/components/ui/buttons/RowActionAnchor';
import { ASSIGNMENT_TYPE_META } from '~/components/features/assignments/AssignmentsTable';
import { PanelShell, fromNow, rowActionLinkClass } from './dashboardPanels';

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
      <ul className="flex flex-col">
        {items.map(item => {
          const isQuiz = item.kind === 'QUIZ';
          // Same type icon as Modules/Assignments (ASSIGNMENT_TYPE_META),
          // plain gray rather than its colored Pill — a dashboard list row,
          // not a type column.
          const TypeIcon = ASSIGNMENT_TYPE_META[isQuiz ? 'QUIZ' : 'REPO'].icon;
          return (
            <li
              key={item.id}
              className="flex items-start gap-3 py-2.5 border-b border-line/60 last:border-0"
            >
              {/* items-start (not -center): this row has two text lines, and
                  the icon has to sit beside the title line alone, not
                  centered on the whole two-line block. mt-px nudges it from
                  the block's top edge to the title's own line-box center
                  (text-sm's 1.25rem line-height vs. this 18px icon) — same
                  size/color as ItemRow's RowIcon on Modules/Assignments. */}
              <TypeIcon size={18} className="text-gray-400 shrink-0 mt-px" />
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
                // The in-app instructions/quiz screen, which shows the
                // released grade itself — preferred over the git host.
                // self-center: stays centered on the two-line text block,
                // unlike the icon, which top-aligns to the title alone.
                <Link to={item.href} className={`${rowActionLinkClass} self-center`}>
                  <IconEye size={17} />
                  <span>View</span>
                </Link>
              ) : item.issueUrl ? (
                // Fallback only: a repo row with no resolvable in-app page.
                <span className="self-center">
                  <RowActionAnchor href={item.issueUrl} icon={<IconEye size={17} />} newTab>
                    View
                  </RowActionAnchor>
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </PanelShell>
  );
};

const ResubmitsPanel = ({ items }: { items: ResubmitItem[] }) => {
  if (items.length === 0) {
    return (
      <PanelShell title="Regrade/Resubmit requests" subtitle="Track your requests and their status">
        <div className="h-full flex flex-col items-center justify-center text-center">
          <p className="text-sm text-ink-3">No regrade/resubmit requests yet</p>
        </div>
      </PanelShell>
    );
  }
  return (
    <PanelShell title="Regrade/Resubmit requests" subtitle={`${items.length} total`}>
      <ul className="flex flex-col">
        {items.slice(0, 5).map(item => {
          const TypeIcon = ASSIGNMENT_TYPE_META[item.kind].icon;
          return (
            <li
              key={item.id}
              className="flex items-start gap-3 py-2.5 border-b border-line/60 last:border-0"
            >
              <TypeIcon size={18} className="text-gray-400 shrink-0 mt-px" />
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium text-ink-0 truncate">
                  {item.assignmentTitle}
                </div>
                <div className="text-xs text-ink-3">
                  {item.kind === 'QUIZ' && (
                    <>Quiz{item.attemptNumber != null ? ` · Attempt ${item.attemptNumber}` : ''} · </>
                  )}
                  {fromNow(item.createdAt)}
                </div>
              </div>
              <Pill hue={STATUS_PILL_HUE[item.status] ?? 'neutral'} className="self-center">
                {STATUS_LABEL[item.status] ?? item.status}
              </Pill>
            </li>
          );
        })}
      </ul>
    </PanelShell>
  );
};

const FeedbackResubmitCard = ({ feedback, resubmits }: FeedbackResubmitCardProps) => {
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
          {active === 'resubmits' && <ResubmitsPanel items={resubmits} />}
        </div>
      </section>
    </div>
  );
};

export default FeedbackResubmitCard;
