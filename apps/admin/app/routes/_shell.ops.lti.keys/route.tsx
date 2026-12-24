import { useFetcher, useLoaderData } from 'react-router';
import { Pill } from '@classmoji/ui-components';
import { ActionError, ConfirmSubmit } from '~/components/lti';
import { BTN_PRIMARY_XS, Empty, Sheet, TABLE_HEAD } from '~/components/ui';
import { useNow } from '~/hooks/useNow';
import { formatDateTime } from '~/utils/time';
import { loadLtiToolKeys, ltiToolKeysAction } from './route.server';
import type { ToolKeyRow } from './route.server';

export const loader = loadLtiToolKeys;
export const action = ltiToolKeysAction;

export const meta = () => [{ title: 'LTI tool keys · Classmoji Admin' }];

type Result = { ok?: boolean; error?: string; rotation?: boolean; signsFrom?: string };

const KeyState = ({ row, now }: { row: ToolKeyRow; now: Date }) => {
  if (row.retiredAt && new Date(row.retiredAt) <= now) return <Pill hue="neutral">Retired</Pill>;
  if (!row.canSign) return <Pill hue="neutral">Cannot sign</Pill>;
  if (new Date(row.signsFrom) > now) return <Pill hue="amber">Published, not signing yet</Pill>;
  if (row.retiredAt) return <Pill hue="amber">Retires {formatDateTime(row.retiredAt)}</Pill>;
  return <Pill hue="mint">Signing</Pill>;
};

const LtiToolKeys = () => {
  const { rows, rotationWaitMs, jwksUrl } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<Result>();
  const now = useNow();
  const rotation = rows.some(r => r.canSign && !r.retiredAt);
  return (
    <Sheet className="min-h-[calc(100vh-14rem)]">
      <div className="flex flex-wrap items-start justify-between gap-2 mb-3 px-1">
        <p className="text-xs text-ink-3 max-w-2xl">
          The keys LMSs check what Classmoji signs against, published at{' '}
          <span className="text-ink-1 wrap-anywhere">{jwksUrl}</span>.
        </p>
        <div className="flex flex-col items-end gap-1">
          {rotation ? (
            <ConfirmSubmit
              fetcher={fetcher}
              fields={{ intent: 'create' }}
              label="Rotate"
              confirmLabel="Rotate key"
              question={`The new key signs from ${formatDateTime(new Date(now.getTime() + rotationWaitMs))}.`}
            />
          ) : (
            <fetcher.Form method="post">
              <input type="hidden" name="intent" value="create" />
              <button type="submit" className={BTN_PRIMARY_XS} disabled={fetcher.state !== 'idle'}>
                Generate
              </button>
            </fetcher.Form>
          )}
          {fetcher.state === 'idle' && fetcher.data?.ok && fetcher.data.signsFrom ? (
            <span className="text-[11px] text-ink-3">
              Key made; signs from {formatDateTime(fetcher.data.signsFrom)}
            </span>
          ) : null}
          <ActionError error={fetcher.data?.error} />
        </div>
      </div>

      {rows.length === 0 ? (
        <Empty
          title="No keys yet"
          hint="Generate one before the first LMS is set up: an LMS may keep the empty list for an hour."
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className={TABLE_HEAD}>
                <th className="font-semibold py-2 pr-4">Key ID</th>
                <th className="font-semibold py-2 pr-4">State</th>
                <th className="font-semibold py-2 pr-4">Made</th>
                <th className="font-semibold py-2 pr-4">Signs from</th>
                <th className="font-semibold py-2 pr-4">Retirement</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(row => (
                <tr key={row.id} className="border-t border-line row-hover">
                  <td className="py-2.5 pr-4 font-mono text-xs text-ink-1 wrap-anywhere">
                    {row.kid}
                  </td>
                  <td className="py-2.5 pr-4">
                    <KeyState row={row} now={now} />
                  </td>
                  <td className="py-2.5 pr-4 text-ink-2">{formatDateTime(row.createdAt)}</td>
                  <td className="py-2.5 pr-4 text-ink-2">{formatDateTime(row.signsFrom)}</td>
                  <td className="py-2.5 pr-4 text-ink-2">
                    {row.retiredAt ? formatDateTime(row.retiredAt) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Sheet>
  );
};

export default LtiToolKeys;
