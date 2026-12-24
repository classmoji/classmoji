import dayjs from 'dayjs';
import { Link } from 'react-router';
import {
  IconAlarm,
  IconCircleCheck,
  IconClipboardCheck,
  IconEyeOff,
  IconFolder,
  IconLockOpen,
} from '@tabler/icons-react';
import { Panel } from '@classmoji/ui-components';
import type { PillHue } from '@classmoji/ui-components';
import { useHydrated } from '~/hooks/useHydrated';
import { NEEDS_GIT_ACCOUNT_MESSAGE } from '~/utils/repoAccess';
import {
  CourseworkStatusPill,
  courseworkStatus,
} from '~/components/features/assignments/CourseworkTags';
import ResourceLink, {
  type CalendarResource,
  type ResourceLinkContext,
} from '~/components/features/calendar/ResourceLink';
import {
  buildDaybook,
  type DaybookAssignmentCard,
  type DaybookContentCard,
  type DaybookCourseworkRow,
  type DaybookEvent,
  type DaybookRepository,
  type DaybookRow,
  type DaybookUnpublishedItem,
} from './daybook';
import { MEETING_META } from './meetingMeta';
import { preHydrationNow } from './week';

interface DaybookSpineProps {
  coursework: DaybookCourseworkRow[];
  events: DaybookEvent[];
  repositories: DaybookRepository[];
  isRepoOnly: boolean;
  /** The server's "today" as `YYYY-MM-DD`; only the first-render frame. */
  serverToday: string;
  resourceContext?: ResourceLinkContext;
  /** OWNER only — see `DaybookAssignmentCard`'s `unpublished` kind. */
  unpublishedSoon?: DaybookUnpublishedItem[];
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * A card header's label — `Pill`'s own text size/weight and hue color, with
 * no fill. A filled pill here read as a status (confusable with the
 * Submitted/Not submitted pill a `due` card shows right below it), so the
 * header is plain colored text instead.
 */
const cardLabelClass = (hue: PillHue) =>
  `inline-flex items-center gap-1 self-start text-xs font-normal event-ink-${hue}`;

const RESOURCE_KIND_ORDER: Record<CalendarResource['kind'], number> = {
  slide: 0,
  page: 1,
  assignment: 2,
};

/**
 * Slides before pages, in this one list only — `resourcesForEvent`'s own
 * order (page, slide, assignment, featured pinned first) is shared by the
 * calendar's other surfaces and stays as it is there. Still stable past that
 * key, so the featured resource stays pinned first.
 */
const orderDaybookResources = (resources: CalendarResource[]) =>
  [...resources].sort(
    (a, b) =>
      Number(b.featured) - Number(a.featured) ||
      RESOURCE_KIND_ORDER[a.kind] - RESOURCE_KIND_ORDER[b.kind]
  );

/**
 * "7:00p" — always shows minutes, unlike the week-strip's on-the-hour shorthand, to match a pair of times reading closely together ("7:00p–7:30p").
 *
 * A clock time in the process's own zone, so only ever rendered once
 * `useHydrated()` is true: the server would print its own (UTC) clock, which
 * is both a hydration mismatch and the wrong time for the reader. Until then
 * a card shows everything but its time, same as UpNextCard did before it.
 */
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
  const hydrated = useHydrated();
  if (card.kind === 'meeting') {
    const meta = MEETING_META[card.meetingType] ?? MEETING_META.LECTURE;
    const MeetingIcon = meta.icon;
    return (
      <Panel
        elevated
        padding="0.75rem 0.9rem 0.75rem 1.1rem"
        className="flex flex-col gap-1.5 min-w-0"
      >
        <div className="flex items-center gap-1.5">
          <span className={cardLabelClass(meta.hue)}>
            <MeetingIcon size={14} strokeWidth={2.5} />
            {cap(card.meetingType.toLowerCase())}
          </span>
          {hydrated && (
            <>
              <span className="text-xs text-ink-3">•</span>
              <span className="text-xs text-ink-3">{compactTime(card.startTime)}</span>
            </>
          )}
        </div>
        <h3 className="text-sm font-semibold text-ink-0 truncate">{card.title}</h3>
        {card.resources.length > 0 && (
          <ul className="flex flex-col gap-[0.35rem] pt-[0.4rem] border-t border-dashed border-line">
            {orderDaybookResources(card.resources).map(resource => (
              <li key={`${resource.kind}-${resource.id}`}>
                <ResourceLink
                  resource={resource}
                  context={resourceContext}
                  variant="row"
                  textClassName="text-xs"
                  pageTarget="window"
                />
              </li>
            ))}
          </ul>
        )}
      </Panel>
    );
  }

  // 'assessment' — the union's only other member.
  const times = hydrated
    ? `${compactTime(card.startTime)}${card.endTime ? `–${compactTime(card.endTime)}` : ''}`
    : null;
  return (
    <Panel
      elevated
      padding="0.75rem 0.9rem 0.75rem 1.1rem"
      className="flex flex-col gap-1.5 min-w-0"
    >
      <span className={cardLabelClass('honey')}>
        <IconClipboardCheck size={14} strokeWidth={2.5} />
        Assessment
      </span>
      <h3 className="text-sm font-semibold text-ink-0 truncate">{card.title}</h3>
      <p className="text-xs text-ink-3">{[times, card.location].filter(Boolean).join(', ')}</p>
    </Panel>
  );
};

/** A repository assignment for a learner with no Github or Gitlab account: all it can say. */
const NeedsGitAccount = () => (
  <p className="text-xs text-ink-2" data-testid="assignment-needs-git-account">
    {NEEDS_GIT_ACCOUNT_MESSAGE}
  </p>
);

const AssignmentCardView = ({ card }: { card: DaybookAssignmentCard }) => {
  const hydrated = useHydrated();
  /** " at 11:59p" once hydrated, nothing before — see `compactTime`. */
  const atTime = (value: string | Date) => (hydrated ? ` at ${compactTime(value)}` : '');
  if (card.kind === 'due') {
    // The Assignments page's own word for the row. An opening time is a clock
    // time, so it waits for hydration as `compactTime` does.
    const status = courseworkStatus(hydrated ? card : { ...card, opensAt: null });
    return (
      <Panel
        elevated
        padding="0.75rem 0.9rem 0.75rem 1.1rem"
        className="flex flex-col gap-1.5 min-w-0"
      >
        <span className={cardLabelClass('rose')}>
          <IconAlarm size={14} strokeWidth={2.5} />
          Due
        </span>
        {card.href ? (
          // `!text-ink-0`: a real Link renders an <a>, and antd's own
          // unlayered `a { color }` beats a plain Tailwind utility
          // regardless of source order or specificity (RowActionAnchor's
          // own comment) — every color on a Link/anchor in this file needs
          // the `!` important modifier for the same reason.
          <Link
            to={card.href}
            className="text-sm font-semibold !text-ink-0 hover:underline truncate"
          >
            {card.title}
          </Link>
        ) : (
          <h3 className="text-sm font-semibold text-ink-0 truncate">{card.title}</h3>
        )}
        <p className="flex flex-wrap items-center gap-1.5 text-xs text-ink-3">
          {cap(card.relativeDay)}
          {atTime(card.deadline)}
          {/* Omitted for a classroom-wide staff view: no single student's
              completion to report, so no pill rather than a misleading one. */}
          {card.done !== undefined && !card.needsGitAccount && status && (
            <CourseworkStatusPill {...status} />
          )}
        </p>
        {card.needsGitAccount && <NeedsGitAccount />}
      </Panel>
    );
  }

  if (card.kind === 'open') {
    return (
      <Panel
        elevated
        padding="0.75rem 0.9rem 0.75rem 1.1rem"
        className="flex flex-col gap-1.5 min-w-0"
      >
        <span className={cardLabelClass('indigo')}>
          <IconAlarm size={14} strokeWidth={2.5} />
          To do
        </span>
        {card.href ? (
          <Link
            to={card.href}
            className="text-sm font-semibold !text-ink-0 hover:underline truncate"
          >
            {card.title}
          </Link>
        ) : (
          <h3 className="text-sm font-semibold text-ink-0 truncate">{card.title}</h3>
        )}
        <p className="flex items-center gap-1.5 text-xs text-ink-3">
          No due date
          {!card.needsGitAccount && <CourseworkStatusPill status="NOT_SUBMITTED" />}
        </p>
        {card.needsGitAccount && <NeedsGitAccount />}
      </Panel>
    );
  }

  if (card.kind === 'out') {
    return (
      <Panel
        elevated
        padding="0.75rem 0.9rem 0.75rem 1.1rem"
        className="flex flex-col gap-1.5 min-w-0"
      >
        <span className={cardLabelClass('mint')}>
          <IconLockOpen size={14} strokeWidth={2.5} />
          Out
        </span>
        {card.href ? (
          <Link
            to={card.href}
            className="text-sm font-semibold !text-ink-0 hover:underline truncate"
          >
            {card.title}
          </Link>
        ) : (
          <h3 className="text-sm font-semibold text-ink-0 truncate">{card.title}</h3>
        )}
        <p className="text-xs text-ink-3">
          Opens {card.opensRelativeDay}
          {atTime(card.opensAt)}
          {card.dueRelativeDay && card.deadline
            ? `, due ${card.dueRelativeDay}${atTime(card.deadline)}`
            : ''}
        </p>
        {card.needsGitAccount && <NeedsGitAccount />}
      </Panel>
    );
  }

  if (card.kind === 'repository') {
    return (
      <Panel
        elevated
        padding="0.75rem 0.9rem 0.75rem 1.1rem"
        className="flex items-center gap-2 min-w-0"
      >
        <IconFolder className="size-4 shrink-0 text-ink-3" strokeWidth={2} />
        {card.href ? (
          // The git host, never in this window: an LMS may be framing it, and the
          // host refuses to be framed.
          <a
            href={card.href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm font-medium !text-ink-0 hover:underline truncate"
          >
            {card.title}
          </a>
        ) : (
          <span className="text-sm font-medium text-ink-0 truncate">{card.title}</span>
        )}
      </Panel>
    );
  }

  // 'unpublished' — OWNER only: a quiz/form/repo assignment due, or
  // scheduled to open, this week that no student can see yet. The title
  // links to the owner's assignment editor, the one place that can fix it.
  return (
    <Panel
      elevated
      padding="0.75rem 0.9rem 0.75rem 1.1rem"
      className="flex flex-col gap-1.5 min-w-0"
    >
      <span className={cardLabelClass('amber')}>
        <IconEyeOff size={14} strokeWidth={2.5} />
        Not published
      </span>
      {card.href ? (
        <Link to={card.href} className="text-sm font-semibold !text-ink-0 hover:underline truncate">
          {card.title}
        </Link>
      ) : (
        <h3 className="text-sm font-semibold text-ink-0 truncate">{card.title}</h3>
      )}
      <p className="text-xs text-ink-3">
        {card.reason === 'opening' ? 'Opens' : 'Due'} {card.relativeDay}
      </p>
    </Panel>
  );
};

const QuietCard = () => (
  <div
    className="rounded-2xl border border-dashed border-[var(--line-2)] text-ink-3 text-sm flex items-center gap-[0.4rem]"
    style={{ padding: '0.7rem 0.95rem' }}
  >
    <IconCircleCheck className="size-3.5 shrink-0" strokeWidth={2} />
    Nothing new.
  </div>
);

const DaybookRowView = ({
  row,
  resourceContext,
}: {
  row: DaybookRow;
  resourceContext: ResourceLinkContext;
}) => {
  const day = dayjs(row.date);
  // A row with nothing in either column is just two equal, short "Nothing
  // new." cards: the dot and date-rail center against that short height, the
  // only case where centering them is correct. Any other row — one real card
  // or ten — gets the SAME fixed top offset every time, so the dot never
  // drifts up or down depending on how tall that day's cards are, and the
  // date-rail stays flush with the top of the (always top-aligned) Content
  // and Assignments columns beside it.
  const isMinimal = row.content.length === 0 && row.assignments.length === 0;

  return (
    <div className="grid grid-cols-[3.5rem_minmax(0,1fr)] gap-9 relative">
      {/* The node sits on the continuous line DaybookSpine draws behind every
          row, at the same x the grid's date column + its gap puts it. */}
      <span
        className={`absolute left-[calc(4.5rem-5px)] w-2.5 h-2.5 rounded-full border-2 ${
          isMinimal ? 'top-1/2 -translate-y-1/2' : 'top-[18px]'
        } ${
          row.isToday
            ? 'bg-[var(--accent)] border-[var(--accent)]'
            : 'bg-[var(--panel)] border-[var(--line-strong)]'
        }`}
      />
      {/* The grid's default `stretch` already sizes this box to the row's
          full height; `justify-center` (minimal rows only) centers the
          weekday+day-number stack within it, otherwise flex's own default
          `justify-content: flex-start` keeps it flush at the top — the same
          fixed offset as the dot's, every row. `-translate-y-[10px]`, a
          transform and not a margin (so centering, where it applies, isn't
          computed against an enlarged box and doesn't just halve the move):
          the day number's own font-metric box (ascent/descent) sits a
          little low within its line box relative to its visual glyph —
          corrected against whatever this block aligns to, top-anchored or
          centered. */}
      <div
        className={`flex flex-col items-end text-right gap-2 -translate-y-[10px] ${isMinimal ? 'justify-center' : ''}`}
      >
        <span className="text-xs leading-none whitespace-nowrap">
          {/* Same label/value pattern as the week strip's own day header:
              no comma, the month in ink color instead of the muted weekday. */}
          <span className="font-medium text-ink-3">{day.format('ddd')}</span>{' '}
          <span className="font-medium text-ink-1">{day.format('MMM')}</span>
        </span>
        <span
          className={`text-xl font-semibold leading-none tabular-nums ${row.isToday ? 'text-[var(--accent)]' : 'text-ink-1'}`}
        >
          {day.format('D')}
        </span>
      </div>

      <div className="min-w-0">
        {isMinimal ? (
          // Both columns are empty: one combined placeholder in the narrow,
          // single-column layout rather than the same "Nothing new." twice
          // in a row; the desktop pair below is unchanged.
          <>
            <div className="sm:hidden">
              <QuietCard />
            </div>
            <div className="hidden sm:grid grid-cols-2 gap-[0.9rem]">
              <QuietCard />
              <QuietCard />
            </div>
          </>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-[0.9rem]">
            <div className="flex flex-col min-w-0">
              {/* Always top-aligned — never centered against a taller sibling
                  — so the Content and Assignments columns' own cards start at
                  the same y every day, whichever side is empty. Below `sm`
                  the two columns stack into one instead (content first, per
                  this div's own order), and an empty side's "Nothing new." is
                  dropped rather than shown with nothing beside it to contrast
                  against — the other side already says something happened. */}
              <div className="flex flex-col gap-[0.6rem]">
                {row.content.length === 0 ? (
                  <div className="hidden sm:block">
                    <QuietCard />
                  </div>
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
            </div>
            <div className="flex flex-col min-w-0">
              <div className="flex flex-col gap-[0.6rem]">
                {row.assignments.length === 0 ? (
                  <div className="hidden sm:block">
                    <QuietCard />
                  </div>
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
        )}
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
  unpublishedSoon = [],
}: DaybookSpineProps) => {
  // Same hydration-safety reasoning as WeeklyCalendarCard: "today" and every
  // event/deadline's local day depend on the time zone, and the server and
  // the browser are rarely in the same one. Unlike the week-strip's fixed
  // 7-column grid, the daybook's very structure (which dates get a row at
  // all) depends on this, so both the server render and the first client
  // render anchor to the server's date AND bucket every instant in UTC
  // (`preHydrationNow`) — pinning "now" alone still left each side bucketing
  // in its own zone. Only after hydration does it recompute with the
  // browser's real "now", in the browser's zone. Clock times are not part of
  // that first frame at all (see `compactTime`).
  const hydrated = useHydrated();
  const now = hydrated ? dayjs() : preHydrationNow(serverToday);
  const { rows } = buildDaybook(coursework, events, repositories, isRepoOnly, now, unpublishedSoon);

  // No outer Panel here, on purpose: the mockup's `.spine` has no card
  // background of its own — every row's meeting/assign/assess cards float
  // directly over the page's base (`--paper`) background. Wrapping them in
  // one more Panel nested them inside a second, flatter card instead.
  return (
    <section className="relative flex flex-col mt-5">
      {/* One continuous line behind every row's node, matching the mockup's
          `.spine::before` — not a border per row, which would leave visible
          gaps in the row-to-row spacing. */}
      <div className="absolute left-[4.5rem] top-2 bottom-2 w-0.5 bg-line rounded-full" />
      {/* Shown once, above the topmost row — not inside it — so a row's own
          alignment rules (the dot and date-rail's fixed offset from the top
          of its cards, or centered when the day is empty) never have to
          account for a label only the first row would otherwise carry. A
          smaller margin than the row-to-row gap below: this label sits much
          closer to the first row than rows sit to each other. */}
      {/* Narrow viewports drop to one column per day (content cards then
          assignment cards, see DaybookRowView) with no column of its own to
          label, so this heading row goes with it. */}
      <div className="hidden sm:grid grid-cols-[3.5rem_minmax(0,1fr)] gap-9 mb-3">
        <div />
        <div className="grid grid-cols-2 gap-[0.9rem] min-w-0">
          <p className="text-xs font-semibold uppercase tracking-[0.05em] text-ink-3">Content</p>
          <p className="text-xs font-semibold uppercase tracking-[0.05em] text-ink-3">
            Assignments
          </p>
        </div>
      </div>
      <div className="flex flex-col gap-9">
        {rows.map(row => (
          <DaybookRowView key={row.date} row={row} resourceContext={resourceContext} />
        ))}
      </div>
    </section>
  );
};

export default DaybookSpine;
