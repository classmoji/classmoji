import { useState } from 'react';
import { useFetcher, useLoaderData } from 'react-router';
import { Pill } from '@classmoji/ui-components';
import { ActionError, ConfirmSubmit, INPUT_CLASS } from '~/components/lti';
import { BTN_PRIMARY_XS, BTN_XS, Empty, Sheet, TABLE_HEAD } from '~/components/ui';
import { formatDateTime } from '~/utils/time';
import { loadLtiPlatforms, ltiPlatformsAction } from './route.server';
import type { PlatformKind, PlatformRow } from './route.server';

export const loader = loadLtiPlatforms;
export const action = ltiPlatformsAction;

export const meta = () => [{ title: 'LTI platforms · Classmoji Admin' }];

type Result = { ok?: boolean; error?: string; intent?: string; replayReset?: boolean };

const KIND_LABEL: Record<PlatformKind, string> = {
  canvas: 'Canvas',
  coursera: 'Coursera',
  other: 'Other',
};

const Field = ({
  label,
  name,
  defaultValue,
  hint,
  placeholder,
}: {
  label: string;
  name: string;
  defaultValue?: string;
  hint?: string;
  placeholder?: string;
}) => (
  <label className="flex flex-col gap-1 text-xs text-ink-2">
    {label}
    <input
      name={name}
      defaultValue={defaultValue}
      placeholder={placeholder}
      className={INPUT_CLASS}
      required
      autoComplete="off"
    />
    {hint ? <span className="text-[11px] text-ink-3">{hint}</span> : null}
  </label>
);

/** Why a frozen platform's kind and multi-tenant setting are shown as fixed. */
const FROZEN_HINT = 'Fixed: an install has been proven, or LMS users hold keys of this platform.';

/**
 * Add a platform, or edit one (`row`). A frozen platform's kind and
 * multi-tenant setting are shown as fixed and sent as they are (hidden
 * inputs: a disabled control is not submitted).
 */
export const PlatformForm = ({ row, onDone }: { row?: PlatformRow; onDone?: () => void }) => {
  const fetcher = useFetcher<Result>();
  const [multiTenant, setMultiTenant] = useState(row?.multiTenant ?? false);
  const frozen = row?.frozen ?? false;
  const saved = fetcher.state === 'idle' && fetcher.data?.ok;
  return (
    <fetcher.Form method="post" className="flex flex-col gap-3">
      <input type="hidden" name="intent" value={row ? 'update' : 'create'} />
      {row ? <input type="hidden" name="platformId" value={row.id} /> : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name" name="name" defaultValue={row?.name} />
        {frozen && row ? (
          <div className="flex flex-col gap-1 text-xs text-ink-2">
            Kind
            <input type="hidden" name="kind" value={row.kind} />
            <span className="py-1.5 text-sm text-ink-0">{KIND_LABEL[row.kind]}</span>
            <span className="text-[11px] text-ink-3">{FROZEN_HINT}</span>
          </div>
        ) : (
          <label className="flex flex-col gap-1 text-xs text-ink-2">
            Kind
            <select name="kind" defaultValue={row?.kind ?? ''} className={INPUT_CLASS} required>
              <option value="" disabled>
                Choose…
              </option>
              {(Object.keys(KIND_LABEL) as PlatformKind[]).map(k => (
                <option key={k} value={k}>
                  {KIND_LABEL[k]}
                </option>
              ))}
            </select>
            <span className="text-[11px] text-ink-3">
              Launches must name the matching product. Fixed once an install has been proven.
            </span>
          </label>
        )}
        <Field
          label="Issuer"
          name="issuer"
          defaultValue={row?.issuer}
          placeholder="https://lms.example.edu"
          hint="The iss of its launches, exactly as it sends it."
        />
        <Field label="Authorization URL" name="auth_url" defaultValue={row?.authUrl} />
        <Field label="Keys URL (JWKS)" name="keys_url" defaultValue={row?.keysUrl} />
        <Field label="Token URL" name="token_url" defaultValue={row?.tokenUrl} />
        <Field
          label="API origin"
          name="api_origin"
          defaultValue={row?.apiOrigin}
          placeholder={multiTenant ? 'https://*.example.edu' : 'https://lms.example.edu'}
          hint={
            multiTenant
              ? 'https://host, or https://*.host completed by each install’s own host.'
              : 'https://host, no path.'
          }
        />
        {frozen && row ? (
          <div className="flex flex-col gap-1 text-xs text-ink-2 self-center">
            <input type="hidden" name="multi_tenant" value={row.multiTenant ? 'true' : 'false'} />
            <span>
              {row.multiTenant
                ? 'Multi-tenant (one issuer for many schools; each install pins its own)'
                : 'Single-tenant'}
            </span>
            <span className="text-[11px] text-ink-3">{FROZEN_HINT}</span>
          </div>
        ) : (
          <label className="flex items-center gap-2 text-xs text-ink-2 self-center">
            <input
              type="checkbox"
              name="multi_tenant"
              checked={multiTenant}
              onChange={e => setMultiTenant(e.currentTarget.checked)}
            />
            Multi-tenant (one issuer for many schools; each install pins its own)
          </label>
        )}
      </div>
      {row ? (
        <p className="text-[11px] text-ink-3">
          Saving a change takes back the approval of this platform&apos;s installs. A new issuer or
          authorization URL also clears the replay check.
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-2">
        {saved ? (
          <span className="text-[11px] text-ink-3">
            {fetcher.data?.intent === 'create'
              ? 'Platform added'
              : fetcher.data?.replayReset
                ? 'Saved. The replay check was cleared.'
                : 'Saved'}
          </span>
        ) : null}
        <ActionError error={fetcher.data?.error} />
        {onDone ? (
          <button type="button" className={BTN_XS} onClick={onDone}>
            Close
          </button>
        ) : null}
        <button type="submit" className={BTN_PRIMARY_XS} disabled={fetcher.state !== 'idle'}>
          {row ? 'Save' : 'Add platform'}
        </button>
      </div>
    </fetcher.Form>
  );
};

/** The login-replay check: recorded by a platform admin; installs are approved only with it. */
const ReplayCheck = ({ row }: { row: PlatformRow }) => {
  const fetcher = useFetcher<Result>();
  return (
    <div className="flex flex-col items-start gap-1">
      {row.replayCheckedAt ? (
        <span className="text-xs text-ink-2">
          Passed {formatDateTime(row.replayCheckedAt)}
          {row.replayCheckedBy ? ` · ${row.replayCheckedBy}` : ''}
        </span>
      ) : (
        <span className="text-xs text-amber-ink">Not recorded</span>
      )}
      {row.replayCheckedAt ? (
        <ConfirmSubmit
          key="clear"
          fetcher={fetcher}
          fields={{ intent: 'replay_check', platformId: row.id, passed: 'false' }}
          label="Clear"
          confirmLabel="Clear check"
          question="Installs can no longer be approved."
        />
      ) : (
        <ConfirmSubmit
          key="record"
          fetcher={fetcher}
          fields={{ intent: 'replay_check', platformId: row.id, passed: 'true' }}
          label="Record pass"
          confirmLabel="Record pass"
          question="Every replay answered only for the browser's own user or was refused, and the unregistered redirect URI was refused?"
        />
      )}
      <ActionError error={fetcher.data?.error} />
    </div>
  );
};

const OnOff = ({ row }: { row: PlatformRow }) => {
  const fetcher = useFetcher<Result>();
  const pending = fetcher.formData?.get('disabled');
  const disabled = pending === undefined ? row.disabled : pending === 'true';
  return (
    <div className="flex flex-col items-end gap-1">
      <fetcher.Form method="post">
        <input type="hidden" name="intent" value="disable" />
        <input type="hidden" name="platformId" value={row.id} />
        <input type="hidden" name="disabled" value={disabled ? 'false' : 'true'} />
        <button
          type="submit"
          disabled={fetcher.state !== 'idle'}
          className={
            'rounded-md border px-2.5 py-1 text-xs font-medium disabled:opacity-40 ' +
            (disabled
              ? 'border-line text-ink-2 hover:bg-nav-hover'
              : 'border-line-strong bg-accent-soft text-ink-0')
          }
        >
          {disabled ? 'Off' : 'On'}
        </button>
      </fetcher.Form>
      <ActionError error={fetcher.data?.error} />
    </div>
  );
};

const PlatformRowView = ({ row }: { row: PlatformRow }) => {
  const [editing, setEditing] = useState(false);
  return (
    <>
      <tr className="border-t border-line row-hover align-top">
        <td className="py-2.5 pr-4">
          <div className="flex items-center gap-2">
            <span className="text-ink-0 font-medium">{row.name}</span>
            <Pill hue="neutral">{KIND_LABEL[row.kind]}</Pill>
            {row.multiTenant ? <Pill hue="indigo">Multi-tenant</Pill> : null}
          </div>
          <div className="text-ink-3 text-xs break-all">{row.issuer}</div>
          <div className="text-ink-3 text-xs break-all">API {row.apiOrigin}</div>
        </td>
        <td className="py-2.5 pr-4">
          <ReplayCheck row={row} />
        </td>
        <td className="py-2.5 pr-4 text-ink-2">{row.installs}</td>
        <td className="py-2.5 pr-4 text-ink-2">{row.courseLinks}</td>
        <td className="py-2.5">
          <div className="flex items-start justify-end gap-2">
            <button type="button" className={BTN_XS} onClick={() => setEditing(v => !v)}>
              Edit
            </button>
            <OnOff row={row} />
          </div>
        </td>
      </tr>
      {editing ? (
        <tr>
          <td colSpan={5} className="pb-4 pt-1">
            <div className="rounded-xl ring-1 ring-line p-4">
              <PlatformForm row={row} onDone={() => setEditing(false)} />
            </div>
          </td>
        </tr>
      ) : null}
    </>
  );
};

const LtiPlatforms = () => {
  const { rows } = useLoaderData<typeof loader>();
  const [adding, setAdding] = useState(false);
  return (
    <Sheet className="min-h-[calc(100vh-14rem)]">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3 px-1">
        <p className="text-xs text-ink-3">
          LMSs Classmoji accepts launches from. Installs on a platform are approved only once its
          login-replay check is recorded. Turning one off stops its launches.
        </p>
        <button type="button" className={BTN_PRIMARY_XS} onClick={() => setAdding(v => !v)}>
          {adding ? 'Close' : 'Add platform'}
        </button>
      </div>

      {adding ? (
        <div className="rounded-xl ring-1 ring-line p-4 mb-4">
          <PlatformForm />
        </div>
      ) : null}

      {rows.length === 0 ? (
        <Empty title="No platforms yet" hint="Add one to let owners register installs on it." />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className={TABLE_HEAD}>
                <th className="font-semibold py-2 pr-4">Platform</th>
                <th className="font-semibold py-2 pr-4">Replay check</th>
                <th className="font-semibold py-2 pr-4">Installs</th>
                <th className="font-semibold py-2 pr-4">Course links</th>
                <th className="font-semibold py-2 text-right">Launches</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(row => (
                <PlatformRowView key={row.id} row={row} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Sheet>
  );
};

export default LtiPlatforms;
