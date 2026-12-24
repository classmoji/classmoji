import { useFetcher, useLoaderData, Link } from 'react-router';
import { Pill } from '@classmoji/ui-components';
import {
  ActionError,
  CARD_ACTIONS,
  ConfirmSubmit,
  FOCUS_HOME,
  installCardId,
  KIND_LABEL,
  LaunchDetails,
  LaunchSwitch,
  LIST_ID,
  StatePill,
  StopPill,
  SubmitButton,
} from '~/components/lti';
import { Empty, Sheet } from '~/components/ui';
import { formatDateTime } from '~/utils/time';
import { loadLtiInstalls, ltiInstallsAction } from './route.server';
import type { InstallRow } from './route.server';

export const loader = loadLtiInstalls;
export const action = ltiInstallsAction;

export const meta = () => [{ title: 'LTI installs · Classmoji Admin' }];

type Result = { ok?: boolean; error?: string; intent?: string };

const Detail = ({ label, value }: { label: string; value: string | null }) => (
  <div className="text-xs">
    <span className="text-ink-3">{label} </span>
    <span className="text-ink-1 wrap-anywhere">{value ?? '—'}</span>
  </div>
);

const InstallActions = ({ row, homeId }: { row: InstallRow; homeId: string }) => {
  const approve = useFetcher<Result>();
  const remove = useFetcher<Result>();
  const stopped = row.stop === 'platform_off';
  return (
    <div className="flex flex-col items-end gap-1.5">
      <div className="flex flex-wrap justify-end gap-2">
        {row.state === 'awaiting_approval' ? (
          <SubmitButton
            fetcher={approve}
            fields={{ intent: 'approve', installId: row.id }}
            label="Approve"
            disabled={stopped}
            homeId={homeId}
          />
        ) : null}
        {row.approvedAt || row.state === 'off' ? (
          <LaunchSwitch fields={{ installId: row.id }} off={row.state === 'off'} homeId={homeId} />
        ) : null}
        {row.courseLinks === 0 ? (
          <ConfirmSubmit
            fetcher={remove}
            fields={{ intent: 'delete', installId: row.id }}
            label="Delete"
            confirmLabel="Delete install"
            danger
            question="Launches through it stop. The owner is not told, and registers it again to use it."
            homeId={homeId}
          />
        ) : null}
      </div>
      <ActionError error={approve.data?.error ?? remove.data?.error} />
    </div>
  );
};

/** Where the owner makes the first launch this install waits for. */
const FirstLaunchHint = ({ row }: { row: InstallRow }) => (
  <div className="text-xs text-ink-3">
    The owner opens Classmoji from{' '}
    {row.canvasHost ? (
      <a
        href={`https://${row.canvasHost}`}
        target="_blank"
        rel="noreferrer"
        className="text-ink-1 hover:underline"
      >
        {row.canvasHost}
      </a>
    ) : (
      row.platform.name
    )}
    , as the course&apos;s instructor.
  </div>
);

const InstallCard = ({ row }: { row: InstallRow }) => (
  <div
    id={installCardId(row.id)}
    tabIndex={-1}
    className={`rounded-xl ring-1 ring-line p-4 flex flex-col gap-3 ${FOCUS_HOME}`}
  >
    <div className="flex flex-col gap-3 sm:flex-row sm:justify-between">
      <div className="min-w-0 flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-ink-0 font-medium">{row.platform.name}</span>
          <Pill hue="neutral">{KIND_LABEL[row.platform.kind]}</Pill>
          <StatePill state={row.state} />
          <StopPill stop={row.stop} platform={row.platform} />
        </div>
        {row.state === 'awaiting_first_launch' && !row.stop ? <FirstLaunchHint row={row} /> : null}
        <Detail label="Client ID" value={row.clientId} />
        <Detail label="Deployment ID" value={row.deploymentId} />
        {row.canvasHost ? <Detail label="Canvas address" value={row.canvasHost} /> : null}
        {row.tenant ? <Detail label="Tenant" value={row.tenant} /> : null}
        {row.apiOrigin ? <Detail label="API origin" value={row.apiOrigin} /> : null}
        <div className="text-xs text-ink-3">
          Registered {formatDateTime(row.createdAt)} by{' '}
          {row.registeredBy ? (
            <Link to={`/people/${row.registeredBy.id}`} className="text-ink-1 hover:underline">
              {row.registeredBy.name}
            </Link>
          ) : (
            'a deleted account'
          )}
          {row.provenAt ? ` · first launch ${formatDateTime(row.provenAt)}` : ''}
          {row.approvedAt
            ? ` · approved ${formatDateTime(row.approvedAt)}${row.approvedBy ? ` by ${row.approvedBy}` : ''}`
            : ''}
          {` · ${row.courseLinks} course link${row.courseLinks === 1 ? '' : 's'}`}
        </div>
      </div>
      <div className={CARD_ACTIONS}>
        <InstallActions row={row} homeId={installCardId(row.id)} />
      </div>
    </div>
    <LaunchDetails title="First launch" fields={row.proof} />
  </div>
);

const LtiInstalls = () => {
  const { rows } = useLoaderData<typeof loader>();
  return (
    <Sheet className="min-h-[calc(100vh-14rem)]">
      <p id={LIST_ID} tabIndex={-1} className="text-xs text-ink-3 mb-3 px-1 focus:outline-none">
        Client and deployment IDs owners registered. The first launch proves one; approve it once
        that launch shows the registrant on the expected LMS. Learners get in through a course link
        approved on it.
      </p>
      {rows.length === 0 ? (
        <Empty title="No installs yet" hint="They appear here once an owner registers one." />
      ) : (
        <div className="space-y-3">
          {rows.map(row => (
            <InstallCard key={row.id} row={row} />
          ))}
        </div>
      )}
    </Sheet>
  );
};

export default LtiInstalls;
