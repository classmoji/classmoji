import { useRouteLoaderData } from 'react-router';
import { App, Input } from 'antd';
import { IconUserX } from '@tabler/icons-react';
import { REPORT_CONFIRM_WORD, reportConfirmed } from '@classmoji/utils/lti-notices';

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
 * the app's own dialog, whose button works once the person types the confirm
 * word (`REPORT_CONFIRM_WORD`), then posts to `/lti/report`, the word with
 * it, as a document form submission, so the browser follows the sign-out and lands on the notice.
 * The form posts where the page is: inside the LMS page's frame it is the
 * frame's own navigation, which carries the frame's partitioned session
 * cookie (a top-level request never does), and the notice answers inside
 * the frame.
 */
export const ReportAccountButton = ({
  masked,
  className = '',
}: {
  masked: string | null;
  className?: string;
}) => {
  const { modal } = App.useApp();

  const confirm = () => {
    let typed = '';
    const dialog = modal.confirm({
      title: "This isn't your account?",
      content: (
        <ReportConfirm
          masked={masked}
          onTyped={value => {
            typed = value;
            dialog.update({ okButtonProps: { danger: true, disabled: !reportConfirmed(value) } });
          }}
        />
      ),
      okText: 'Unlink and sign out',
      okButtonProps: { danger: true, disabled: true },
      onOk: () => submitReport(typed),
    });
  };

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

/** The dialog's question, and the field the person types the confirm word in. */
export const ReportConfirm = ({
  masked,
  onTyped,
}: {
  masked: string | null;
  onTyped: (value: string) => void;
}) => (
  <div>
    <p>
      Your LMS opened this class as {masked ?? 'a Classmoji account'}. If that is not you, Classmoji
      unlinks it from your LMS account and signs you out. The class&apos;s owners are told. Next
      time you open the class from your LMS, you choose the right account.
    </p>
    <label className="mt-3 block text-sm text-ink-2">
      To confirm, type{' '}
      <code
        data-lti-report-word
        className="rounded bg-paper px-1 font-mono font-semibold text-ink-0"
      >
        {REPORT_CONFIRM_WORD}
      </code>
      <Input
        data-lti-report-confirm
        autoComplete="off"
        className="mt-1"
        onChange={event => onTyped(event.target.value)}
      />
    </label>
  </div>
);

/**
 * Posts the report, with the word typed, as a document form submission
 * built when the person confirms: the button may sit in a menu that is gone
 * by then.
 */
export function submitReport(typed: string) {
  const form = document.createElement('form');
  form.method = 'post';
  form.action = '/lti/report';
  form.hidden = true;
  const confirm = document.createElement('input');
  confirm.type = 'hidden';
  confirm.name = 'confirm';
  confirm.value = typed;
  form.appendChild(confirm);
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
