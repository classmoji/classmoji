import dayjs from 'dayjs';
import { Link } from 'react-router';
import {
  IconAlarm,
  IconCircleCheck,
  IconClipboardCheck,
  IconFolder,
  IconListCheck,
  IconPresentation,
} from '@tabler/icons-react';
import { Panel, Pill } from '@classmoji/ui-components';
import { useHydrated } from '~/hooks/useHydrated';
import ResourceLink, {
  type ResourceLinkContext,
} from '~/components/features/calendar/ResourceLink';
import {
  buildDaybook,
  type DaybookAssignmentCard,
  type DaybookContentCard,
  type DaybookEvent,
  type DaybookRepository,
  type DaybookRow,
} from './daybook';
import type { StudentCourseworkRow } from '@classmoji/services';

interface DaybookSpineProps {
  coursework: StudentCourseworkRow[];
  events: DaybookEvent[];
  repositories: DaybookRepository[];
  isRepoOnly: boolean;
  /** The server's "today" as `YYYY-MM-DD`; only the first-render frame. */
  serverToday: string;
  resourceContext?: ResourceLinkContext;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "7:00p" — always shows minutes, unlike the week-strip's on-the-hour shorthand, to match a pair of times reading closely together ("7:00p–7:30p"). */
const compactTime = (value: string | Date) => {
  const d = dayjs(value);
  return `${d.format('h:mm')}${d.format('a').charAt(0)}`;
};

const ContentCardView = ({
  card,
  resourceContext,
}: {
  card: DaybookContentCard;
  resourceContext: ResourceLinkContext;
}) => {
  if (card.kind === 'meeting') {
    return (
      <Panel elevated padding="0.9rem 1.05rem" className="flex flex-col gap-1.5 min-w-0">
        <p className="flex items-center gap-1.5 text-[0.6875rem] font-bold uppercase tracking-[0.05em] event-ink-indigo">
          <IconPresentation className="size-3.5 shrink-0" strokeWidth={2.25} />
          {cap(card.meetingType.toLowerCase())}
          <span className="font-normal normal-case text-ink-3">
            · {compactTime(card.startTime)}
          </span>
        </p>
        <h3 className="text-sm font-semibold text-ink-0 truncate">{card.title}</h3>
        {card.resources.length > 0 && (
          <ul className="flex flex-col gap-[0.35rem] mt-[0.4rem] pt-[0.4rem] border-t border-dashed border-line">
            {card.resources.map(resource => (
              <li key={`${resource.kind}-${resource.id}`}>
                <ResourceLink resource={resource} context={resourceContext} variant="row" />
              </li>
            ))}
          </ul>
        )}
      </Panel>
    );
  }

  return (
    <Panel elevated padding="0.9rem 1.05rem" className="flex flex-col gap-1.5 min-w-0">
      <p className="flex items-center gap-1.5 text-[0.6875rem] font-bold uppercase tracking-[0.05em] event-ink-honey">
        <IconClipboardCheck className="size-3.5 shrink-0" strokeWidth={2.25} />
        Assessment
      </p>
      <h3 className="text-sm font-semibold text-ink-0 truncate">{card.title}</h3>
      <p className="text-xs text-ink-3">
        {compactTime(card.startTime)}
        {card.endTime ? `–${compactTime(card.endTime)}` : ''}
        {card.location ? `, ${card.location}` : ''}
      </p>
    </Panel>
  );
};

const AssignmentCardView = ({ card }: { card: DaybookAssignmentCard }) => {
  if (card.kind === 'due') {
    return (
      <Panel elevated padding="0.9rem 1.05rem" className="flex flex-col gap-1.5 min-w-0">
        <p className="flex items-center gap-1.5 text-[0.6875rem] font-bold uppercase tracking-[0.05em] event-ink-rose">
          <IconAlarm className="size-3.5 shrink-0" strokeWidth={2.25} />
          Due
        </p>
        {card.href ? (
          <Link
            to={card.href}
            className="text-sm font-semibold text-ink-0 hover:underline truncate"
          >
            {card.title}
          </Link>
        ) : (
          <h3 className="text-sm font-semibold text-ink-0 truncate">{card.title}</h3>
        )}
        <p className="flex items-center gap-1.5 text-xs text-ink-3">
          {cap(card.relativeDay)}
          {card.done && <Pill hue="mint">Submitted</Pill>}
        </p>
      </Panel>
    );
  }

  if (card.kind === 'out') {
    return (
      <Panel elevated padding="0.9rem 1.05rem" className="flex flex-col gap-1.5 min-w-0">
        <p className="flex items-center gap-1.5 text-[0.6875rem] font-bold uppercase tracking-[0.05em] text-[var(--accent)]">
          <IconListCheck className="size-3.5 shrink-0" strokeWidth={2.25} />
          Out
        </p>
        {card.href ? (
          <Link
            to={card.href}
            className="text-sm font-semibold text-ink-0 hover:underline truncate"
          >
            {card.title}
          </Link>
        ) : (
          <h3 className="text-sm font-semibold text-ink-0 truncate">{card.title}</h3>
        )}
        <p className="text-xs text-ink-3">
          Opens {card.opensRelativeDay}
          {card.dueRelativeDay ? `, due ${card.dueRelativeDay}` : ''}
        </p>
      </Panel>
    );
  }

  // 'repository' — a repo-only class's today row, in place of due/out cards.
  return (
    <Panel elevated padding="0.9rem 1.05rem" className="flex items-center gap-2 min-w-0">
      <IconFolder className="size-4 shrink-0 text-ink-3" strokeWidth={2} />
      {card.href ? (
        <Link to={card.href} className="text-sm font-medium text-ink-0 hover:underline truncate">
          {card.title}
        </Link>
      ) : (
        <span className="text-sm font-medium text-ink-0 truncate">{card.title}</span>
      )}
    </Panel>
  );
};

const QuietCard = () => (
  <div
    className="rounded-2xl border border-dashed border-[var(--line-2)] text-ink-3 text-[0.8125rem] flex items-center gap-[0.4rem]"
    style={{ padding: '0.7rem 0.95rem' }}
  >
    <IconCircleCheck className="size-3.5 shrink-0" strokeWidth={2} />
    Nothing new.
  </div>
);

const DaybookRowView = ({
  row,
  showLabels,
  resourceContext,
}: {
  row: DaybookRow;
  showLabels: boolean;
  resourceContext: ResourceLinkContext;
}) => {
  const day = dayjs(row.date);

  return (
    <div className="grid grid-cols-[3.5rem_1fr] gap-4 relative">
      {/* The node sits on the continuous line DaybookSpine draws behind every
          row, at the same x the grid's date column + half its gap puts it. */}
      <span
        className={`absolute left-[calc(4rem-5px)] top-2 w-2.5 h-2.5 rounded-full border-2 ${
          row.isToday
            ? 'bg-[var(--accent)] border-[var(--accent)]'
            : 'bg-[var(--panel)] border-[var(--line-strong)]'
        }`}
      />
      <div className="flex flex-col items-end text-right -mt-1 gap-2">
        <span className="text-xs font-medium text-ink-3 leading-none whitespace-nowrap">
          {day.format('ddd, MMM')}
        </span>
        <span
          className={`text-[1.75rem] font-bold leading-none tabular-nums ${row.isToday ? 'text-[var(--accent)]' : 'text-ink-1'}`}
        >
          {day.format('D')}
        </span>
      </div>

      <div>
        <div className="grid grid-cols-2 gap-[1.1rem]">
          <div className="flex flex-col gap-[0.6rem] min-w-0">
            {showLabels && (
              <p className="text-xs font-bold uppercase tracking-[0.05em] text-ink-3">Content</p>
            )}
            {row.content.length === 0 ? (
              <QuietCard />
            ) : (
              row.content.map(card => (
                <ContentCardView
                  key={`${card.kind}-${card.id}`}
                  card={card}
                  resourceContext={resourceContext}
                />
              ))
            )}
          </div>
          <div className="flex flex-col gap-[0.6rem] min-w-0">
            {showLabels && (
              <p className="text-xs font-bold uppercase tracking-[0.05em] text-ink-3">
                Assignments
              </p>
            )}
            {row.assignments.length === 0 ? (
              <QuietCard />
            ) : (
              row.assignments.map(card => (
                <AssignmentCardView
                  key={`${card.kind}-${card.kind === 'repository' ? card.id : card.assignmentId}`}
                  card={card}
                />
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

const DaybookSpine = ({
  coursework,
  events,
  repositories,
  isRepoOnly,
  serverToday,
  resourceContext = {},
}: DaybookSpineProps) => {
  // Same hydration-safety reasoning as WeeklyCalendarCard: "today" and every
  // event/deadline's local day depend on the time zone, and the server
  // renders in UTC. Unlike the week-strip's fixed 7-column grid, the
  // daybook's very structure (which dates get a row at all) depends on this,
  // so both the server render and the first client render use the server's
  // own frame; only after hydration does it recompute with the browser's
  // real "now".
  const hydrated = useHydrated();
  const now = hydrated ? dayjs() : dayjs(serverToday);
  const { rows } = buildDaybook(coursework, events, repositories, isRepoOnly, now);

  return (
    <Panel as="section" className="p-5 sm:p-6">
      <div className="relative flex flex-col gap-5">
        {/* One continuous line behind every row's node, matching the mockup's
            `.spine::before` — not a border per row, which would leave visible
            gaps in the row-to-row spacing. */}
        <div className="absolute left-16 top-2 bottom-2 w-0.5 bg-line rounded-full" />
        {rows.map((row, idx) => (
          <DaybookRowView
            key={row.date}
            row={row}
            showLabels={idx === 0}
            resourceContext={resourceContext}
          />
        ))}
      </div>
    </Panel>
  );
};

export default DaybookSpine;
