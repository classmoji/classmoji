import { useEffect, useState } from 'react';
import { Link, useFetcher, useLoaderData } from 'react-router';
import { Pill } from '@classmoji/ui-components';
import {
  ActionError,
  CARD_ACTIONS,
  FOCUS_HOME,
  INPUT_CLASS,
  KIND_LABEL,
  LaunchSwitch,
  LIST_ID,
  platformCardId,
} from '~/components/lti';
import { BTN_PRIMARY_XS, BTN_XS, Empty, Sheet } from '~/components/ui';
import { loadLtiPlatforms, ltiPlatformsAction } from './route.server';
import type { PlatformKind, PlatformRow } from './route.server';

export const loader = loadLtiPlatforms;
export const action = ltiPlatformsAction;

export const meta = () => [{ title: 'LTI platforms · Classmoji Admin' }];

type Result = {
  ok?: boolean;
  error?: string;
  intent?: string;
  unapproved?: number;
  updatedAt?: number;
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

/** What an edit did, with the installs it left waiting for an approval. */
const savedLine = (unapproved: number) =>
  unapproved === 0 ? (
    'Saved'
  ) : (
    <>
      Saved.{' '}
      <Link to="/ops/lti/installs" className="text-amber-ink underline">
        {unapproved} install{unapproved === 1 ? ' needs' : 's need'} approving again
      </Link>
    </>
  );

/** Why a frozen platform's kind and multi-tenant setting are shown as fixed. */
const FROZEN_HINT = 'Fixed: an install has been proven, or LMS users hold keys of this platform.';

/**
 * Add a platform, or edit one (`row`). A frozen platform's kind and
 * multi-tenant setting are shown as fixed and sent as they are (hidden
 * inputs: a disabled control is not submitted).
 */
export const PlatformForm = ({ row }: { row?: PlatformRow }) => {
  const fetcher = useFetcher<Result>();
  const [multiTenant, setMultiTenant] = useState(row?.multiTenant ?? false);
  // The version this form's fields hold: the one it was opened with, then its
  // own last save's. Not `row.updatedAt`, which follows the list as it reloads
  // while the fields keep what they had.
  const [heldAt, setHeldAt] = useState(row?.updatedAt);
  const savedAt = fetcher.data?.updatedAt;
  useEffect(() => {
    if (savedAt !== undefined) setHeldAt(savedAt);
  }, [savedAt]);
  const frozen = row?.frozen ?? false;
  const saved = fetcher.state === 'idle' && fetcher.data?.ok;
  return (
    <fetcher.Form method="post" className="flex flex-col gap-3">
      <input type="hidden" name="intent" value={row ? 'update' : 'create'} />
      {row ? (
        <>
          <input type="hidden" name="platformId" value={row.id} />
          <input type="hidden" name="updatedAt" value={heldAt} />
        </>
      ) : null}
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
          Changing an address or Multi-tenant takes back the approval of this platform&apos;s
          installs, and stops their launches until you approve them again. A new name does not.
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-2">
        {saved ? (
          <span className="text-[11px] text-ink-3">
            {fetcher.data?.intent === 'create'
              ? 'Platform added'
              : savedLine(fetcher.data?.unapproved ?? 0)}
          </span>
        ) : null}
        <ActionError error={fetcher.data?.error} />
        <button type="submit" className={BTN_PRIMARY_XS} disabled={fetcher.state !== 'idle'}>
          {row ? 'Save' : 'Add platform'}
        </button>
      </div>
    </fetcher.Form>
  );
};

const PlatformCard = ({ row }: { row: PlatformRow }) => {
  const [editing, setEditing] = useState(false);
  const homeId = platformCardId(row.id);
  return (
    <div
      id={homeId}
      tabIndex={-1}
      className={`rounded-xl ring-1 ring-line p-4 flex flex-col gap-3 ${FOCUS_HOME}`}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:justify-between">
        <div className="min-w-0 flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-ink-0 font-medium">{row.name}</span>
            <Pill hue="neutral">{KIND_LABEL[row.kind]}</Pill>
            {row.multiTenant ? <Pill hue="indigo">Multi-tenant</Pill> : null}
            {row.disabled ? <Pill hue="rose">Turned off</Pill> : <Pill hue="mint">On</Pill>}
          </div>
          <div className="text-ink-3 text-xs wrap-anywhere">{row.issuer}</div>
          <div className="text-ink-3 text-xs wrap-anywhere">API {row.apiOrigin}</div>
          <div className="text-ink-3 text-xs">
            <Link to="/ops/lti/installs" className="text-ink-1 hover:underline">
              {row.installs} install{row.installs === 1 ? '' : 's'}
            </Link>
            {' · '}
            <Link to="/ops/lti/links" className="text-ink-1 hover:underline">
              {row.courseLinks} course link{row.courseLinks === 1 ? '' : 's'}
            </Link>
          </div>
        </div>
        <div className={`${CARD_ACTIONS} flex flex-wrap items-start gap-2 sm:justify-end`}>
          <button
            type="button"
            className={BTN_XS}
            aria-expanded={editing}
            onClick={() => setEditing(v => !v)}
          >
            {editing ? 'Close' : 'Edit'}
          </button>
          <LaunchSwitch fields={{ platformId: row.id }} off={row.disabled} homeId={homeId} />
        </div>
      </div>
      {editing ? <PlatformForm row={row} /> : null}
    </div>
  );
};

const LtiPlatforms = () => {
  const { rows } = useLoaderData<typeof loader>();
  const [adding, setAdding] = useState(false);
  return (
    <Sheet className="min-h-[calc(100vh-14rem)]">
      <div
        id={LIST_ID}
        tabIndex={-1}
        className="focus:outline-none flex flex-wrap items-center justify-between gap-2 mb-3 px-1"
      >
        <p className="text-xs text-ink-3">
          LMSs Classmoji accepts launches from: Canvas and Coursera. Owners register their installs
          on one.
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
        <div className="space-y-3">
          {rows.map(row => (
            <PlatformCard key={row.id} row={row} />
          ))}
        </div>
      )}
    </Sheet>
  );
};

export default LtiPlatforms;
