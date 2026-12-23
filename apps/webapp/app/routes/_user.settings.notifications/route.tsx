import { studentsWithoutGit } from '@classmoji/utils';
import { useFetcher, useRouteLoaderData } from 'react-router';
import { Switch } from 'antd';
import { requireAuth } from '@classmoji/auth/server';
import { ClassmojiService, notificationService } from '@classmoji/services';
import type { NotificationPreference } from '@classmoji/database/client';
import type { Route } from './+types/route';
import { gitTerms } from '~/utils/gitWeb';

type EmailPrefKey = Extract<keyof NotificationPreference, `email_${string}`>;

interface PrefRow {
  key: EmailPrefKey;
  label: string;
  description?: string;
}

const STUDENT_PREFS: PrefRow[] = [
  { key: 'email_quiz_published', label: 'Quiz published' },
  { key: 'email_assignment_due_date_changed', label: 'Assignment due date changed' },
  { key: 'email_assignment_graded', label: 'Assignment graded' },
  { key: 'email_repository_published', label: 'Repository published' },
  { key: 'email_repository_unpublished', label: 'Repository unpublished' },
  { key: 'email_page_published', label: 'Page published' },
  { key: 'email_page_unpublished', label: 'Page unpublished' },
];

const REPOSITORY_PREFS: EmailPrefKey[] = [
  'email_repository_published',
  'email_repository_unpublished',
];

const TA_PREFS: PrefRow[] = [
  { key: 'email_ta_grading_assigned', label: 'Assigned to grade an assignment' },
  { key: 'email_ta_regrade_assigned', label: 'Assigned a regrade request' },
];

const FEEDBACK_PREFS: PrefRow[] = [
  { key: 'email_feedback_status_changed', label: 'A feedback post you follow changes status' },
  { key: 'email_feedback_reply', label: 'Someone replies to your feedback post' },
];

const ALLOWED_KEYS = new Set<EmailPrefKey>(
  [...STUDENT_PREFS, ...TA_PREFS, ...FEEDBACK_PREFS].map(p => p.key)
);

const isAllowedKey = (key: string): key is EmailPrefKey => (ALLOWED_KEYS as Set<string>).has(key);

export const loader = async ({ request }: Route.LoaderArgs) => {
  const { userId } = await requireAuth(request);
  const prefs = await notificationService.getPreferences(userId);
  // A student whose every class has no student repositories never gets the
  // repository emails: their two switches are left out.
  const studentClasses = (await ClassmojiService.classroomMembership.findByUserId(userId)).filter(
    m => m.role === 'STUDENT'
  );
  const hideRepositoryPrefs =
    studentClasses.length > 0 && studentClasses.every(m => studentsWithoutGit(m.classroom));
  return { prefs, hideRepositoryPrefs };
};

export const action = async ({ request }: Route.ActionArgs) => {
  const { userId } = await requireAuth(request);
  const formData = await request.formData();
  const key = String(formData.get('key') ?? '');
  const value = formData.get('value') === 'true';
  if (!isAllowedKey(key)) {
    return Response.json({ error: 'invalid key' }, { status: 400 });
  }
  await notificationService.updatePreferences(userId, { [key]: value });
  return Response.json({ ok: true });
};

const Toggle = ({
  prefKey,
  label,
  checked,
  onboardingKey,
}: {
  prefKey: EmailPrefKey;
  label: string;
  checked: boolean;
  onboardingKey?: string;
}) => {
  const fetcher = useFetcher();
  const optimistic =
    fetcher.formData?.get('key') === prefKey ? fetcher.formData?.get('value') === 'true' : checked;

  return (
    <label className="flex items-center justify-between py-3 cursor-pointer border-b border-line last:border-b-0">
      <span className="text-sm text-ink-1">{label}</span>
      <Switch
        size="small"
        checked={optimistic}
        aria-label={label}
        data-onboarding={onboardingKey}
        onChange={value =>
          fetcher.submit({ key: prefKey, value: String(value) }, { method: 'post' })
        }
      />
    </label>
  );
};

const SettingsNotifications = ({ loaderData }: Route.ComponentProps) => {
  const prefs = loaderData.prefs;
  const gitMode = (useRouteLoaderData('root') as { gitMode?: string } | undefined)?.gitMode;
  const terms = gitTerms(gitMode === 'GITLAB');
  // The static labels say "Repository"; name the provider's word at render.
  const labelFor = (p: PrefRow) =>
    p.key === 'email_repository_published' || p.key === 'email_repository_unpublished'
      ? p.label.replace('Repository', terms.Repo)
      : p.label;

  return (
    <div className="max-w-2xl">
      <p className="text-sm text-ink-3 mb-6">
        Choose which events you want to receive an email for. In-app notifications always appear in
        the bell on the home screen.
      </p>

      <section className="mb-8">
        <h2 className="text-sm font-semibold text-ink-1 mb-2">As a student</h2>
        <div className="border-t border-line">
          {STUDENT_PREFS.filter(
            p => !(loaderData.hideRepositoryPrefs && REPOSITORY_PREFS.includes(p.key))
          ).map((p, i) => (
            <Toggle
              key={p.key}
              prefKey={p.key}
              label={labelFor(p)}
              checked={Boolean(prefs[p.key])}
              onboardingKey={i === 0 ? 'settings-notifications' : undefined}
            />
          ))}
        </div>
      </section>

      <section>
        <h2 className="text-sm font-semibold text-ink-1 mb-2">As a teaching assistant</h2>
        <div className="border-t border-line">
          {TA_PREFS.map(p => (
            <Toggle key={p.key} prefKey={p.key} label={p.label} checked={Boolean(prefs[p.key])} />
          ))}
        </div>
      </section>

      <section className="mt-8">
        <h2 className="text-sm font-semibold text-ink-1 mb-2">Feedback board</h2>
        <div className="border-t border-line">
          {FEEDBACK_PREFS.map(p => (
            <Toggle key={p.key} prefKey={p.key} label={p.label} checked={Boolean(prefs[p.key])} />
          ))}
        </div>
      </section>
    </div>
  );
};

export default SettingsNotifications;
