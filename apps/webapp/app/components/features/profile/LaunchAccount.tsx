import { useRouteLoaderData } from 'react-router';
import { App } from 'antd';
import { IconUserX } from '@tabler/icons-react';

/**
 * The account a confined launch session (an LMS learner's) opened, as the
 * root loader hands it out: masked (never its address), and whether an LMS
 * launch made it. Null outside a launch session.
 */
export interface LaunchAccount {
  launchOnly: boolean;
  masked: string | null;
}

export const useLaunchAccount = (): LaunchAccount | null => {
  const data = useRouteLoaderData('root') as
    | { confined?: boolean; launchAccount?: LaunchAccount }
    | undefined;
  return data?.confined === true && data.launchAccount ? data.launchAccount : null;
};

/**
 * "This isn't my account": for a launch into a regular account (a
 * Classmoji-accounts class) only, never one an LMS launch made. Asks first in
 * the app's own dialog, then posts to `/lti/report` as a document form
 * submission, so the browser follows the sign-out and lands on the notice.
 */
export const ReportAccountButton = ({
  masked,
  className = '',
}: {
  masked: string | null;
  className?: string;
}) => {
  const { modal } = App.useApp();

  const confirm = () =>
    modal.confirm({
      title: "This isn't your account?",
      content: `Your LMS opened this class as ${masked ?? 'a Classmoji account'}. If that is not you, Classmoji unlinks it from your LMS account and signs you out. The class's owners are told. Next time you open the class from your LMS, you choose the right account.`,
      okText: 'Unlink and sign out',
      okButtonProps: { danger: true },
      onOk: submitReport,
    });

  return (
    <button
      type="button"
      data-lti-report
      onClick={confirm}
      className={`flex items-center gap-2 text-sm text-ink-1 hover:text-rose-ink hover:bg-rose-bg rounded-md py-1.5 px-2.5 transition-colors cursor-pointer border-none bg-transparent ${className}`}
    >
      <IconUserX size={15} strokeWidth={1.75} />
      This isn&apos;t my account
    </button>
  );
};

/**
 * Posts the report as a document form submission, built when the person
 * confirms: the button may sit in a menu that is gone by then.
 */
function submitReport() {
  const form = document.createElement('form');
  form.method = 'post';
  form.action = '/lti/report';
  // The whole tab, not the LMS frame: the notice and the refusals are never framed.
  form.target = '_top';
  form.hidden = true;
  document.body.appendChild(form);
  form.submit();
}

/**
 * The header of a launch an LMS frames: no Classmoji navigation, only who is
 * signed in (the name and the masked account) and, for a regular account,
 * "This isn't my account".
 */
export const LaunchAccountBar = ({ name }: { name: string | null | undefined }) => {
  const account = useLaunchAccount();
  if (!account) return null;
  return (
    <div
      data-launch-account
      className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 px-4 pt-3 sm:px-6 lg:px-8 text-sm"
    >
      <span className="text-ink-2 truncate">
        {name && <span className="font-medium text-ink-1">{name}</span>}
        {account.masked && (
          <span className="text-ink-3">
            {name ? ' · ' : ''}
            {account.masked}
          </span>
        )}
      </span>
      {!account.launchOnly && <ReportAccountButton masked={account.masked} />}
    </div>
  );
};
