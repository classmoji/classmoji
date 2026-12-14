import { useEffect, useRef, useState } from 'react';
import { Link, useFetcher, useLoaderData } from 'react-router';
import { IconCopy } from '@tabler/icons-react';
import { Pill } from '@classmoji/ui-components';
import {
  Avatar,
  BTN_PRIMARY_XS,
  BTN_XS,
  Empty,
  PageHeader,
  Panel,
  RolePill,
  StatusPills,
} from '~/components/ui';
import { ActionError, INPUT_CLASS } from '~/components/lti';
import { ViewAsButton } from '~/components/ViewAsButton';
import { useNow } from '~/hooks/useNow';
import { formatDate, relativeTime } from '~/utils/time';
import { CHANGE_ADDRESS_REFUSALS } from '~/utils/changeAddress';
import { loadPerson, personAction } from './route.server';

export const loader = loadPerson;
export const action = personAction;

export const meta = ({ loaderData }: { loaderData?: { person?: { name: string } } }) => [
  {
    title: loaderData?.person
      ? `${loaderData.person.name} · Classmoji Admin`
      : 'Person · Classmoji Admin',
  },
];

const PROVIDER: Record<string, string> = {
  github: 'Github',
  gitlab: 'Gitlab',
  credential: 'Password',
};

const fmt = (iso: string | null) => (iso ? formatDate(iso) : '—');

const CopyId = ({ id }: { id: string }) => {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={BTN_XS}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(id);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          // Clipboard refused: the id is visible on the page to select.
        }
      }}
    >
      <IconCopy size={14} />
      {copied ? 'Copied' : 'Copy id'}
    </button>
  );
};

const Field = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div className="flex gap-3 py-1.5 border-b border-line last:border-0 text-sm">
    <dt className="text-ink-3 w-32 shrink-0">{label}</dt>
    <dd className="text-ink-1 min-w-0 break-words">{children}</dd>
  </div>
);

type ChangeAddressAnswer = { error?: string; ok?: true; sentTo?: string; expiresAt?: string };

/**
 * Change address, for a person who lost their inbox: type the address they
 * gave support, confirm, and the link goes to that address only. Refused
 * (and said so) for a launch-only account or anyone with staff powers.
 */
const ChangeAddress = ({ block }: { block: keyof typeof CHANGE_ADDRESS_REFUSALS | null }) => {
  const fetcher = useFetcher<ChangeAddressAnswer>();
  const [address, setAddress] = useState('');
  const [asking, setAsking] = useState(false);
  const busy = fetcher.state !== 'idle';
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy && fetcher.data?.ok) {
      setAsking(false);
      setAddress('');
    }
    wasBusy.current = busy;
  }, [busy, fetcher.data]);

  if (block) {
    return <p className="px-4 pb-3 text-xs text-ink-3">{CHANGE_ADDRESS_REFUSALS[block]}</p>;
  }
  const answer = fetcher.data;
  return (
    <div className="px-4 pb-3 space-y-2">
      <p className="text-xs text-ink-3">
        For someone who lost their inbox. The link goes only to the new address; their address
        changes when they confirm it there.
      </p>
      <fetcher.Form method="post" className="space-y-2">
        <input type="hidden" name="intent" value="change-address" />
        <input
          type="email"
          name="newAddress"
          aria-label="New address"
          placeholder="New address"
          required
          className={INPUT_CLASS}
          value={address}
          readOnly={asking}
          onChange={e => setAddress(e.target.value)}
        />
        {asking ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-ink-2">Send the link to {address.trim()}?</span>
            <button type="submit" className={BTN_PRIMARY_XS} disabled={busy}>
              Send link
            </button>
            <button
              type="button"
              className={BTN_XS}
              disabled={busy}
              onClick={() => setAsking(false)}
            >
              Cancel
            </button>
          </div>
        ) : (
          <button
            type="button"
            className={BTN_XS}
            disabled={busy || !address.trim()}
            onClick={() => setAsking(true)}
          >
            Change address
          </button>
        )}
      </fetcher.Form>
      <ActionError error={answer?.error} />
      {answer?.ok ? (
        <p role="status" className="text-[11px] text-mint-ink">
          Link sent to {answer.sentTo}.
        </p>
      ) : null}
    </div>
  );
};

type UndoLinksAnswer = { error?: string; ok?: true; undone?: number };

/**
 * The person's Classmoji-accounts LMS links (classroom and LMS platform; never
 * the LMS user key), and "Undo all LMS links": each classroom's next launch
 * from that LMS identity asks to link an account again. Their work, grades
 * and memberships stay.
 */
const LmsLinks = ({
  links,
}: {
  links: {
    pairings: { classroomSlug: string; classroomName: string; platformName: string | null }[];
    linkedAccounts: number;
  };
}) => {
  const fetcher = useFetcher<UndoLinksAnswer>();
  const [asking, setAsking] = useState(false);
  const busy = fetcher.state !== 'idle';
  const answer = fetcher.data;
  const nothing = links.pairings.length === 0 && links.linkedAccounts === 0;
  return (
    <div className="px-4 pb-3 space-y-2">
      {links.pairings.length === 0 ? (
        <p className="text-xs text-ink-3">
          {links.linkedAccounts > 0
            ? 'Linked to an LMS identity, in no class right now.'
            : 'No LMS links.'}
        </p>
      ) : (
        <ul className="text-sm divide-y divide-line">
          {links.pairings.map(p => (
            <li key={p.classroomSlug} className="py-1.5 flex justify-between gap-3">
              <Link to={`/classrooms/${p.classroomSlug}`} className="text-ink-1 hover:underline">
                {p.classroomName}
              </Link>
              <span className="text-ink-3 text-xs">{p.platformName ?? 'An LMS'}</span>
            </li>
          ))}
        </ul>
      )}
      {!nothing && (
        <fetcher.Form method="post" onSubmit={() => setAsking(false)}>
          <input type="hidden" name="intent" value="undo-lti-links" />
          {asking ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] text-ink-2">
                Undo every LMS link of this person? Their next launch asks them to link an account
                again.
              </span>
              <button type="submit" className={BTN_PRIMARY_XS} disabled={busy}>
                Undo all LMS links
              </button>
              <button
                type="button"
                className={BTN_XS}
                disabled={busy}
                onClick={() => setAsking(false)}
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              className={BTN_XS}
              disabled={busy}
              onClick={() => setAsking(true)}
            >
              Undo all LMS links
            </button>
          )}
        </fetcher.Form>
      )}
      <ActionError error={answer?.error} />
      {answer?.ok ? (
        <p role="status" className="text-[11px] text-mint-ink">
          Undone in {answer.undone} class{answer.undone === 1 ? '' : 'es'}.
        </p>
      ) : null}
    </div>
  );
};

const Person = () => {
  const now = useNow();
  const {
    back,
    person,
    accounts,
    classrooms,
    sessions,
    invites,
    feedback,
    askMojiConversations,
    activeDays30,
    history,
    changeAddressBlock,
    lmsLinks,
  } = useLoaderData<typeof loader>();
  const [historyFilter, setHistoryFilter] = useState<'all' | 'admin' | 'classroom'>('all');
  const shownHistory =
    historyFilter === 'all' ? history : history.filter(h => h.kind === historyFilter);
  const github = accounts.find(a => a.provider === 'github' && a.username);

  return (
    <>
      <PageHeader
        back={{ to: back, label: back === '/people' ? 'People' : 'Back' }}
        title={
          <span className="flex items-center gap-3">
            <Avatar name={person.name} image={person.image} size={36} />
            <span className="min-w-0">
              <span className="block text-ink-0">
                {person.name}
                {person.banned ? (
                  <Pill hue="rose" className="ml-2">
                    Banned
                  </Pill>
                ) : null}
              </span>
              <span className="block text-xs font-normal text-ink-3">
                {person.email ?? 'no email'}
                {person.email ? (person.emailVerified ? ' · verified' : ' · not verified') : ''} ·
                first sign-in {person.firstSignInAt ? fmt(person.firstSignInAt) : 'never'} · last
                seen {person.lastSeenAt ? relativeTime(person.lastSeenAt, now) : '—'}
              </span>
            </span>
          </span>
        }
      >
        <CopyId id={person.id} />
        {github ? (
          <a
            href={`https://github.com/${github.username}`}
            target="_blank"
            rel="noreferrer"
            className={BTN_XS}
          >
            Github ↗
          </a>
        ) : null}
        <ViewAsButton userId={person.id} name={person.name} primary />
      </PageHeader>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px] items-start">
        <div className="space-y-4 min-w-0">
          <Panel
            title="Classes"
            description={
              classrooms.length
                ? `${classrooms.length} classroom${classrooms.length === 1 ? '' : 's'}`
                : undefined
            }
          >
            {classrooms.length === 0 ? (
              <Empty title="Not in any classroom" />
            ) : (
              <div className="overflow-x-auto px-4 pb-3">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-[11px] uppercase tracking-wider text-ink-4">
                      <th className="font-semibold py-2 pr-3">Classroom</th>
                      <th className="font-semibold py-2 pr-3">Role</th>
                      <th className="font-semibold py-2 pr-3">Membership</th>
                      <th className="font-semibold py-2 pr-3">Since</th>
                      <th className="py-2 w-px" />
                    </tr>
                  </thead>
                  <tbody>
                    {classrooms.map(c => (
                      <tr key={c.slug} className="border-t border-line row-hover">
                        <td className="py-1.5 pr-3">
                          <Link
                            to={`/classrooms/${encodeURIComponent(c.slug)}`}
                            className="font-medium text-ink-0 hover:underline"
                          >
                            {c.name}
                          </Link>{' '}
                          <StatusPills status={c.status} isArchived={c.archived} />
                        </td>
                        <td className="py-1.5 pr-3">
                          <span className="flex flex-wrap gap-1">
                            {c.roles.map(r => (
                              <RolePill key={r} of={r} />
                            ))}
                          </span>
                        </td>
                        <td className="py-1.5 pr-3 text-ink-2">
                          {c.accepted ? 'accepted' : <RolePill of="PENDING" />}
                        </td>
                        <td className="py-1.5 pr-3 text-ink-3 whitespace-nowrap">{fmt(c.since)}</td>
                        <td className="py-1.5 text-right">
                          {!c.archived ? (
                            <ViewAsButton
                              userId={person.id}
                              name={person.name}
                              classroomSlug={c.slug}
                              label="View as here"
                            />
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>

          <Panel
            title="History"
            description="Changes they made in classrooms, admin actions about them, first sign-in"
            aside={
              <div className="flex gap-1.5">
                {(['all', 'classroom', 'admin'] as const).map(f => (
                  <button
                    key={f}
                    type="button"
                    aria-pressed={historyFilter === f}
                    onClick={() => setHistoryFilter(f)}
                    className={`pill pill-button ${historyFilter === f ? 'pill-indigo' : 'pill-neutral'}`}
                  >
                    {f === 'all' ? 'All' : f === 'admin' ? 'Admin actions' : 'In classrooms'}
                  </button>
                ))}
              </div>
            }
          >
            {shownHistory.length === 0 ? (
              <Empty title="Nothing recorded" />
            ) : (
              <ol className="px-4 pb-4">
                {shownHistory.map((h, i) => (
                  <li
                    key={`${h.at}-${i}`}
                    className="relative grid grid-cols-[6.5rem_1fr] gap-3 py-1.5 pl-4 ml-1 border-l border-line text-sm"
                  >
                    <span
                      aria-hidden
                      className="absolute -left-[4px] top-3 w-[7px] h-[7px] rounded-full"
                      style={{
                        background: h.kind === 'admin' ? 'var(--amber-ink)' : 'var(--line-strong)',
                      }}
                    />
                    <span className="text-xs text-ink-4 tabular-nums pt-0.5">
                      {relativeTime(h.at, now)}
                    </span>
                    <span className="text-ink-1 min-w-0">
                      {h.text}
                      {h.classroom ? (
                        <>
                          {' · '}
                          <Link
                            to={`/classrooms/${encodeURIComponent(h.classroom.slug)}`}
                            className="text-ink-2 hover:underline"
                          >
                            {h.classroom.name}
                          </Link>
                        </>
                      ) : null}
                      {h.tool ? <span className="text-xs text-ink-4"> · {h.tool}</span> : null}
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </Panel>
        </div>

        <div className="space-y-4">
          <Panel title="Account">
            <dl className="px-4 pb-3">
              <Field label="Role">
                {person.role ? <RolePill of={person.role} /> : '—'}
                {person.classes ? (
                  <span className="text-ink-3">
                    {' '}
                    in {person.classes} class{person.classes === 1 ? '' : 'es'}
                  </span>
                ) : null}
              </Field>
              <Field label="Signs in with">
                {accounts.length === 0 ? (
                  '—'
                ) : (
                  <ul className="space-y-0.5">
                    {accounts.map(a => (
                      <li key={`${a.provider}-${a.host ?? ''}-${a.username ?? ''}`}>
                        {PROVIDER[a.provider] ?? a.provider}
                        {a.username ? ` @${a.username}` : ''}
                        {a.host ? <span className="text-ink-4"> · self-managed</span> : null}
                        <span className={a.connected ? 'text-mint-ink' : 'text-ink-4'}>
                          {a.connected ? ' · connected' : ' · placeholder'}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </Field>
              <Field label="Active days">{activeDays30} in the last 30</Field>
              <Field label="Sessions">
                {sessions.own} active
                {sessions.impersonated ? ` · ${sessions.impersonated} viewed-as` : ''}
              </Field>
              <Field label="Plan">{person.plan}</Field>
              <Field label="Email invites">
                {invites.length === 0
                  ? 'none waiting'
                  : invites.map(i => (
                      <span key={i.classroom.slug} className="block">
                        {i.classroom.name} · {relativeTime(i.createdAt, now)}
                      </span>
                    ))}
              </Field>
              <Field label="Feedback">
                {feedback.posts} post{feedback.posts === 1 ? '' : 's'} · {feedback.votes} vote
                {feedback.votes === 1 ? '' : 's'}
              </Field>
              <Field label="Ask Moji">
                {askMojiConversations} conversation{askMojiConversations === 1 ? '' : 's'}
              </Field>
              <Field label="Row created">{fmt(person.createdAt)}</Field>
              <Field label="User id">
                <span className="font-mono text-xs select-all">{person.id}</span>
              </Field>
            </dl>
          </Panel>
          <Panel title="Change address">
            <ChangeAddress block={changeAddressBlock} />
          </Panel>
          <Panel title="LMS links">
            <LmsLinks links={lmsLinks} />
          </Panel>
        </div>
      </div>
    </>
  );
};

export default Person;
