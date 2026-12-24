import { Link, useFetcher, useLoaderData } from 'react-router';
import { Pill } from '@classmoji/ui-components';
import { ActionError, ConfirmSubmit, LaunchDetails, StatePill } from '~/components/lti';
import { BTN_PRIMARY_XS, Empty, Sheet } from '~/components/ui';
import { formatDateTime } from '~/utils/time';
import { loadLtiCourseLinks, ltiCourseLinksAction } from './route.server';
import type { CourseLinkRow } from './route.server';

export const loader = loadLtiCourseLinks;
export const action = ltiCourseLinksAction;

export const meta = () => [{ title: 'LTI course links · Classmoji Admin' }];

type Result = { ok?: boolean; error?: string; intent?: string };

const MODE_LABEL = { lms_only: 'LMS only', classmoji: 'Classmoji accounts' } as const;

const LinkActions = ({ row }: { row: CourseLinkRow }) => {
  const approve = useFetcher<Result>();
  const reject = useFetcher<Result>();
  const toggle = useFetcher<Result>();
  const pending = toggle.formData?.get('disabled');
  const disabled = pending === undefined ? row.state === 'off' : pending === 'true';
  return (
    <div className="flex flex-col items-end gap-1.5">
      <div className="flex flex-wrap justify-end gap-2">
        {row.state === 'awaiting_approval' ? (
          <>
            <ConfirmSubmit
              fetcher={approve}
              fields={{ intent: 'approve', linkId: row.id }}
              label="Approve"
              confirmLabel="Approve link"
              question={
                row.classroom.learnerAccounts
                  ? `The class stays ${MODE_LABEL[row.classroom.learnerAccounts]}.`
                  : `Sets the class to ${MODE_LABEL[row.learnerAccounts]} for good.`
              }
            />
            <ConfirmSubmit
              fetcher={reject}
              fields={{ intent: 'reject', linkId: row.id }}
              label="Reject"
              confirmLabel="Reject link"
              question="The owner binds the course again to retry."
            />
          </>
        ) : null}
        {row.approvedAt ? (
          disabled ? (
            <toggle.Form method="post">
              <input type="hidden" name="intent" value="disable" />
              <input type="hidden" name="linkId" value={row.id} />
              <input type="hidden" name="disabled" value="false" />
              <button type="submit" className={BTN_PRIMARY_XS} disabled={toggle.state !== 'idle'}>
                Turn on
              </button>
            </toggle.Form>
          ) : (
            <ConfirmSubmit
              fetcher={toggle}
              fields={{ intent: 'disable', linkId: row.id, disabled: 'true' }}
              label="Turn off"
              confirmLabel="Turn off"
              question="Its launches stop and its learners' launch sessions end."
            />
          )
        ) : null}
      </div>
      {row.state === 'awaiting_approval' && !row.install.approved ? (
        <span className="text-[11px] text-amber-ink">Approve its install first.</span>
      ) : null}
      <ActionError error={approve.data?.error ?? reject.data?.error ?? toggle.data?.error} />
    </div>
  );
};

const LinkCard = ({ row }: { row: CourseLinkRow }) => {
  const classMode = row.classroom.learnerAccounts;
  const modeDiffers = classMode !== null && classMode !== row.learnerAccounts;
  return (
    <div className="rounded-xl ring-1 ring-line p-4 flex flex-col gap-3">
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
            {row.classroom.status !== 'ACTIVE' ? (
              <Pill hue="neutral">{row.classroom.status.toLowerCase()}</Pill>
            ) : null}
          </div>
          <div className="text-xs text-ink-2">
            {row.platform.name} · course{' '}
            {row.courseTitle ? (
              <>
                <span className="text-ink-1 break-words">{row.courseTitle}</span>{' '}
                <span className="text-[11px] text-ink-3 break-all">{row.courseKey}</span>
              </>
            ) : (
              <span className="break-all">{row.courseKey}</span>
            )}
            {row.tenant ? ` · ${row.tenant}` : ''} · install {row.install.clientId}
            {row.install.approved ? '' : ' (not approved)'}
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
        <div className="shrink-0">
          <LinkActions row={row} />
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
      <p className="text-xs text-ink-3 mb-3 px-1">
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
