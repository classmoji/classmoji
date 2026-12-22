import { useEffect, useState } from 'react';
import { data, useFetcher } from 'react-router';
import { Avatar, Input, Button, Alert } from 'antd';
import { MailOutlined, UserOutlined } from '@ant-design/icons';
import { IconId } from '@tabler/icons-react';

import useStore from '~/store';
import { TextLink } from '~/components';
import { useCallout, Button as AppButton } from '@classmoji/ui-components';
import { auth, isSessionOpen, isViewingAsAnotherUser } from '@classmoji/auth/server';
import { requireAccountSession } from '~/utils/confinedSession.server';
import { authClient } from '@classmoji/auth/client';
import getPrisma from '@classmoji/database';
import { equalsIgnoringCase } from '@classmoji/database/text-match';
import { ClassmojiService } from '@classmoji/services';
import { requestImpersonator } from '@classmoji/auth/request-impersonator';
import {
  addressCodeCheckMessage,
  bindingForSend,
  burnPendingAddressCodes,
  checkAddressCode,
  readBrowserBinding,
  requestIp,
  sendAddressChangedNotice,
  sendAddressCode,
} from '@classmoji/services/address-code';
import { recordPlatformAudit } from '@classmoji/services/audit';
import { reportError } from '@classmoji/utils/error-report';
import { allowEmailChangeStep, EMAIL_CHANGE_LIMIT_MESSAGE } from '~/utils/emailChangeRate.server';
import { normalizeSchoolId, SCHOOL_ID_MAX_LENGTH } from '~/utils/schoolId';
import { normalizeEmail, INVALID_EMAIL_MESSAGE } from '~/utils/email';
import { ACCOUNT_DETAILS_IMPERSONATION_MESSAGE } from '~/utils/impersonationSession';
import type { Route } from './+types/route';

const MIN_PASSWORD_LENGTH = 8;

const SESSION_ENDED_MESSAGE = 'Your session has ended. Sign in again and retry.';
const EMAIL_IN_USE_MESSAGE = 'This email is already in use by another account.';
const SAME_ADDRESS_MESSAGE = 'That is already your address.';
const NEW_CODE_WRONG = 'The code sent to the new address is invalid or expired. Try resending.';
const CURRENT_CODE_WRONG =
  'The code sent to your current address is invalid or expired. Try resending.';

/** The user's verified address, normalized, or null when they have none yet. */
const verifiedAddressOf = async (userId: string): Promise<string | null> => {
  const user = await getPrisma().user.findUnique({
    where: { id: userId },
    select: { email: true, emailVerified: true },
  });
  return user?.emailVerified && user.email ? user.email.trim().toLowerCase() : null;
};

/**
 * Whether another account already holds `email`: exact, ignoring case
 * (`email` is unique as typed, but two casings of one mailbox are one mailbox).
 */
const heldByAnotherAccount = async (email: string, userId: string): Promise<boolean> =>
  !!(await getPrisma().user.findFirst({
    where: { email: equalsIgnoringCase(email), NOT: { id: userId } },
    select: { id: true },
  }));

/**
 * Account edits, all scoped to the signed-in user's own row (#343):
 *  - update-school-id: the contact detail set once at registration
 *  - send-code: mail a `change-new` code to the NEW address and, when the
 *    account has a verified address, a `change-current` code to that one
 *    (keyed also by the new address; its email names it in full)
 *  - change-email: takes both codes (only the new address's when there is no
 *    verified address yet), uses them up and writes the address;
 *    ClassmojiService.user.update then claims any classroom invite sent to it
 *    (#307). The user's other pending address codes are deleted, the user's
 *    own `address.change` platform row is written, and the old address is
 *    told of the change.
 *  - set-password: add an email+password sign-in to an account that has none
 *    (a Github sign-up). Changing an existing password happens client-side
 *    through better-auth, which checks the current one.
 * The Github account's own email is never touched here.
 *
 * None of them runs while a platform admin is viewing as this user: a
 * password, email or school id set then would be the viewed user's. The check
 * reads the session from both the cookie cache and the database, since
 * set-password's setPassword reads the database and the others use the
 * cached session's user.
 */
export const action = async ({ request }: Route.ActionArgs) => {
  const { userId } = await requireAccountSession(request);
  if (await isViewingAsAnotherUser(request.headers)) {
    return { error: ACCOUNT_DETAILS_IMPERSONATION_MESSAGE };
  }
  const body = (await request.json()) as {
    intent?: string;
    email?: unknown;
    code?: unknown;
    current_code?: unknown;
    school_id?: unknown;
    password?: unknown;
  };

  if (body.intent === 'set-password') {
    const password = typeof body.password === 'string' ? body.password : '';
    if (password.length < MIN_PASSWORD_LENGTH) {
      return { error: `Use at least ${MIN_PASSWORD_LENGTH} characters.` };
    }
    try {
      // Server-only: fails if the account already has a password.
      await auth.api.setPassword({ body: { newPassword: password }, headers: request.headers });
    } catch (error) {
      console.error('[settings] set-password failed', error);
      return { error: 'Could not set a password. Sign in again and retry.' };
    }
    return { passwordSet: true };
  }

  if (body.intent === 'update-school-id') {
    const schoolId = normalizeSchoolId(body.school_id);
    if (schoolId === undefined) {
      return { error: `School ID must be ${SCHOOL_ID_MAX_LENGTH} characters or fewer.` };
    }
    await ClassmojiService.user.update(userId, { school_id: schoolId });
    return { schoolIdSaved: true };
  }

  const email = normalizeEmail(body.email);
  if (!email) {
    return { error: INVALID_EMAIL_MESSAGE };
  }

  // The two email change steps are rate limited per user, before either runs
  // (emailChangeRate.server.ts). `limited` says nothing about a code, so the
  // page keeps whatever step it is on.
  if (
    (body.intent === 'send-code' || body.intent === 'change-email') &&
    !(await allowEmailChangeStep(userId))
  ) {
    return { error: EMAIL_CHANGE_LIMIT_MESSAGE, limited: true };
  }

  if (body.intent === 'send-code') {
    // Refuse an address another account already holds, before spending a code on it.
    if (await heldByAnotherAccount(email, userId)) return { error: EMAIL_IN_USE_MESSAGE };
    const current = await verifiedAddressOf(userId);
    if (current === email) return { error: SAME_ADDRESS_MESSAGE };
    const { binding, setCookie } = bindingForSend(request);
    const cookie = { headers: { 'Set-Cookie': setCookie } };
    const toNew = await sendAddressCode({ purpose: 'change-new', userId, address: email, binding });
    // Over a send limit: say why. Three sends to this address already went
    // out, so a code is live and the code step stays open.
    if (!toNew.sent) {
      return { error: toNew.error, ...(toNew.reason === 'address_limit' && { codeSent: true }) };
    }
    if (current) {
      const toCurrent = await sendAddressCode({
        purpose: 'change-current',
        userId,
        address: current,
        newAddress: email,
        binding,
      });
      if (!toCurrent.sent) {
        return data({ error: toCurrent.error, codeSent: true, currentCodeSentTo: current }, cookie);
      }
    }
    return data({ codeSent: true, currentCodeSentTo: current }, cookie);
  }

  if (body.intent === 'change-email') {
    if (!(await isSessionOpen(request, userId))) return { error: SESSION_ENDED_MESSAGE };
    if (await heldByAnotherAccount(email, userId)) return { error: EMAIL_IN_USE_MESSAGE };
    const current = await verifiedAddressOf(userId);
    if (current === email) return { error: SAME_ADDRESS_MESSAGE };
    const binding = readBrowserBinding(request);
    const ip = requestIp(request);
    const newCode = { purpose: 'change-new' as const, userId, address: email, binding, ip };
    const currentCode = current
      ? {
          purpose: 'change-current' as const,
          userId,
          address: current,
          newAddress: email,
          binding,
          ip,
        }
      : null;

    // Each code is checked first (a wrong one is a try, a right one uses
    // none), and only when both pass are they used up, so a mistyped second
    // code does not cost the first.
    const newCheck = await checkAddressCode({ ...newCode, code: body.code, mode: 'peek' });
    if (!newCheck.ok) {
      return {
        error: newCheck.reason === 'wrong' ? NEW_CODE_WRONG : addressCodeCheckMessage(newCheck),
      };
    }
    if (currentCode) {
      const currentCheck = await checkAddressCode({
        ...currentCode,
        code: body.current_code,
        mode: 'peek',
      });
      if (!currentCheck.ok) {
        return {
          error:
            currentCheck.reason === 'wrong'
              ? CURRENT_CODE_WRONG
              : addressCodeCheckMessage(currentCheck),
        };
      }
    }
    // Another account may have taken the address while the codes were
    // checked: asked again before either code is used.
    if (await heldByAnotherAccount(email, userId)) return { error: EMAIL_IN_USE_MESSAGE };
    const used = await checkAddressCode({ ...newCode, code: body.code, mode: 'consume' });
    const usedCurrent = currentCode
      ? await checkAddressCode({ ...currentCode, code: body.current_code, mode: 'consume' })
      : used;
    if (!used.ok || !usedCurrent.ok) return { error: NEW_CODE_WRONG };

    // An invite for the new address is claimed here; each membership it
    // creates is recorded for this person.
    try {
      await ClassmojiService.user.update(
        userId,
        { email, emailVerified: true },
        {
          inviteClaim: {
            tool: 'web:roster.invite_email',
            impersonatedBy: await requestImpersonator(request),
          },
        }
      );
    } catch (error) {
      // Taken by another account after the check above (the unique index):
      // answered as a taken address. Both codes name that address, so none
      // of them could have changed to it anyway.
      if ((error as { code?: unknown } | null)?.code === 'P2002') {
        return { error: EMAIL_IN_USE_MESSAGE };
      }
      throw error;
    }
    await burnPendingAddressCodes(userId);
    // The person's own row, ids only (never an address).
    await recordPlatformAudit({
      actor_id: userId,
      action: 'address.change',
      target_type: 'user',
      target_id: userId,
      classroom_id: null,
      data: { tool: 'web:settings.address_change', first_address: !current },
    });
    if (current) {
      try {
        await sendAddressChangedNotice(current, email);
      } catch (error) {
        reportError(error, { surface: 'settings.address_change_notice' });
      }
    }
    return { changed: true };
  }

  return { error: 'Unknown action.' };
};

const readOnlyInput = 'h-12 rounded-md cursor-not-allowed';

/** Label on the left, an action or marker on the right, input below. */
const FieldRow = ({
  htmlFor,
  label,
  aside,
  children,
}: {
  htmlFor: string;
  label: string;
  aside?: React.ReactNode;
  children: React.ReactNode;
}) => (
  <div className="mb-6">
    <div className="flex items-center justify-between mb-2 min-h-6">
      <label htmlFor={htmlFor} className="text-ink-1 font-medium text-sm">
        {label}
      </label>
      {aside}
    </div>
    {children}
  </div>
);

const SettingsGeneral = () => {
  const { user, setUser } = useStore();

  const codeFetcher = useFetcher<{
    codeSent?: boolean;
    currentCodeSentTo?: string | null;
    limited?: boolean;
    error?: string;
  }>();
  const saveFetcher = useFetcher<{ changed?: boolean; error?: string }>();
  const callout = useCallout();
  const schoolIdFetcher = useFetcher<{ schoolIdSaved?: boolean; error?: string }>();
  const [schoolId, setSchoolId] = useState('');
  const schoolIdDirty = schoolId.trim() !== (user?.school_id ?? '');
  const savingSchoolId = schoolIdFetcher.state !== 'idle';
  const [editing, setEditing] = useState(false);
  const [newEmail, setNewEmail] = useState('');
  const [code, setCode] = useState('');
  // With a verified address, the change also takes the code sent to it.
  const [currentCode, setCurrentCode] = useState('');
  const [currentCodeSentTo, setCurrentCodeSentTo] = useState<string | null>(null);
  const [changedTo, setChangedTo] = useState<string | null>(null);
  // The code step opens when a code is sent and stays open through a refused
  // Resend that says nothing about the code (`limited`); a send refused for
  // another reason closes it unless a code is still live (`codeSent`).
  const [codeSent, setCodeSent] = useState(false);
  // The error shown is the one of the request that finished last.
  const [lastAnswer, setLastAnswer] = useState<'code' | 'save' | null>(null);

  // Cancel is disabled while a send or a verify is in flight, so no answer
  // arrives after a Cancel. A Resend can still answer after a verify saved the
  // change and closed the editor: that answer is not shown, so the next edit
  // starts clean. `editing` is read, not tracked, so reopening the editor does
  // not replay an old answer.
  useEffect(() => {
    if (codeFetcher.state !== 'idle' || !codeFetcher.data || !editing) return;
    setLastAnswer('code');
    if (codeFetcher.data.codeSent) {
      setCodeSent(true);
      if (codeFetcher.data.currentCodeSentTo !== undefined) {
        setCurrentCodeSentTo(codeFetcher.data.currentCodeSentTo);
      }
    } else if (!codeFetcher.data.limited) setCodeSent(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [codeFetcher.state, codeFetcher.data]);

  useEffect(() => {
    if (saveFetcher.state === 'idle' && saveFetcher.data) setLastAnswer('save');
  }, [saveFetcher.state, saveFetcher.data]);

  const error =
    lastAnswer === 'save'
      ? saveFetcher.data?.error
      : lastAnswer === 'code'
        ? codeFetcher.data?.error
        : undefined;
  const sending = codeFetcher.state !== 'idle';
  const saving = saveFetcher.state !== 'idle';
  const codesReady =
    code.trim().length === 8 && (!currentCodeSentTo || currentCode.trim().length === 8);

  // Seed the editable field once user data is in the store (after hydration).
  useEffect(() => {
    if (user) setSchoolId(user.school_id ?? '');
  }, [user]);

  // Confirm a School ID save out loud, and write it into the store so the
  // field reads as clean at once rather than after the root loader refreshes.
  useEffect(() => {
    if (schoolIdFetcher.state !== 'idle' || !schoolIdFetcher.data?.schoolIdSaved) return;
    const value = schoolId.trim();
    if (user) setUser({ ...user, school_id: value || null });
    callout.show({
      variant: 'success',
      title: value ? `School ID saved as ${value}.` : 'School ID cleared.',
      autoDismissMs: 4000,
    });
    // `callout` is stable per CalloutProvider; `schoolId` is read, not tracked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schoolIdFetcher.state, schoolIdFetcher.data]);

  // Saved: close the editor. The root loader revalidates and the store picks up
  // the new address; `changedTo` keeps the confirmation on screen meanwhile.
  useEffect(() => {
    if (saveFetcher.state === 'idle' && saveFetcher.data?.changed) {
      const email = newEmail.trim();
      setChangedTo(email);
      if (user) setUser({ ...user, email });
      setEditing(false);
      setNewEmail('');
      setCode('');
      setCurrentCode('');
      setCurrentCodeSentTo(null);
      setCodeSent(false);
      setLastAnswer(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saveFetcher.state, saveFetcher.data]);

  const submit = (intent: 'send-code' | 'change-email') => {
    const fetcher = intent === 'send-code' ? codeFetcher : saveFetcher;
    fetcher.submit(
      { intent, email: newEmail, code, current_code: currentCode },
      { method: 'POST', encType: 'application/json' }
    );
  };

  const saveSchoolId = () =>
    schoolIdFetcher.submit(
      { intent: 'update-school-id', school_id: schoolId },
      { method: 'POST', encType: 'application/json' }
    );

  const cancelEdit = () => {
    setEditing(false);
    setNewEmail('');
    setCode('');
    setCurrentCode('');
    setCurrentCodeSentTo(null);
    setCodeSent(false);
    setLastAnswer(null);
  };

  return (
    <div className="w-2/3">
      <div>
        {/* Profile Header */}
        <div className="flex items-start gap-6 mb-8">
          <div className="relative">
            <Avatar
              src={user?.avatar_url}
              size={120}
              className="shadow-sm"
              style={{
                border: '4px solid var(--line)',
              }}
            />
          </div>
          <div className="flex-1">
            <h3 className="text-lg font-semibold text-ink-0 mb-2">{user?.name || 'User Name'}</h3>
            {/* Git usernames live under Connections, one per connected account. */}
            <p className="text-ink-2 text-base mb-3">{user?.email}</p>
          </div>
        </div>

        <div className="border-t border-line my-8"></div>

        {/* Form Section */}
        <div>
          <h4
            data-onboarding="settings-general"
            className="text-base font-semibold text-ink-0 mb-6"
          >
            Profile Information
          </h4>

          {changedTo && (
            <Alert
              type="success"
              showIcon
              closable={{ onClose: () => setChangedTo(null) }}
              // Inline: antd's own margin rule outranks a Tailwind utility here.
              style={{ marginBottom: 32 }}
              title={`Email updated to ${changedTo}.`}
              description="Any classroom invitations sent to this address have been added to your account."
            />
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <FieldRow htmlFor="account-name" label="Full Name">
              <Input
                id="account-name"
                readOnly
                variant="filled"
                value={user?.name ?? ''}
                prefix={<UserOutlined className="text-ink-3" />}
                className={readOnlyInput}
              />
            </FieldRow>

            <FieldRow
              htmlFor="account-email"
              label="Email Address"
              aside={
                !editing && (
                  <TextLink className="text-xs font-medium" onClick={() => setEditing(true)}>
                    Change
                  </TextLink>
                )
              }
            >
              <Input
                id="account-email"
                readOnly
                variant="filled"
                value={user?.email ?? ''}
                prefix={<MailOutlined className="text-ink-3" />}
                className={readOnlyInput}
              />
            </FieldRow>

            {/* School ID: the one plain editable field, saved on its own (#343). */}
            <FieldRow
              htmlFor="school-id"
              label="School ID"
              aside={
                schoolIdDirty || savingSchoolId ? (
                  <Button
                    size="small"
                    type="primary"
                    onClick={saveSchoolId}
                    loading={savingSchoolId}
                  >
                    Save
                  </Button>
                ) : null
              }
            >
              <Input
                id="school-id"
                prefix={<IconId size={16} className="text-ink-3" />}
                placeholder="Your student ID"
                maxLength={SCHOOL_ID_MAX_LENGTH}
                value={schoolId}
                onChange={e => setSchoolId(e.target.value)}
                onPressEnter={() => schoolIdDirty && !savingSchoolId && saveSchoolId()}
                status={schoolIdFetcher.data?.error ? 'error' : undefined}
                className="h-12 rounded-md"
              />
              {schoolIdFetcher.data?.error && (
                <p className="text-xs text-red-500 dark:text-red-400 mt-1">
                  {schoolIdFetcher.data.error}
                </p>
              )}
            </FieldRow>
          </div>

          {editing && (
            <div className="mt-8 mb-8">
              <p className="text-sm font-semibold text-ink-0 mb-1">Change email address</p>
              <p className="text-sm text-ink-3 mb-4">
                We will send a code to the new address, and one to your current address, to confirm
                the change. Classroom invitations sent to the new address are picked up
                automatically once it is verified.
              </p>

              {error && <Alert type="error" showIcon title={error} className="mb-4" />}

              <div className="flex flex-col gap-3 max-w-md">
                <div className="flex gap-2">
                  <Input
                    type="email"
                    autoFocus
                    prefix={<MailOutlined className="text-ink-3" />}
                    placeholder="new.email@university.edu"
                    value={newEmail}
                    readOnly={codeSent}
                    onChange={e => setNewEmail(e.target.value)}
                    onPressEnter={() => !codeSent && newEmail && submit('send-code')}
                  />
                  {!codeSent && (
                    <Button
                      onClick={() => submit('send-code')}
                      loading={sending}
                      disabled={!newEmail}
                    >
                      Send code
                    </Button>
                  )}
                </div>

                {codeSent && (
                  <div className="flex flex-col gap-3">
                    {currentCodeSentTo && (
                      <div>
                        <label
                          htmlFor="current-address-code"
                          className="block text-xs text-ink-2 mb-1"
                        >
                          Code sent to {currentCodeSentTo}
                        </label>
                        <Input
                          id="current-address-code"
                          placeholder="8-digit code"
                          maxLength={8}
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          value={currentCode}
                          onChange={e => setCurrentCode(e.target.value)}
                        />
                      </div>
                    )}
                    <div>
                      <label htmlFor="new-address-code" className="block text-xs text-ink-2 mb-1">
                        Code sent to {newEmail.trim()}
                      </label>
                      <Input
                        id="new-address-code"
                        placeholder="8-digit code"
                        maxLength={8}
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        value={code}
                        onChange={e => setCode(e.target.value)}
                        onPressEnter={() => codesReady && submit('change-email')}
                      />
                    </div>
                    <div className="flex gap-2">
                      <Button
                        type="primary"
                        onClick={() => submit('change-email')}
                        loading={saving}
                        disabled={!codesReady}
                      >
                        Verify and save
                      </Button>
                      <Button type="text" onClick={() => submit('send-code')} loading={sending}>
                        Resend
                      </Button>
                    </div>
                  </div>
                )}

                <div>
                  <AppButton
                    variant="ghost"
                    className="btn-sm"
                    onClick={cancelEdit}
                    disabled={sending || saving}
                  >
                    Cancel
                  </AppButton>
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="border-t border-line my-8"></div>

        <PasswordSection />
      </div>
    </div>
  );
};

/** Email+password sign-in: set a first password, or change the current one. */
const PasswordSection = () => {
  const { user } = useStore();
  const passwordFetcher = useFetcher<{ passwordSet?: boolean; error?: string }>();
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [changing, setChanging] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (passwordFetcher.data?.passwordSet) {
      setPassword('');
      setConfirmPassword('');
      setMessage({ type: 'success', text: `You can now sign in with ${user?.email}.` });
    } else if (passwordFetcher.data?.error) {
      setMessage({ type: 'error', text: passwordFetcher.data.error });
    }
  }, [passwordFetcher.data, user?.email]);

  const passwordsMatch = password === confirmPassword;
  const passwordReady = password.length >= MIN_PASSWORD_LENGTH && passwordsMatch;

  const setNewPassword = () =>
    passwordFetcher.submit(
      { intent: 'set-password', password },
      { method: 'POST', encType: 'application/json' }
    );

  const changePassword = async () => {
    setChanging(true);
    const { error } = await authClient.changePassword({
      currentPassword,
      newPassword: password,
      revokeOtherSessions: true,
    });
    setChanging(false);
    if (error) {
      setMessage({ type: 'error', text: error.message || 'Could not change your password.' });
      return;
    }
    setPassword('');
    setConfirmPassword('');
    setCurrentPassword('');
    setMessage({ type: 'success', text: 'Password changed.' });
  };

  return (
    <div>
      <h4 className="text-base font-semibold text-ink-0 mb-1">Password</h4>
      <p className="text-sm text-ink-3 mb-6">
        {user?.has_password
          ? `Sign in with ${user.email} and your password.`
          : `Add a password to also sign in with ${user?.email ?? 'your email'}.`}
      </p>

      {message && (
        <Alert
          type={message.type}
          showIcon
          closable={{ onClose: () => setMessage(null) }}
          style={{ marginBottom: 24 }}
          title={message.text}
        />
      )}

      <div className="flex flex-col gap-3 max-w-md">
        {user?.has_password && (
          <Input.Password
            placeholder="Current password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={e => setCurrentPassword(e.target.value)}
          />
        )}
        <Input.Password
          placeholder={`New password (${MIN_PASSWORD_LENGTH}+ characters)`}
          autoComplete="new-password"
          value={password}
          onChange={e => setPassword(e.target.value)}
        />
        <Input.Password
          placeholder="Confirm new password"
          autoComplete="new-password"
          value={confirmPassword}
          onChange={e => setConfirmPassword(e.target.value)}
          status={confirmPassword && !passwordsMatch ? 'error' : undefined}
        />
        {confirmPassword && !passwordsMatch && (
          <p className="text-xs text-red-500 dark:text-red-400">The passwords do not match.</p>
        )}
        <div>
          {user?.has_password ? (
            <Button
              onClick={changePassword}
              loading={changing}
              disabled={!passwordReady || !currentPassword}
            >
              Change password
            </Button>
          ) : (
            <Button
              onClick={setNewPassword}
              loading={passwordFetcher.state !== 'idle'}
              disabled={!passwordReady || !user?.email}
            >
              Set password
            </Button>
          )}
        </div>
      </div>
    </div>
  );
};

export default SettingsGeneral;
