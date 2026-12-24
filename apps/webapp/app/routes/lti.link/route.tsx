import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { redirect, useLoaderData, useRevalidator } from 'react-router';

import { Button, Logo, Panel } from '@classmoji/ui-components';
import { linkCallbackMessage, linkScreen } from '@classmoji/auth/lti';
import { getAuthSession } from '@classmoji/auth/server';
import * as ltiLink from '@classmoji/services/lti-link';
import * as gitlabInstance from '@classmoji/services/gitlab-instance';
import GitLabIcon from '~/components/ui/display/gitlab.svg';
import { fieldClass, labelClass, optionButton, quietLink } from '~/routes/_index/signInStyles';
import type { Route } from './+types/route';

/**
 * GET /lti/link?state= — a learner's launch into a "Classmoji accounts" class
 * whose LMS account is linked to no Classmoji account yet. Two ways through:
 *
 *  - sign in to your own Classmoji account (email and password, Github or
 *    Gitlab), prove you hold its address with a code, then link it and open
 *    the class;
 *  - create a Classmoji account (name, email, password): a code to the typed
 *    address verifies it, finishes the account and links it in one step.
 *    Its email box is filled with the launch's LMS address on the first
 *    signed-out load only. A LOCKED or archived class offers sign-in only.
 *
 * Unless the LMS login's email is the Classmoji account's own and the login
 * is the launch's (`ask`, `linkAskFor`), "Link these accounts?" shows both
 * accounts and asks the learner to type that email, the LMS login's name or
 * both before anything is linked: at the
 * confirm of the sign-in path, and before the sign-up of the create path. The
 * endpoints check what was typed. "This isn't me" ends the link.
 *
 * A wrong code or name asks again (a code checked counts toward the limits on tries).
 * Every other refusal of a step ends the link: the screen says so, with no
 * more controls, and the learner opens the class from Canvas again. A
 * browser viewing as someone gets the View as notice. A browser holding a full
 * sign-in is told that continuing ends it.
 *
 * INTENTIONALLY NOT GATED BY A CLASSROOM ROLE: the gate is the link state
 * itself. `linkScreen` answers only when the browser's link cookie holds this
 * live state; otherwise the visitor gets the expired notice. The signed-in
 * user it reads is the state's own link session, never any other session.
 * Every step posts to /api/auth/lti/link/*, which checks the state, the
 * link session and the launch again.
 *
 * Sign-in and sign-up go through better-auth with `callbackURL` set to this
 * screen: a sign-in's session is stamped as this state's link session; a
 * sign-up makes no session and records the typed address on the state.
 *
 * The loader returns only what the screen shows: the class, the LMS side
 * (name and email from the launch) and the Classmoji side masked, with the
 * account's name once its code was checked.
 */

export const headers = () => ({
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  'Referrer-Policy': 'no-referrer',
});

export const meta = () => [{ title: 'Link your Classmoji account | Classmoji' }];

export const loader = async ({ request, url }: Route.LoaderArgs) => {
  const link = await linkScreen(request, url.searchParams.get('state'));
  if (link === 'viewing_as') throw redirect('/lti/notice?reason=viewing_as');
  if (!link) throw redirect('/lti/notice?reason=expired');
  const view = await ltiLink.linkView(link.state, link.userId);
  return {
    stateId: link.stateId,
    classroomName: view.classroomName,
    lmsName: view.lmsName,
    lmsEmail: view.lmsEmail,
    ask: view.ask,
    signedIn: link.userId !== null,
    // A full session in this browser, which opening the class ends (`linkOpened`).
    otherSignIn: (await getAuthSession(request)) !== null,
    account: view.account,
    refusalMessage: view.refusal ? ltiLink.LINK_REFUSAL_MESSAGES[view.refusal] : null,
    member: view.member,
    codeSent: view.codeSent,
    verified: view.verified,
    create: view.create,
    createOffered: view.createOffered,
    prefillEmail: link.prefillEmail,
    gitlab: gitlabInstance.defaultConfigured(),
    // A provider sign-in that failed comes back with `?error=`: a refusal of
    // the link screen's own (a fixed code) shows its message, any other value
    // the generic line; the value itself is never shown.
    signInError:
      link.userId === null && url.searchParams.has('error')
        ? (linkCallbackMessage(url.searchParams.get('error')) ?? SIGN_IN_FAILED)
        : null,
  };
};

/** What the link step asks to type (`linkAskFor`). */
type Ask = { email: string | null; name: string | null };
const isAsk = (value: unknown): value is Ask => {
  const ask = value as Partial<Ask> | null | undefined;
  return typeof ask?.email === 'string' || typeof ask?.name === 'string';
};
type Answer = { email: string; name: string };
const NO_ANSWER: Answer = { email: '', name: '' };
/** What was typed for the parts `ask` asks. */
const answerTo = (ask: Ask, typed: Answer): Partial<Answer> => ({
  ...(ask.email === null ? {} : { email: typed.email }),
  ...(ask.name === null ? {} : { name: typed.name }),
});

export type LinkStep =
  | 'sign_in'
  | 'refused'
  | 'send'
  | 'code'
  | 'confirm'
  | 'create_send'
  | 'create_code';

export interface LinkProgress {
  /** A code was sent, or checked, on this page since it loaded. */
  codeSent: boolean;
  verified: boolean;
  /** "Use another account": the sign-in options again. */
  otherAccount: boolean;
  /** "Use a different address": the sign-up form again. */
  newAddress: boolean;
}

export const NO_PROGRESS: LinkProgress = {
  codeSent: false,
  verified: false,
  otherAccount: false,
  newAddress: false,
};

/** Which step the link screen shows, from the loader's view and what this page has done since. */
export function chooseLinkStep(
  view: {
    signedIn: boolean;
    refused: boolean;
    codeSent: boolean;
    verified: boolean;
    create: { codeSent: boolean } | null;
  },
  local: LinkProgress
): LinkStep {
  if (!view.signedIn) {
    if (!view.create || local.newAddress) return 'sign_in';
    return local.codeSent || view.create.codeSent ? 'create_code' : 'create_send';
  }
  if (local.otherAccount) return 'sign_in';
  if (view.refused) return 'refused';
  if (local.verified || view.verified) return 'confirm';
  if (local.codeSent || view.codeSent) return 'code';
  return 'send';
}

/** Only a path on this site. */
export const isSitePath = (value: unknown): value is string =>
  typeof value === 'string' && /^\/(?![/\\])/.test(value);

interface Refusal {
  refused?: string;
  message?: string;
  final?: boolean;
}

/** Refusals that opening the class again does not change: no "start again" line. */
const NO_FRESH_START = new Set(['viewing_as', 'ask_instructor', 'blocked', 'class_not_open']);

/** The git provider `classesWith` names. */
const PROVIDER_NAMES: Record<string, string | undefined> = { github: 'Github', gitlab: 'Gitlab' };

const FAILED = "That didn't work. Try again.";
const SIGN_IN_FAILED = "That sign-in didn't work. Try again.";

const post = async (path: string, body: Record<string, unknown>) => {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: response.ok, body: json };
};

const messageOf = (body: Record<string, unknown>, fallback: string) =>
  typeof body.message === 'string' ? body.message : fallback;

const GithubIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden className="h-4 w-4 fill-current">
    <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
  </svg>
);

// A new account has no git login yet.
const NEW_ACCOUNT_STAFF_SEE = 'Its staff will see your name and your Classmoji address.';

const LtiLink = () => {
  const data = useLoaderData<typeof loader>();
  const revalidator = useRevalidator();
  const callbackURL = `/lti/link?state=${encodeURIComponent(data.stateId)}`;

  const [local, setLocal] = useState<LinkProgress>(NO_PROGRESS);
  // The address the last code went to, as the send answered it.
  const [sentAddress, setSentAddress] = useState<string | null>(null);
  // Signed out: the sign-in options, or the sign-up form.
  const [form, setForm] = useState<'sign_in' | 'create'>('sign_in');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  // The create form's address: the LMS address on the first load, as the loader gave it.
  const [newEmail, setNewEmail] = useState(data.prefillEmail ?? '');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  // What the learner typed for the LMS login's email and name, when the link asks.
  const [typed, setTyped] = useState(NO_ANSWER);
  // The create form is filled in, and linking its address asks this before the sign-up.
  const [createAsk, setCreateAsk] = useState<Ask | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(data.signInError);
  const [notice, setNotice] = useState<string | null>(null);
  // A refusal that ended the link state: its message, and no more controls.
  const [ended, setEnded] = useState<{ message: string; freshStart: boolean } | null>(null);
  const [cancelled, setCancelled] = useState(false);
  // Linked, and the address came from an account with classes of its own: said before leaving.
  const [linked, setLinked] = useState<{ redirect: string; provider: string } | null>(null);
  // Set once the browser is sent elsewhere, so nothing posts again meanwhile.
  const [leaving, setLeaving] = useState(false);
  const locked = busy || leaving;
  const leave = (to: string) => {
    setLeaving(true);
    window.location.assign(to);
  };

  const step = chooseLinkStep({ ...data, refused: data.refusalMessage !== null }, local);
  const address =
    sentAddress ??
    (data.signedIn ? data.account?.maskedAddress : data.create?.maskedAddress) ??
    'your address';

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch {
      setError(FAILED);
    }
    setBusy(false);
  };

  /**
   * A link endpoint's refusal. One that is not final (a wrong code) leaves
   * the step as it was and asks again; a final one ended the link, so the
   * screen ends with its message.
   */
  const refused = (body: Refusal) => {
    const message = typeof body.message === 'string' ? body.message : FAILED;
    if (body.final === false) {
      setError(message);
      if (body.refused === 'wrong_name') void revalidator.revalidate();
      else setCode('');
      return;
    }
    setEnded({ message, freshStart: !NO_FRESH_START.has(String(body.refused)) });
  };

  const signInEmail = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const { ok, body } = await post('/api/auth/sign-in/email', { email, password, callbackURL });
      if (ok) {
        leave(callbackURL);
        return;
      }
      setError(messageOf(body, SIGN_IN_FAILED));
    });
  };

  const signInProvider = (provider: 'github' | 'gitlab') =>
    run(async () => {
      const { ok, body } = await post('/api/auth/sign-in/social', {
        provider,
        callbackURL,
        errorCallbackURL: callbackURL,
      });
      if (ok && typeof body.url === 'string' && /^https?:\/\//.test(body.url)) {
        leave(body.url);
        return;
      }
      setError(messageOf(body, SIGN_IN_FAILED));
    });

  const createAccount = async () => {
    const { ok, body } = await post('/api/auth/sign-up/email', {
      name,
      email: newEmail,
      password,
      callbackURL,
    });
    setCreateAsk(null);
    setTyped(NO_ANSWER);
    if (!ok) {
      setError(messageOf(body, FAILED));
      return;
    }
    // No session is made: the state now holds the typed address.
    setPassword('');
    setCode('');
    setSentAddress(null);
    setLocal(NO_PROGRESS);
    await revalidator.revalidate();
  };

  const signUp = (e: FormEvent) => {
    e.preventDefault();
    void run(() => askThenCreate());
  };

  /** Whether linking the new address asks anything, or `answer` answers it; then the sign-up. */
  const askThenCreate = async (answer?: Partial<Answer>) => {
    const { ok, body } = await post('/api/auth/lti/link/name', {
      state: data.stateId,
      email: newEmail,
      ...(answer === undefined ? {} : { typed: answer }),
    });
    if (ok && body.confirmed === true) return createAccount();
    if (ok && isAsk(body.ask)) {
      setTyped(NO_ANSWER);
      setCreateAsk(body.ask);
      return;
    }
    refused(body as Refusal);
  };

  const sendCode = () =>
    run(async () => {
      const { ok, body } = await post('/api/auth/lti/link/code/send', { state: data.stateId });
      if (ok && body.sent === true) {
        if (typeof body.maskedAddress === 'string') setSentAddress(body.maskedAddress);
        setCode('');
        setLocal(l => ({ ...l, codeSent: true, verified: false }));
        if (step === 'code' || step === 'create_code') setNotice('We sent a new code.');
        return;
      }
      refused(body as Refusal);
    });

  const verifyCode = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const { ok, body } = await post('/api/auth/lti/link/code/verify', {
        state: data.stateId,
        code,
      });
      // The create path's verify finishes and links the account: it answers where to go.
      if (ok && isSitePath(body.redirect)) {
        const provider = PROVIDER_NAMES[String(body.classesWith)];
        if (provider) setLinked({ redirect: body.redirect, provider });
        else leave(body.redirect);
        return;
      }
      if (ok && body.verified === true) {
        // What the next step asks, and the account's name, the loader gives only now.
        await revalidator.revalidate();
        setLocal(l => ({ ...l, verified: true }));
        return;
      }
      refused(body as Refusal);
    });
  };

  const confirm = () =>
    run(async () => {
      const { ok, body } = await post('/api/auth/lti/link/confirm', {
        state: data.stateId,
        ...(data.ask ? { typed: answerTo(data.ask, typed) } : {}),
      });
      if (ok && isSitePath(body.redirect)) {
        leave(body.redirect);
        return;
      }
      refused(body as Refusal);
    });

  /** "This isn't me": the link ends on the server, then the screen says so. */
  const cancel = () =>
    run(async () => {
      const { ok, body } = await post('/api/auth/lti/link/cancel', { state: data.stateId });
      if ((ok && body.cancelled === true) || body.refused === 'expired') {
        setCancelled(true);
        return;
      }
      refused(body as Refusal);
    });

  const chooseDifferentAddress = () => {
    setError(null);
    setNotice(null);
    setCode('');
    setSentAddress(null);
    setForm('create');
    setCreateAsk(null);
    setTyped(NO_ANSWER);
    setLocal({ ...NO_PROGRESS, newAddress: true });
  };

  /** "I already have an account" from the create steps: the sign-in options again. */
  const chooseSignIn = () => {
    chooseDifferentAddress();
    setForm('sign_in');
  };

  const lmsSide = data.lmsName
    ? `${data.lmsName}${data.lmsEmail ? ` (${data.lmsEmail})` : ''}`
    : (data.lmsEmail ?? 'your Canvas account');

  // Each step's heading takes the focus when the step replaces another here.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const shownStep = linked
    ? 'linked'
    : cancelled
      ? 'cancelled'
      : ended
        ? 'ended'
        : `${step}:${form}:${createAsk !== null}`;
  const lastStep = useRef(shownStep);
  useEffect(() => {
    if (lastStep.current === shownStep) return;
    lastStep.current = shownStep;
    headingRef.current?.focus();
  }, [shownStep]);

  const heading = (text: string) => (
    <h1
      ref={headingRef}
      tabIndex={-1}
      className="text-center text-lg font-semibold text-ink-0 outline-none"
    >
      {text}
    </h1>
  );
  const lead = (content: ReactNode) => (
    <p className="mt-2 text-center text-sm text-ink-2">{content}</p>
  );
  const classroom = <span className="font-medium text-ink-1">{data.classroomName}</span>;

  const messages = (
    <>
      {error && (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-rose-bord bg-rose-bg px-3.5 py-2.5 text-sm text-rose-ink"
        >
          {error}
        </div>
      )}
      {notice && !error && (
        <div
          role="status"
          className="mt-4 rounded-lg border border-mint-bord bg-mint-bg px-3.5 py-2.5 text-sm text-mint-ink"
        >
          {notice}
        </div>
      )}
    </>
  );

  const field = (
    id: string,
    label: string,
    props: {
      type: string;
      autoComplete: string;
      value: string;
      onChange: (value: string) => void;
    }
  ) => (
    <div>
      <label htmlFor={id} className={labelClass}>
        {label}
      </label>
      <input
        id={id}
        type={props.type}
        autoComplete={props.autoComplete}
        className={`mt-1.5 ${fieldClass}`}
        value={props.value}
        onChange={e => props.onChange(e.target.value)}
        required
      />
    </div>
  );

  const signInOptions = (
    <div className="mt-6">
      <form onSubmit={signInEmail} className="flex flex-col gap-3">
        {field('link-email', 'Email', {
          type: 'email',
          autoComplete: 'email',
          value: email,
          onChange: setEmail,
        })}
        {field('link-password', 'Password', {
          type: 'password',
          autoComplete: 'current-password',
          value: password,
          onChange: setPassword,
        })}
        <Button type="submit" variant="primary" className="w-full justify-center" disabled={locked}>
          Sign in
        </Button>
      </form>
      <div className="my-4 flex items-center gap-4 text-sm text-ink-3" role="separator">
        <span className="h-px flex-1 bg-line" />
        or
        <span className="h-px flex-1 bg-line" />
      </div>
      <div className="flex flex-col gap-3">
        <button
          type="button"
          className={optionButton}
          onClick={() => signInProvider('github')}
          disabled={locked}
        >
          <GithubIcon />
          Continue with Github
        </button>
        {data.gitlab && (
          <button
            type="button"
            className={optionButton}
            onClick={() => signInProvider('gitlab')}
            disabled={locked}
          >
            <img src={GitLabIcon} alt="" className="h-4 w-4 shrink-0" />
            Continue with Gitlab
          </button>
        )}
        {/* Creating an account needs no session: offered only while signed out,
            and only in a class that takes new accounts. */}
        {!data.signedIn && data.createOffered && (
          <button
            type="button"
            className={optionButton}
            onClick={() => {
              setError(null);
              setForm('create');
            }}
            disabled={locked}
          >
            Create a Classmoji account
          </button>
        )}
      </div>
    </div>
  );

  const createForm = (
    <div className="mt-6">
      <form onSubmit={signUp} className="flex flex-col gap-3">
        {field('link-name', 'Name', {
          type: 'text',
          autoComplete: 'name',
          value: name,
          onChange: setName,
        })}
        {field('link-new-email', 'Email', {
          type: 'email',
          autoComplete: 'email',
          value: newEmail,
          onChange: setNewEmail,
        })}
        {field('link-new-password', 'Password', {
          type: 'password',
          autoComplete: 'new-password',
          value: password,
          onChange: setPassword,
        })}
        <Button type="submit" variant="primary" className="w-full justify-center" disabled={locked}>
          {busy ? 'Creating…' : 'Create account'}
        </Button>
      </form>
      <div className="mt-4 text-center">
        <button
          type="button"
          className={quietLink}
          onClick={() => {
            setError(null);
            setForm('sign_in');
          }}
          disabled={locked}
        >
          I already have an account
        </button>
      </div>
    </div>
  );

  const codeForm = (submitLabel: string) => (
    <form onSubmit={verifyCode} className="mt-6 flex flex-col gap-3">
      <div>
        <label htmlFor="link-code" className={labelClass}>
          8-digit code
        </label>
        <input
          id="link-code"
          className={`mt-1.5 ${fieldClass} text-center font-mono text-base tracking-[0.4em]`}
          inputMode="numeric"
          autoComplete="one-time-code"
          autoFocus
          maxLength={8}
          value={code}
          onChange={e => setCode(e.target.value.replace(/\D/g, ''))}
          required
        />
      </div>
      <Button
        type="submit"
        variant="primary"
        className="w-full justify-center"
        disabled={locked || code.length !== 8}
      >
        {busy ? 'Checking…' : submitLabel}
      </Button>
    </form>
  );

  const differentAddress = (
    <>
      <button
        type="button"
        className={quietLink}
        onClick={chooseDifferentAddress}
        disabled={locked}
      >
        Use a different address
      </button>
      <button
        type="button"
        className={quietLink}
        onClick={chooseSignIn}
        disabled={locked}
        data-link-sign-in
      >
        I already have an account
      </button>
    </>
  );

  /** The two sides "Link these accounts?" names: the Canvas login, and `mine`. */
  const bothAccounts = (mine: { name: string | null; address: string | null }) => {
    const row = (term: string, name: string | null, address: string | null) => (
      <div>
        <dt className="text-xs text-ink-3">{term}</dt>
        <dd className="break-words text-ink-0">
          {name && <bdi>{name}</bdi>}
          {name && address && ', '}
          {address && <bdi>{address}</bdi>}
        </dd>
      </div>
    );
    return (
      <dl className="mt-4 space-y-3 rounded-lg px-4 py-3 text-sm ring-1 ring-line">
        {row('Canvas', data.lmsName, data.lmsEmail)}
        {row('Your Classmoji account', mine.name, mine.address)}
      </dl>
    );
  };

  /**
   * "Link these accounts?" when the link asks whose LMS login it is: both
   * accounts, and the LMS login's email, name or both to type. `mine` is the
   * Classmoji side.
   */
  const askStep = ({
    ask,
    mine,
    note,
    submitLabel,
    busyLabel,
    onSubmit,
  }: {
    ask: Ask;
    mine: { name: string | null; address: string };
    note: ReactNode;
    submitLabel: string;
    busyLabel: string;
    onSubmit: (e: FormEvent) => void;
  }) => {
    const typeIt = (kind: keyof Ask, label: string) => {
      const id = `link-lms-${kind}`;
      return (
        ask[kind] !== null && (
          <div>
            <label htmlFor={id} className={labelClass}>
              {label}
            </label>
            <div
              id={`${id}-shown`}
              className="mt-1.5 break-words rounded-lg border border-line bg-paper px-3.5 py-2 text-sm font-semibold text-ink-0"
            >
              <bdi>{ask[kind]}</bdi>
            </div>
            <input
              id={id}
              aria-describedby={`${id}-shown link-lms-warning`}
              type="text"
              inputMode={kind === 'email' ? 'email' : 'text'}
              className={`mt-2 ${fieldClass}`}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              maxLength={400}
              value={typed[kind]}
              onChange={e => setTyped(t => ({ ...t, [kind]: e.target.value }))}
              required
            />
          </div>
        )
      );
    };
    const answered = Object.values(answerTo(ask, typed)).every(text => text.trim() !== '');
    return (
      <>
        {heading('Link these accounts?')}
        {lead(<>For {classroom}.</>)}
        <div
          id="link-lms-warning"
          role="note"
          className="mt-5 rounded-lg border border-amber-bord bg-amber-bg px-3.5 py-2.5 text-sm text-amber-ink"
        >
          This Canvas login belongs to{' '}
          <span className="break-words font-semibold">
            {data.lmsName && <bdi>{data.lmsName}</bdi>}
            {data.lmsName && data.lmsEmail && ' ('}
            {data.lmsEmail && <bdi>{data.lmsEmail}</bdi>}
            {data.lmsName && data.lmsEmail && ')'}
          </span>
          .{!data.lmsEmail && ' Canvas gave no email address for this login.'} If that isn&rsquo;t
          you, stop here and open the class from your own Canvas.
        </div>
        {bothAccounts(mine)}
        {note && <p className="mt-4 text-sm text-ink-2">{note}</p>}
        {messages}
        <form onSubmit={onSubmit} className="mt-5 flex flex-col gap-4">
          {typeIt('email', "Type this Canvas login's email address:")}
          {typeIt('name', 'Type the name on this Canvas login:')}
          <Button
            type="submit"
            variant="primary"
            className="mt-2 w-full justify-center"
            disabled={locked || !answered}
          >
            {locked ? busyLabel : submitLabel}
          </Button>
          <Button className="-mt-2 w-full justify-center" onClick={cancel} disabled={locked}>
            This isn&rsquo;t me
          </Button>
        </form>
      </>
    );
  };

  let body: ReactNode;
  if (linked) {
    body = (
      <div className="text-center">
        {heading('Your account is ready')}
        <p className="mt-2 text-sm text-ink-2">
          Your other classes are on the Classmoji account you open with {linked.provider}. To see
          them, sign in to Classmoji with {linked.provider}.
        </p>
        <Button
          variant="primary"
          className="mt-6 w-full justify-center"
          onClick={() => leave(linked.redirect)}
          disabled={locked}
        >
          Open the class
        </Button>
      </div>
    );
  } else if (cancelled) {
    body = (
      <div className="text-center">
        {heading('Not linked')}
        <p className="mt-2 text-sm text-ink-2" role="status">
          To link your own account, open the class from your own Canvas. You can close this tab.
        </p>
      </div>
    );
  } else if (ended) {
    body = (
      <div className="text-center">
        {heading('Not linked')}
        <p className="mt-2 text-sm text-ink-2" role="alert">
          {ended.message}
        </p>
        {ended.freshStart && (
          <p className="mt-2 text-sm text-ink-2">To start again, open the class from Canvas.</p>
        )}
      </div>
    );
  } else if (
    step === 'sign_in' &&
    !data.signedIn &&
    data.createOffered &&
    form === 'create' &&
    createAsk
  ) {
    body = askStep({
      ask: createAsk,
      mine: { name: name.trim() || null, address: newEmail },
      note: NEW_ACCOUNT_STAFF_SEE,
      submitLabel: 'Create account',
      busyLabel: 'Creating…',
      onSubmit: e => {
        e.preventDefault();
        void run(() => askThenCreate(answerTo(createAsk, typed)));
      },
    });
  } else if (step === 'sign_in' && !data.signedIn && data.createOffered && form === 'create') {
    body = (
      <>
        {heading('Create a Classmoji account')}
        {lead(
          <>
            Then link it to {lmsSide} for {classroom}.
          </>
        )}
        {messages}
        {createForm}
      </>
    );
  } else if (step === 'sign_in' || step === 'refused') {
    body = (
      <>
        {heading('Link your Classmoji account')}
        {lead(
          <>
            Sign in to your Classmoji account to link it to {lmsSide} for {classroom}.
          </>
        )}
        {step === 'refused' && (
          <div
            role="alert"
            className="mt-4 rounded-lg border border-amber-bord bg-amber-bg px-3.5 py-2.5 text-sm text-amber-ink"
          >
            {data.refusalMessage}
          </div>
        )}
        {messages}
        {signInOptions}
      </>
    );
  } else if (step === 'create_send') {
    body = (
      <>
        {heading('Confirm your address')}
        {lead(
          <>
            We&rsquo;ll send a code to <span className="font-medium text-ink-0">{address}</span>.
          </>
        )}
        {messages}
        <div className="mt-6 flex flex-col items-center gap-3">
          <Button
            variant="primary"
            className="w-full justify-center"
            onClick={sendCode}
            disabled={locked}
          >
            {busy ? 'Sending…' : 'Send the code'}
          </Button>
          {differentAddress}
        </div>
      </>
    );
  } else if (step === 'create_code') {
    body = (
      <>
        {heading('Check your email')}
        {lead(
          <>
            We sent a code to <span className="font-medium text-ink-0">{address}</span>.
          </>
        )}
        <p className="mt-4 text-sm text-ink-2">
          Linking <span className="font-medium text-ink-0">{data.create?.maskedAddress}</span> to{' '}
          {lmsSide} for {classroom}. {NEW_ACCOUNT_STAFF_SEE}
        </p>
        {messages}
        {codeForm('Link and open the class')}
        <div className="mt-4 flex flex-col items-center gap-2">
          <button type="button" className={quietLink} onClick={sendCode} disabled={locked}>
            Send a new code
          </button>
          {differentAddress}
        </div>
      </>
    );
  } else if (step === 'send') {
    body = (
      <>
        {heading('Link your Classmoji account')}
        {lead(
          <>
            Signed in as <span className="font-medium text-ink-0">{data.account?.masked}</span>.
            We&rsquo;ll send a code to prove the account is yours.
          </>
        )}
        {messages}
        <div className="mt-6 flex flex-col items-center gap-3">
          <Button
            variant="primary"
            className="w-full justify-center"
            onClick={sendCode}
            disabled={locked}
          >
            {busy ? 'Sending…' : `Send a code to ${address}`}
          </Button>
          <button
            type="button"
            className={quietLink}
            onClick={() => setLocal(l => ({ ...l, otherAccount: true }))}
          >
            Use another account
          </button>
        </div>
      </>
    );
  } else if (step === 'code') {
    body = (
      <>
        {heading('Check your email')}
        {lead(
          <>
            We sent a code to <span className="font-medium text-ink-0">{address}</span>.
          </>
        )}
        {messages}
        {codeForm('Continue')}
        <div className="mt-4 text-center">
          <button type="button" className={quietLink} onClick={sendCode} disabled={locked}>
            Send a new code
          </button>
        </div>
      </>
    );
  } else if (data.ask) {
    body = askStep({
      ask: data.ask,
      mine: { name: data.account?.name ?? null, address: data.account?.maskedAddress ?? '' },
      note: !data.member && data.account ? `Its staff will see ${data.account.staffSee}.` : null,
      submitLabel: 'Link and open the class',
      busyLabel: 'Linking…',
      onSubmit: e => {
        e.preventDefault();
        void confirm();
      },
    });
  } else {
    body = (
      <>
        {heading('Link these accounts?')}
        {lead(<>For {classroom}.</>)}
        {bothAccounts({
          name: data.account?.name ?? null,
          address: data.account?.masked ?? null,
        })}
        {!data.member && data.account && (
          <p className="mt-4 text-sm text-ink-2">Its staff will see {data.account.staffSee}.</p>
        )}
        {messages}
        <div className="mt-6 flex flex-col gap-2">
          <Button
            variant="primary"
            className="w-full justify-center"
            onClick={confirm}
            disabled={locked}
          >
            {locked ? 'Linking…' : 'Link and open the class'}
          </Button>
          <Button className="w-full justify-center" onClick={cancel} disabled={locked}>
            This isn&rsquo;t me
          </Button>
        </div>
      </>
    );
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-paper p-4">
      <Panel elevated className="w-full max-w-sm p-8">
        <div className="mb-5 flex justify-center">
          <Logo size={40} />
        </div>
        {body}
        {data.otherSignIn && !linked && !cancelled && !ended && (
          <p className="mt-6 text-center text-sm text-ink-2">
            Continuing opens this class from your LMS and ends your other Classmoji sign-in in this
            browser.
          </p>
        )}
      </Panel>
    </main>
  );
};

export default LtiLink;
