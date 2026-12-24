import { Link, useFetcher, useLoaderData } from 'react-router';
import { Pill } from '@classmoji/ui-components';
import {
  ActionError,
  CARD_ACTIONS,
  ConfirmSubmit,
  FOCUS_HOME,
  LaunchDetails,
  LaunchSwitch,
  linkCardId,
  LIST_ID,
  StatePill,
  StopPill,
} from '~/components/lti';
import { Empty, Sheet } from '~/components/ui';
import { formatDateTime } from '~/utils/time';
import { loadLtiCourseLinks, ltiCourseLinksAction } from './route.server';
import type { CourseLinkRow } from './route.server';

export const loader = loadLtiCourseLinks;
export const action = ltiCourseLinksAction;

export const meta = () => [{ title: 'LTI course links · Classmoji Admin' }];

type Result = { ok?: boolean; error?: string; intent?: string };

const MODE_LABEL = { lms_only: 'LMS only', classmoji: 'Classmoji accounts' } as const;

/** What approving a link does: the class's mode, and the other requests it removes. */
export const approveQuestion = (
  row: Pick<CourseLinkRow, 'classroom' | 'learnerAccounts' | 'alsoAsked'>
) =>
  [
    row.classroom.learnerAccounts
      ? `The class stays ${MODE_LABEL[row.classroom.learnerAccounts]}.`
      : `Sets the class to ${MODE_LABEL[row.learnerAccounts]} for good.`,
    ...(row.alsoAsked.length > 0
      ? [
          `Removes the request${row.alsoAsked.length === 1 ? '' : 's'} of ${row.alsoAsked.join(', ')}; ${row.alsoAsked.length === 1 ? 'its owner is' : 'their owners are'} not told.`,
        ]
      : []),
  ].join(' ');

const LinkActions = ({ row, homeId }: { row: CourseLinkRow; homeId: string }) => {
  const approve = useFetcher<Result>();
  const reject = useFetcher<Result>();
  return (
    <div className="flex flex-col items-end gap-1.5">
      <div className="flex flex-wrap justify-end gap-2">
        {row.state === 'awaiting_approval' ? (
          <>
            <ConfirmSubmit
              fetcher={approve}
              fields={{ intent: 'approve', linkId: row.id, seen: row.requestsSeen }}
              label="Approve"
              confirmLabel="Approve link"
              question={approveQuestion(row)}
              disabled={row.stop !== null || row.classroom.closed !== null}
              homeId={homeId}
            />
            <ConfirmSubmit
              fetcher={reject}
              fields={{ intent: 'reject', linkId: row.id }}
              label="Reject"
              confirmLabel="Reject link"
              danger
              question="The request goes. The owner is not told, and links the course again to retry."
              homeId={homeId}
            />
          </>
        ) : null}
        {row.approvedAt ? (
          <LaunchSwitch fields={{ linkId: row.id }} off={row.state === 'off'} homeId={homeId} />
        ) : null}
      </div>
      <ActionError error={approve.data?.error ?? reject.data?.error} />
    </div>
  );
};

const LinkCard = ({ row }: { row: CourseLinkRow }) => {
  const classMode = row.classroom.learnerAccounts;
  const modeDiffers = classMode !== null && classMode !== row.learnerAccounts;
  return (
    <div
      id={linkCardId(row.id)}
      tabIndex={-1}
      className={`rounded-xl ring-1 ring-line p-4 flex flex-col gap-3 ${FOCUS_HOME}`}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:justify-between">
        <div className="min-w-0 flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to={`/classrooms/${row.classroom.slug}`}
              className="text-ink-0 font-medium hover:underline"
            >
              {row.classroom.name}
            </Link>
            <StatePill state={row.state} />
            <StopPill stop={row.stop} platform={row.platform} installId={row.install.id} />
            {row.classroom.closed ? <Pill hue="neutral">{row.classroom.closed}</Pill> : null}
          </div>
          <div className="text-xs text-ink-2">
            {row.platform.name} · course{' '}
            {row.courseTitle ? (
              <>
                <span className="text-ink-1 break-words">{row.courseTitle}</span>{' '}
                <span className="text-[11px] text-ink-3 wrap-anywhere">{row.courseKey}</span>
              </>
            ) : (
              <span className="wrap-anywhere">{row.courseKey}</span>
            )}
            {row.tenant ? ` · ${row.tenant}` : ''} · install {row.install.clientId}
          </div>
          <div className="text-xs">
            <span className="text-ink-3">Requests </span>
            <span className="text-ink-1">{MODE_LABEL[row.learnerAccounts]}</span>
            <span className="text-ink-3"> · class mode </span>
            <span className={modeDiffers ? 'text-amber-ink' : 'text-ink-1'}>
              {classMode ? MODE_LABEL[classMode] : 'not set yet'}
            </span>
            <span className="text-ink-3"> · {row.embedded ? 'embedded' : 'not embedded'}</span>
          </div>
          {row.alsoAsked.length > 0 ? (
            <div className="text-xs text-amber-ink">
              Also asked for by {row.alsoAsked.join(', ')}: only one class can have the course.
            </div>
          ) : null}
          <div className="text-xs text-ink-3">
            Bound {formatDateTime(row.createdAt)} by{' '}
            {row.boundBy ? (
              <Link to={`/people/${row.boundBy.id}`} className="text-ink-1 hover:underline">
                {row.boundBy.name}
              </Link>
            ) : (
              'a deleted account'
            )}
            {row.approvedAt
              ? ` · approved ${formatDateTime(row.approvedAt)}${row.approvedBy ? ` by ${row.approvedBy}` : ''}`
              : ''}
          </div>
        </div>
        <div className={CARD_ACTIONS}>
          <LinkActions row={row} homeId={linkCardId(row.id)} />
        </div>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <LaunchDetails title="Bind launch" fields={row.bind} />
        <LaunchDetails title="Install's first launch" fields={row.install.proof} />
      </div>
    </div>
  );
};

const LtiCourseLinks = () => {
  const { rows } = useLoaderData<typeof loader>();
  const pending = rows.filter(r => r.state === 'awaiting_approval');
  const rest = rows.filter(r => r.state !== 'awaiting_approval');
  return (
    <Sheet className="min-h-[calc(100vh-14rem)]">
      <p id={LIST_ID} tabIndex={-1} className="text-xs text-ink-3 mb-3 px-1 focus:outline-none">
        LMS courses owners bound to their classes. Approving the first link of a class sets its
        learner-account mode, which never changes after that, and removes the course&apos;s other
        pending links.
      </p>
      {rows.length === 0 ? (
        <Empty title="No course links yet" hint="They appear here once an owner binds a course." />
      ) : (
        <div className="space-y-6">
          {pending.length > 0 ? (
            <div>
              <h2 className="text-sm font-semibold text-ink-1 mb-2 px-1">
                Waiting for approval ({pending.length})
              </h2>
              <div className="space-y-3">
                {pending.map(row => (
                  <LinkCard key={row.id} row={row} />
                ))}
              </div>
            </div>
          ) : null}
          {rest.length > 0 ? (
            <div className="space-y-3">
              {rest.map(row => (
                <LinkCard key={row.id} row={row} />
              ))}
            </div>
          ) : null}
        </div>
      )}
    </Sheet>
  );
};

export default LtiCourseLinks;
