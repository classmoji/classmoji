import { useState, useEffect } from 'react';
import { GitlabLogo } from '~/components/ui/display/GitlabLogo';
import WithAddon from '~/components/ui/inputs/WithAddon';
import { Button, Form, Input, Spin, Card, Alert, Space } from 'antd';
import { data, redirect, useFetcher, useNavigate } from 'react-router';
import { UserOutlined, MailOutlined, GithubOutlined, CheckCircleFilled } from '@ant-design/icons';
import { IconId, IconInfoCircle } from '@tabler/icons-react';

import type { Route } from './+types/route';
import { Logo } from '@classmoji/ui-components';
import { SUPPORT_EMAIL } from '~/components/features/support/SupportModal';
import { getAuthSession, isViewingAsAnotherUser } from '@classmoji/auth/server';
import getPrisma, { GIT_IDENTITY, whereGitUsername } from '@classmoji/database';
import { equalsIgnoringCase } from '@classmoji/database/text-match';
import { generateId, gitUsername } from '@classmoji/utils';
import { safeReturnPath } from '@classmoji/utils/return-path';
import { ClassmojiService } from '@classmoji/services';
import { LAUNCH_ONLY_REFUSED_MESSAGE } from '@classmoji/services/launch-only';
import {
  addressCodeCheckMessage,
  bindingForSend,
  checkAddressCode,
  readBrowserBinding,
  requestIp,
  sendAddressCode,
} from '@classmoji/services/address-code';
import {
  verifyInviteToken,
  verifyStaffInviteToken,
  inviteTokenMatchesEmail,
} from '@classmoji/auth/invite-token';
import { signOut } from '@classmoji/auth/client';
import { requestImpersonator } from '@classmoji/auth/request-impersonator';
import { normalizeEmail, INVALID_EMAIL_MESSAGE } from '~/utils/email';
import { ACCOUNT_DETAILS_IMPERSONATION_MESSAGE } from '~/utils/impersonationSession';

/** The answer to an account that already has a verified address, to every intent but `set-name`. */
export const ALREADY_VERIFIED_MESSAGE =
  'Your account already has a verified address. Change it in account settings.';
const NAME_MAX_LENGTH = 200;

/** Another account has this address (however it is cased). */
const heldByAnotherAccount = async (email: string, userId: string): Promise<boolean> =>
  !!(await getPrisma().user.findFirst({
    where: { email: equalsIgnoringCase(email), NOT: { id: userId } },
    select: { id: true },
  }));

/** Where to go once registered: a same-site path from `?next=`, else the picker. */
const safeNext = (value: unknown): string => safeReturnPath(value, '/select-organization');

export const loader = async ({ request }: Route.LoaderArgs) => {
  const authData = await getAuthSession(request);
  if (!authData?.userId) return redirect('/');

  const url = new URL(request.url);
  const next = safeNext(url.searchParams.get('next'));

  const user = await getPrisma().user.findUnique({
    where: { id: authData.userId },
    include: GIT_IDENTITY,
  });
  if (!user) return redirect('/');
  const githubLogin = gitUsername(user, 'GITHUB');

  // An account can have a confirmed address and no name (a code confirmed the
  // address, and nobody gave a name): it is asked for the name only.
  const confirmedEmail = user.emailVerified ? user.email : null;
  // Already registered: nothing to do here.
  if (confirmedEmail && user.name?.trim()) return redirect(next);

  // In local dev, skip the registration form entirely — auto-register using GitHub profile data.
  // Gated on an explicit allow flag in addition to NODE_ENV to avoid a misconfigured
  // production (NODE_ENV unset) silently turning into a no-form auto-register backdoor.
  if (
    process.env.NODE_ENV === 'development' &&
    process.env.ENABLE_DEV_AUTO_REGISTER === 'true' &&
    githubLogin
  ) {
    const email = (user.email || `${githubLogin}@dev.local`).toLowerCase();
    await getPrisma().user.update({
      where: { id: user.id },
      data: {
        email,
        emailVerified: true,
        name: user.name || githubLogin,
        school_id: user.school_id || 'dev',
      },
    });
    const hasSubscription = await getPrisma().subscription.count({ where: { user_id: user.id } });
    if (!hasSubscription) {
      await getPrisma().subscription.create({
        data: { id: String(generateId()), tier: 'PRO', user_id: user.id },
      });
    }

    // Auto-join the dev classroom as OWNER + ASSISTANT + STUDENT
    const devClassroom = await getPrisma().classroom.findFirst({
      where: { slug: 'classmoji-dev-winter-2025' },
      include: {
        repositories: {
          include: {
            assignments: { orderBy: { created_at: 'asc' } },
          },
        },
      },
    });
    if (devClassroom) {
      for (const role of ['OWNER', 'ASSISTANT', 'STUDENT']) {
        await getPrisma().classroomMembership.upsert({
          where: {
            classroom_id_user_id_role: {
              classroom_id: devClassroom.id,
              user_id: user.id,
              role: role as 'OWNER' | 'ASSISTANT' | 'STUDENT',
            },
          },
          update: {},
          create: {
            classroom_id: devClassroom.id,
            user_id: user.id,
            role: role as 'OWNER' | 'ASSISTANT' | 'STUDENT',
            has_accepted_invite: true,
          },
        });
      }

      // Seed student data for the real user so the student view is non-empty
      const helloWorldModule = devClassroom.repositories.find(m => m.title === 'hello-world');
      const [assignment1, assignment2] = helloWorldModule?.assignments ?? [];
      const fakeTA = await getPrisma().user.findFirst({ where: whereGitUsername('fake-ta') });

      if (helloWorldModule && assignment1 && fakeTA) {
        // Repo for the real user
        const repo = await getPrisma().gitRepo.upsert({
          where: {
            provider_provider_id: {
              provider: 'GITHUB',
              provider_id: `fake-repo-${githubLogin}`,
            },
          },
          update: {},
          create: {
            classroom_id: devClassroom.id,
            repository_id: helloWorldModule.id,
            provider: 'GITHUB',
            provider_id: `fake-repo-${githubLogin}`,
            name: `${githubLogin}-hello-world`,
            student_id: user.id,
          },
        });

        // Part 1: closed + graded ⭐
        const repoAssignment1 = await getPrisma().gitRepoAssignment.upsert({
          where: {
            provider_provider_id: {
              provider: 'GITHUB',
              provider_id: `fake-issue-${githubLogin}`,
            },
          },
          update: {},
          create: {
            git_repo_id: repo.id,
            assignment_id: assignment1.id,
            provider: 'GITHUB',
            provider_id: `fake-issue-${githubLogin}`,
            provider_issue_number: 999,
            status: 'CLOSED',
          },
        });

        const existingGrade = await getPrisma().assignmentGrade.findFirst({
          where: { git_repo_assignment_id: repoAssignment1.id },
        });
        if (!existingGrade) {
          await getPrisma().assignmentGrade.create({
            data: {
              git_repo_assignment_id: repoAssignment1.id,
              grader_id: fakeTA.id,
              emoji: '⭐',
            },
          });
          await getPrisma().tokenTransaction.create({
            data: {
              classroom_id: devClassroom.id,
              student_id: user.id,
              git_repo_assignment_id: repoAssignment1.id,
              amount: 110,
              type: 'GAIN',
              balance_after: 110,
            },
          });
        }

        // Part 2: open (unsubmitted) — something still to do as a student
        if (assignment2) {
          await getPrisma().gitRepoAssignment.upsert({
            where: {
              provider_provider_id: {
                provider: 'GITHUB',
                provider_id: `fake-issue-p2-${githubLogin}`,
              },
            },
            update: {},
            create: {
              git_repo_id: repo.id,
              assignment_id: assignment2.id,
              provider: 'GITHUB',
              provider_id: `fake-issue-p2-${githubLogin}`,
              provider_issue_number: 998,
              status: 'OPEN',
            },
          });
        }
      }
    }
    return redirect(next);
  }

  // From the roster invite link (#343). Opening that mail already proved the
  // address, so the token stands in for the code — for that address only. A
  // token that fails to verify is simply ignored and the code flow applies.
  const inviteToken = url.searchParams.get('invite');
  const invite = inviteToken ? verifyInviteToken(inviteToken) : null;

  return {
    githubLogin,
    gitlabLogin: gitUsername(user, 'GITLAB'),
    name: user.name,
    // A Github sign-up arrives with its Github email; it still needs a code.
    suggestedEmail: invite?.email ?? user.email ?? null,
    invitedEmail: invite?.email ?? null,
    inviteToken: invite ? inviteToken : null,
    // Theirs works with any address, unlike being added to a class as a student.
    invitedAsStaff: verifyStaffInviteToken(inviteToken) !== null,
    confirmedEmail,
    next,
  };
};

/** The form, begun again from the email when another one is chosen. */
const Registration = ({ loaderData }: Route.ComponentProps) => {
  const [startedOver, setStartedOver] = useState(0);
  return (
    <RegistrationForm
      key={startedOver}
      loaderData={
        startedOver > 0
          ? { ...loaderData, suggestedEmail: null, invitedEmail: null, inviteToken: null }
          : loaderData
      }
      onDifferentEmail={() => setStartedOver(count => count + 1)}
    />
  );
};

const RegistrationForm = ({
  loaderData,
  onDifferentEmail,
}: Pick<Route.ComponentProps, 'loaderData'> & { onDifferentEmail: () => void }) => {
  const {
    invitedAsStaff,
    githubLogin,
    gitlabLogin,
    name,
    suggestedEmail,
    invitedEmail,
    inviteToken,
    confirmedEmail,
    next,
  } = loaderData;
  // The provider username shown (display only; the server never reads it back).
  const gitLogin = githubLogin ?? gitlabLogin;
  const isGitLab = !githubLogin && Boolean(gitlabLogin);
  const fetcher = useFetcher();
  const codeFetcher = useFetcher();
  const verifyFetcher = useFetcher();
  const navigate = useNavigate();
  const [form] = Form.useForm();
  // An invite token pre-verifies the invited address. Choosing a different
  // address drops it, and the code flow takes over for the new one.
  const [verifiedEmail, setVerifiedEmail] = useState<string | null>(
    confirmedEmail ?? (inviteToken ? invitedEmail : null)
  );

  const codeSent = codeFetcher.data?.codeSent === true;
  const emailVerified = verifyFetcher.data?.verified === true || verifiedEmail !== null;
  const verifyError = verifyFetcher.data?.verifyError;
  const codeError = codeFetcher.data?.error;

  const isSubmitting = ['submitting', 'loading'].includes(fetcher.state);
  const actionError = fetcher.data?.error;
  // The address is theirs, and on another account of theirs.
  const emailInUse = verifyFetcher.data?.emailInUse === true || fetcher.data?.emailInUse === true;

  // Handle successful registration redirect
  useEffect(() => {
    if (fetcher.state === 'idle' && fetcher.data && !fetcher.data.error && !emailInUse) {
      navigate(next);
    }
  }, [fetcher.state, fetcher.data, emailInUse, navigate, next]);

  const handleSendCode = () => {
    const email = form.getFieldValue('email');
    if (!email) {
      form.validateFields(['email']);
      return;
    }
    codeFetcher.submit(
      { intent: 'send-code', email },
      { method: 'POST', encType: 'application/json' }
    );
  };

  const handleVerify = () => {
    const email = form.getFieldValue('email');
    const code = form.getFieldValue('code');
    verifyFetcher.submit(
      { intent: 'verify-code', email, code },
      { method: 'POST', encType: 'application/json' }
    );
  };

  // Track verified email to re-send code if email changes
  if (verifyFetcher.data?.verified && !verifiedEmail) {
    setVerifiedEmail(form.getFieldValue('email'));
  }

  const onFinish = (values: Record<string, string>) => {
    fetcher.submit(
      confirmedEmail
        ? { intent: 'set-name', name: values.name, next }
        : { ...values, intent: 'register', invite_token: inviteToken, next },
      {
        method: 'POST',
        encType: 'application/json',
      }
    );
  };

  return (
    <div className="min-h-screen bg-[var(--bg-page)] flex flex-col items-center justify-center p-4">
      <div className="w-full max-w-md">
        {/* Header */}
        <div className="text-center mb-6">
          <div className="flex justify-center mb-4">
            <Logo size={48} />
          </div>
          <h1 className="text-xl font-semibold mb-2 text-ink-0">
            {confirmedEmail ? 'What’s your name?' : 'Create Your Account'}
          </h1>
          <p className="text-ink-2 text-sm">
            {confirmedEmail
              ? 'It’s how your instructors and classmates know you.'
              : 'Complete your profile to get started'}
          </p>
        </div>

        {/* Main Form Card */}
        <Card className="shadow-xs border border-line" styles={{ body: { padding: '24px' } }}>
          <Spin
            spinning={isSubmitting && !confirmedEmail}
            description="Setting up your account..."
            fullscreen
          />

          {actionError && (
            <Alert title={actionError} type="error" showIcon style={{ marginBottom: 12 }} />
          )}

          {emailInUse && (
            <Alert
              type="warning"
              showIcon
              title="Another Classmoji account already uses this email"
              description={
                <div className="flex flex-col gap-3">
                  <p className="m-0">
                    Use a different email for this account
                    {gitLogin ? ` (@${gitLogin})` : ''}. Any classes on it stay with it.
                  </p>
                  <p className="m-0">
                    To use this email here instead, sign out, sign in with this email, and change
                    that account&apos;s email in Settings. Then come back with{' '}
                    {isGitLab ? 'Gitlab' : 'Github'}.
                  </p>
                  <p className="m-0">
                    If neither works for you, contact support at{' '}
                    <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button type="primary" className="!text-white" onClick={onDifferentEmail}>
                      Use a different email
                    </Button>
                    <Button
                      onClick={async () => {
                        await signOut();
                        window.location.href = window.location.origin;
                      }}
                    >
                      Sign out
                    </Button>
                  </div>
                </div>
              }
            />
          )}

          <Form
            form={form}
            layout="vertical"
            onFinish={onFinish}
            size="middle"
            initialValues={{
              login: gitLogin ?? undefined,
              email: suggestedEmail ?? undefined,
              name: name ?? undefined,
            }}
            disabled={isSubmitting}
            // Kept mounted: the fetchers above read its fields.
            className={emailInUse ? 'hidden' : undefined}
          >
            {/* Which address to use: a roster match needs the one the instructor
                pasted; an invite link works with any. */}
            {!emailVerified && !invitedAsStaff && (
              <div className="mb-4 flex items-start gap-2.5 rounded-lg bg-sky-50 dark:bg-sky-950/40 ring-1 ring-sky-200 dark:ring-sky-900 px-3.5 py-3">
                <IconInfoCircle
                  size={18}
                  aria-hidden="true"
                  className="mt-px shrink-0 text-sky-700 dark:text-sky-300"
                />
                <p className="m-0 text-[13px] leading-snug text-ink-1">
                  <span className="font-semibold">Added by your instructor?</span> Use the email
                  they added you with, and your classes will be waiting.
                </p>
              </div>
            )}

            {/* Email + Send Code */}
            <Form.Item
              label={
                <span className="flex items-center gap-2 font-medium text-ink-1 text-sm">
                  <MailOutlined />
                  Email
                  {emailVerified && <CheckCircleFilled style={{ color: '#22c55e' }} />}
                </span>
              }
              required
              className="mb-3"
            >
              {/* The field is its own Form.Item so the Input is the direct child
                  and receives the form value. Wrapped in Space.Compact it did
                  not: the value landed on Compact's div, so typing worked but a
                  prefilled address (invite link) never showed. */}
              <Space.Compact style={{ width: '100%' }}>
                <Form.Item
                  name="email"
                  noStyle
                  rules={[
                    { required: true, message: 'Please enter your email' },
                    { type: 'email', message: 'Please enter a valid email address' },
                  ]}
                >
                  <Input
                    placeholder="you@example.com"
                    prefix={<MailOutlined className="text-ink-3" />}
                    readOnly={emailVerified}
                    className={emailVerified ? 'bg-page-over' : ''}
                  />
                </Form.Item>
                {!emailVerified && (
                  <Button onClick={handleSendCode} loading={codeFetcher.state === 'submitting'}>
                    {codeSent ? 'Resend' : 'Send Code'}
                  </Button>
                )}
              </Space.Compact>
              {codeError && (
                <div className="text-red-500 text-xs mt-1" role="alert">
                  {codeError}
                </div>
              )}
            </Form.Item>

            {inviteToken && !confirmedEmail && emailVerified && (
              <p className="-mt-1 mb-4 text-xs text-ink-3">
                Verified through your invitation.{' '}
                <button
                  type="button"
                  onClick={onDifferentEmail}
                  className="text-accent hover:underline cursor-pointer"
                >
                  Use a different email
                </button>
              </p>
            )}

            {!emailVerified && codeSent && (
              <div className="mb-6">
                <Form.Item
                  name="code"
                  rules={[{ required: true, message: 'Please enter the verification code' }]}
                  className="mb-2"
                  validateStatus={verifyError ? 'error' : undefined}
                  help={verifyError}
                >
                  <Input
                    placeholder="8-digit code"
                    maxLength={8}
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    className="text-center tracking-widest font-mono text-lg"
                  />
                </Form.Item>
                <Button
                  onClick={handleVerify}
                  loading={verifyFetcher.state === 'submitting'}
                  type="primary"
                  className="w-full"
                >
                  Verify Code
                </Button>
              </div>
            )}

            {/* Rest of form — only shown after email verified */}
            {emailVerified && (
              <>
                {/* Hidden code field to carry through on submit */}
                <Form.Item name="code" className="hidden">
                  <Input />
                </Form.Item>

                {/* Github or Gitlab username */}
                {gitLogin && (
                  <Form.Item
                    label={
                      <span className="flex items-center gap-2 font-medium text-ink-1 text-sm">
                        {isGitLab ? (
                          <GitlabLogo size={14} />
                        ) : (
                          <GithubOutlined className="text-ink-0" />
                        )}
                        {isGitLab ? 'Gitlab Username' : 'Github Username'}
                      </span>
                    }
                    name="login"
                    className="mb-6"
                  >
                    {/* WithAddon passes the form's value on to the Input; the
                        addon greys with the form while it submits. The grey
                        sits on the wrapper, under the addon and the disabled
                        field, where antd 5 put an addon input's className. */}
                    <WithAddon before="@" block disabled={isSubmitting} className="bg-page-over">
                      <Input readOnly prefix={<UserOutlined className="text-ink-3" />} />
                    </WithAddon>
                  </Form.Item>
                )}

                {/* Your Name */}
                <Form.Item
                  label={
                    <span className="flex items-center gap-2 font-medium text-ink-1 text-sm">
                      <UserOutlined />
                      Your Name
                    </span>
                  }
                  name="name"
                  rules={[{ required: true, message: 'Please enter your full name' }]}
                  className="mb-6"
                >
                  <Input
                    placeholder="Enter your full name"
                    prefix={<UserOutlined className="text-ink-3" />}
                  />
                </Form.Item>

                {/* School ID: optional; instructors may use it to match grades with
                    the registrar, and it can be added later in Settings. */}
                {!confirmedEmail && (
                  <Form.Item
                    label={
                      <span className="flex items-center gap-2 font-medium text-ink-1 text-sm">
                        <IconId size={14} />
                        School ID
                        <span className="font-normal text-ink-3">(optional)</span>
                      </span>
                    }
                    name="school_id"
                    className="mb-6"
                  >
                    <Input placeholder="Enter your school ID" maxLength={64} />
                  </Form.Item>
                )}

                {/* Submit Button */}
                <Button
                  className="w-full h-10 text-sm font-medium !text-white"
                  htmlType="submit"
                  disabled={isSubmitting}
                  type="primary"
                >
                  {confirmedEmail
                    ? isSubmitting
                      ? 'Saving...'
                      : 'Continue'
                    : isSubmitting
                      ? 'Creating Account...'
                      : 'Complete Registration'}
                </Button>
              </>
            )}
          </Form>

          {/* Help Text */}
          <div className="mt-4 text-center">
            <p className="text-xs text-ink-3">
              You can create and join classrooms after registration.
            </p>
          </div>
        </Card>

        {/* Footer */}
        <div className="text-center mt-4">
          <p className="text-xs text-ink-3">
            By registering, you agree to our{' '}
            <a
              href="https://classmoji.io/terms"
              target="_blank"
              rel="noopener noreferrer"
              className="underline hover:text-ink-1"
            >
              Terms of Service
            </a>{' '}
            and{' '}
            <a
              href="https://classmoji.io/privacy"
              target="_blank"
              rel="noopener noreferrer"
              className="underline hover:text-ink-1"
            >
              Privacy Policy
            </a>
            .
          </p>
        </div>
      </div>
    </div>
  );
};

export const action = async ({ request }: Route.ActionArgs) => {
  // The loader only renders this page to a signed-in user, so every intent
  // requires the session. Checked first so an anonymous POST cannot mail codes
  // to arbitrary addresses or probe/burn them.
  const authData = await getAuthSession(request);
  if (!authData?.userId) return redirect('/');
  // Registering writes the user's email, name and school id: never while a
  // platform admin is viewing as them. Both session reads are checked.
  if (await isViewingAsAnotherUser(request.headers)) {
    return { error: ACCOUNT_DETAILS_IMPERSONATION_MESSAGE };
  }

  // Registration sets a first address. An account that already has a
  // verified one changes it only in settings (both addresses' codes), so
  // every intent but the name's refuses it, with a code or an invite token
  // for a new one.
  const account = await getPrisma().user.findUnique({
    where: { id: authData.userId },
    select: { email: true, emailVerified: true, lti_created_at: true },
  });
  // An account an LMS launch made is never given an address (and so never
  // claims an invite): refused before any code is sent or anything written.
  if (account?.lti_created_at != null) return { error: LAUNCH_ONLY_REFUSED_MESSAGE };

  const formData = await request.json();
  const { intent } = formData;

  // ── Give a name to an account whose address is confirmed ────────────────
  if (intent === 'set-name') {
    const name = typeof formData.name === 'string' ? formData.name.trim() : '';
    if (!name || name.length > NAME_MAX_LENGTH) return { error: 'Enter your full name.' };
    if (!account?.emailVerified) return { error: 'Confirm your email first.' };
    await getPrisma().user.update({ where: { id: authData.userId }, data: { name } });
    return redirect(safeNext(formData.next));
  }
  if (account?.emailVerified && account.email) return { error: ALREADY_VERIFIED_MESSAGE };

  // Normalized once (trimmed, lower-cased) and used for every step, so the
  // address a code is sent to is the one it is verified, consumed and stored
  // under (#396).
  const email = normalizeEmail(formData.email);
  // Always a string: an absent code must never reach the lookup as undefined.
  const code = typeof formData.code === 'string' ? formData.code.trim() : '';

  // ── Send a sign-up code, bound to this browser ──────────────────────────
  if (intent === 'send-code') {
    if (!email) return { error: INVALID_EMAIL_MESSAGE };
    const { binding, setCookie } = bindingForSend(request);
    const sent = await sendAddressCode({
      purpose: 'sign-up',
      userId: authData.userId,
      address: email,
      binding,
    });
    // Over a send limit: say why. Three sends to this address already went
    // out, so a code is live and the code step stays open.
    if (!sent.sent) {
      return { error: sent.error, ...(sent.reason === 'address_limit' && { codeSent: true }) };
    }
    return data({ codeSent: true }, { headers: { 'Set-Cookie': setCookie } });
  }

  // ── Check the code inline (a wrong code is a try; a right one stays usable)
  if (intent === 'verify-code') {
    if (!email) return { verifyError: addressCodeCheckMessage({ ok: false, reason: 'wrong' }) };
    const check = await checkAddressCode({
      purpose: 'sign-up',
      userId: authData.userId,
      address: email,
      binding: readBrowserBinding(request),
      code,
      ip: requestIp(request),
      mode: 'peek',
    });
    if (!check.ok) return { verifyError: addressCodeCheckMessage(check) };
    if (await heldByAnotherAccount(email, authData.userId)) return { emailInUse: true };
    return { verified: true };
  }

  // ── Register (re-validate + create user) ────────────────────────────────
  if (!email) return { error: INVALID_EMAIL_MESSAGE };
  // Either a signed invite token for exactly this address, or a code.
  const invite = formData.invite_token ? verifyInviteToken(formData.invite_token) : null;
  const provenByInvite = invite !== null && inviteTokenMatchesEmail(invite, email);
  if (!provenByInvite) {
    const check = await checkAddressCode({
      purpose: 'sign-up',
      userId: authData.userId,
      address: email,
      binding: readBrowserBinding(request),
      code,
      ip: requestIp(request),
      mode: 'consume',
    });
    if (!check.ok) {
      return {
        error:
          check.reason === 'too_many_tries'
            ? addressCodeCheckMessage(check)
            : 'Verification code is invalid or expired. Please verify your email again.',
      };
    }
  }

  if (await heldByAnotherAccount(email, authData.userId)) return { emailInUse: true };

  const user = await getPrisma().user.update({
    where: { id: authData.userId },
    data: {
      name: formData.name,
      email,
      emailVerified: true,
      // Optional: left as it is when the field was left empty.
      ...(typeof formData.school_id === 'string' && formData.school_id.trim()
        ? { school_id: formData.school_id.trim() }
        : {}),
    },
  });
  const hasSubscription = await getPrisma().subscription.count({ where: { user_id: user.id } });
  if (!hasSubscription) {
    await getPrisma().subscription.create({
      data: { id: String(generateId()), tier: 'FREE', user_id: user.id },
    });
  }

  // Claim any pending classroom invites addressed to either email we now hold
  // for this user. The same call runs on login and on an email change, so a
  // student invited at an address they did not register with is no longer
  // stranded (#307).
  // Each membership the claim creates is recorded for this person.
  await ClassmojiService.classroomInvite.claimPendingInvites(user.id, {
    tool: 'web:roster.invite_email',
    impersonatedBy: await requestImpersonator(request),
  });

  // The "Example Course" sandbox is no longer provisioned here: it is created
  // on demand when someone starts the tour (POST /api/example-classroom).
  // Most accounts are students, who never needed one.

  return redirect(safeNext(formData.next));
};

export default Registration;
