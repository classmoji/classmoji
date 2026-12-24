import { useFetcher, useLoaderData, Link } from 'react-router';
import { Pill } from '@classmoji/ui-components';
import { ActionError, ConfirmSubmit, LaunchDetails, StatePill } from '~/components/lti';
import { BTN_PRIMARY_XS, BTN_XS, Empty, Sheet } from '~/components/ui';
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
    <span className="text-ink-1 break-all">{value ?? '—'}</span>
  </div>
);

const InstallActions = ({ row }: { row: InstallRow }) => {
  const approve = useFetcher<Result>();
  const toggle = useFetcher<Result>();
  const remove = useFetcher<Result>();
  const pending = toggle.formData?.get('disabled');
  const disabled = pending === undefined ? row.state === 'off' : pending === 'true';
  const canApprove = row.state === 'awaiting_approval';
  return (
    <div className="flex flex-col items-end gap-1.5">
      <div className="flex flex-wrap justify-end gap-2">
        {canApprove ? (
          <approve.Form method="post">
            <input type="hidden" name="intent" value="approve" />
            <input type="hidden" name="installId" value={row.id} />
            <button
              type="submit"
              className={BTN_PRIMARY_XS}
              disabled={approve.state !== 'idle' || !row.platform.replayChecked}
            >
              Approve
            </button>
          </approve.Form>
        ) : null}
        {row.approvedAt || row.state === 'off' ? (
          <toggle.Form method="post">
            <input type="hidden" name="intent" value="disable" />
            <input type="hidden" name="installId" value={row.id} />
            <input type="hidden" name="disabled" value={disabled ? 'false' : 'true'} />
            <button type="submit" className={BTN_XS} disabled={toggle.state !== 'idle'}>
              {disabled ? 'Turn on' : 'Turn off'}
            </button>
          </toggle.Form>
        ) : null}
        {row.courseLinks === 0 ? (
          <ConfirmSubmit
            fetcher={remove}
            fields={{ intent: 'delete', installId: row.id }}
            label="Delete"
            confirmLabel="Delete install"
            question="Its registrant registers it again to use it."
          />
        ) : null}
      </div>
      {canApprove && !row.platform.replayChecked ? (
        <span className="text-[11px] text-amber-ink">
          Record the platform&apos;s replay check first.
        </span>
      ) : null}
      <ActionError error={approve.data?.error ?? toggle.data?.error ?? remove.data?.error} />
    </div>
  );
};

const InstallCard = ({ row }: { row: InstallRow }) => (
  <div className="rounded-xl ring-1 ring-line p-4 flex flex-col gap-3">
    <div className="flex flex-col gap-3 sm:flex-row sm:justify-between">
      <div className="min-w-0 flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-ink-0 font-medium">{row.platform.name}</span>
          <Pill hue="neutral">{row.platform.kind}</Pill>
          <StatePill state={row.state} />
        </div>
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
      <div className="shrink-0">
        <InstallActions row={row} />
      </div>
    </div>
    <LaunchDetails title="First launch" fields={row.proof} />
  </div>
);

const LtiInstalls = () => {
  const { rows } = useLoaderData<typeof loader>();
  return (
    <Sheet className="min-h-[calc(100vh-14rem)]">
      <p className="text-xs text-ink-3 mb-3 px-1">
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
