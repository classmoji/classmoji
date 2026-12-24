import { useEffect, useState } from 'react';
import { useFetcher, useRevalidator, useSearchParams } from 'react-router';
import { Modal, Button as AntdButton } from 'antd';
import { Button, useCallout } from '@classmoji/ui-components';

import type { MergeConfirmResult, MergePreview } from '@classmoji/auth/account-merge';
import { InlineNotice } from '~/components';
import { SUPPORT_EMAIL } from '~/components/features/support/SupportModal';

/** better-auth's answer when the Github account is on another Classmoji account. */
export const GITHUB_ON_ANOTHER_ACCOUNT = 'account_already_linked_to_different_user';

type Preview = MergePreview | { status: 'refused'; reason: 'signed_out' | 'viewing_as' | 'slow' };
type Confirmed = MergeConfirmResult | { merged: false; reason: 'slow' };

const SUPPORT = (
  <>
    Nothing was changed. Write to{' '}
    <a href={`mailto:${SUPPORT_EMAIL}`} className="underline">
      {SUPPORT_EMAIL}
    </a>{' '}
    and we will sort it out with you.
  </>
);

/** Why there is nothing to confirm, in plain words; `again` offers the Github sign-in once more. */
const REFUSALS: Record<string, { text: React.ReactNode; again?: boolean }> = {
  not_empty: {
    text: (
      <>
        The other account has classes, work, a plan or other sign-ins, so it can&apos;t be merged
        here. {SUPPORT}
      </>
    ),
  },
  current_has_github: {
    text: <>This account already has a different Github account connected. {SUPPORT}</>,
  },
  unavailable: { text: <>That account can&apos;t be merged here. {SUPPORT}</> },
  not_linked: {
    text: 'That Github account isn’t connected to another Classmoji account. Try Connect Github again.',
  },
  same_account: {
    text: 'That Github account is already connected to this account.',
  },
  no_proof: {
    text: 'That confirmation has expired or was already used.',
    again: true,
  },
  expired: {
    text: 'That confirmation has expired or was already used.',
    again: true,
  },
  cancelled: {
    text: 'The Github sign-in was cancelled. Nothing was changed.',
    again: true,
  },
  failed: {
    text: 'Github did not confirm the account. Nothing was changed.',
    again: true,
  },
  slow: { text: 'Too many attempts. Try again in a little while.' },
  viewing_as: {
    text: 'Merging accounts isn’t available while viewing as another user.',
  },
  signed_out: { text: 'Sign in again to continue.' },
};
const UNKNOWN_REFUSAL: { text: React.ReactNode; again?: boolean } = {
  text: <>The accounts could not be merged. {SUPPORT}</>,
};

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

/** Sends the person to sign in to Github again: the proof the account is theirs. */
const ProveWithGithub = ({ from, label }: { from: 'settings' | 'picker'; label: string }) => (
  <form method="post" action="/api/account-merge" className="mt-2">
    <input type="hidden" name="intent" value="start" />
    <input type="hidden" name="from" value={from} />
    <Button type="submit">{label}</Button>
  </form>
);

/**
 * Offers to merge the old, empty account that holds the person's Github
 * account into the one they are signed in to. Shown where "Connect Github"
 * answered that the Github account belongs to another Classmoji account
 * (`offer`), and when the person comes back from the Github sign-in
 * (`?merge=`). The server decides everything: this only says what it will do
 * and asks before it does it.
 */
export const GithubAccountMerge = ({
  from,
  offer,
  className = '',
}: {
  from: 'settings' | 'picker';
  /** Connect Github just answered GITHUB_ON_ANOTHER_ACCOUNT. */
  offer: boolean;
  className?: string;
}) => {
  const [searchParams, setSearchParams] = useSearchParams();
  const merge = searchParams.get('merge');
  const preview = useFetcher<Preview>();
  // Keyed: the picker draws a different copy of this component once the
  // account has a Github account, and that copy must see the answer too.
  const confirm = useFetcher<Confirmed>({ key: 'account-merge-confirm' });
  const revalidator = useRevalidator();
  // Kept once seen: the pages clear `?error=` from the address bar.
  const [offered, setOffered] = useState(offer);
  const [closed, setClosed] = useState(false);
  const [done, setDone] = useState(false);
  const callout = useCallout();

  useEffect(() => {
    if (offer) setOffered(true);
  }, [offer]);

  // Back from Github: ask the server what a confirm would do.
  useEffect(() => {
    if (merge === 'ready' && preview.state === 'idle' && !preview.data) {
      preview.load('/api/account-merge');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [merge]);

  const clearMerge = () => {
    const next = new URLSearchParams(searchParams);
    next.delete('merge');
    setSearchParams(next, { replace: true });
  };

  // Merged: said in a callout, which outlives this component (the page may
  // draw something else once it has a Github account), and the page's loader
  // reads the account again.
  useEffect(() => {
    if (confirm.state !== 'idle' || !confirm.data?.merged || done) return;
    const github = confirm.data.github ? `Github @${confirm.data.github}` : 'Your Github account';
    callout.show({
      variant: 'success',
      title: `${github} is now connected to this account. The other account was deleted.`,
    });
    setDone(true);
    setOffered(false);
    clearMerge();
    revalidator.revalidate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirm.state, confirm.data]);

  if (done) return null;

  // Too many attempts leaves the proof as it is: the dialog stays, and says so.
  const slowDown = confirm.data?.merged === false && confirm.data.reason === 'slow';
  const refusedCode =
    confirm.data && !confirm.data.merged && !slowDown
      ? confirm.data.reason
      : merge && merge !== 'ready'
        ? merge
        : preview.data?.status === 'refused'
          ? preview.data.reason
          : null;
  if (refusedCode) {
    const refusal = Object.hasOwn(REFUSALS, refusedCode) ? REFUSALS[refusedCode] : UNKNOWN_REFUSAL;
    return (
      <InlineNotice tone="error" className={className}>
        {refusal.text}
        {refusal.again && <ProveWithGithub from={from} label="Sign in to Github again" />}
      </InlineNotice>
    );
  }

  if (merge === 'ready') {
    const ready = preview.data?.status === 'ready' ? preview.data : null;
    if (!ready) return <p className={`text-sm text-ink-3 ${className}`}>Checking that account…</p>;
    const github = ready.github ? `@${ready.github}` : 'your Github account';
    const busy = confirm.state !== 'idle';
    return (
      <>
        {closed && (
          <InlineNotice tone="warning" className={className}>
            Nothing was changed.{' '}
            <button
              type="button"
              className="underline cursor-pointer"
              onClick={() => setClosed(false)}
            >
              Review the merge again
            </button>
          </InlineNotice>
        )}
        <Modal
          open={!closed}
          onCancel={() => !busy && setClosed(true)}
          title="Delete the other account and move Github here?"
          width={480}
          footer={[
            <AntdButton key="cancel" disabled={busy} onClick={() => setClosed(true)}>
              Cancel
            </AntdButton>,
            <AntdButton
              key="confirm"
              danger
              type="primary"
              loading={busy}
              onClick={() =>
                confirm.submit(
                  { intent: 'confirm' },
                  { method: 'post', action: '/api/account-merge' }
                )
              }
            >
              Delete that account and move Github
            </AntdButton>,
          ]}
        >
          <p className="text-sm text-ink-1">
            Github {github} is connected to another Classmoji account. You just confirmed with
            Github that it is yours.
          </p>
          <p className="mt-3 text-sm font-medium text-ink-0">
            This account will be permanently deleted:
          </p>
          <dl className="mt-1 rounded-lg bg-page-over px-3 py-2 text-sm text-ink-1">
            <div className="flex gap-2">
              <dt className="text-ink-3">Signs in with</dt>
              <dd>Github {github}</dd>
            </div>
            <div className="flex gap-2">
              <dt className="text-ink-3">Email</dt>
              <dd>{ready.oldAccount.email ?? 'none'}</dd>
            </div>
            {ready.oldAccount.name && (
              <div className="flex gap-2">
                <dt className="text-ink-3">Name</dt>
                <dd>{ready.oldAccount.name}</dd>
              </div>
            )}
            <div className="flex gap-2">
              <dt className="text-ink-3">Created</dt>
              <dd>{formatDate(ready.oldAccount.createdAt)}</dd>
            </div>
          </dl>
          <p className="mt-3 text-sm text-ink-1">
            It has no classes, work or plan, so nothing else is lost. Github {github} then connects
            to the account you are signed in to now, which keeps everything it has.
          </p>
          <p className="mt-3 text-sm font-medium text-ink-0">This cannot be undone.</p>
          {slowDown && (
            <InlineNotice tone="error" className="mt-3">
              {REFUSALS.slow.text} Nothing was changed.
            </InlineNotice>
          )}
        </Modal>
      </>
    );
  }

  if (!offered) return null;
  return (
    <InlineNotice tone="warning" className={className}>
      <p className="font-medium">That Github account is connected to another Classmoji account.</p>
      <p className="mt-1">
        If that account is yours and has nothing in it (no classes, work or plan), you can move its
        Github account to this one. The other account is then deleted for good. First, sign in to
        Github again so we know the account is yours; you will be asked before anything is deleted.
      </p>
      <ProveWithGithub from={from} label="Confirm with Github" />
      <p className="mt-2">
        Not sure, or that account has something you need? Write to{' '}
        <a href={`mailto:${SUPPORT_EMAIL}`} className="underline">
          {SUPPORT_EMAIL}
        </a>{' '}
        instead.
      </p>
    </InlineNotice>
  );
};
