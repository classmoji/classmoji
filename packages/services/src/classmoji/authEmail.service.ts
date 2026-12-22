/**
 * Mail about an account's address and password: the one-time codes
 * better-auth's emailOTP plugin issues (verifying an address, resetting a
 * password), the address codes and the support confirmation link of
 * addressCode.service.ts, and the notices an address change sends.
 *
 * Every message is inline HTML, so each one carries its own purpose's wording
 * (a code's email says what the code does, then "Never share it."). Sent
 * through the `send_email` Trigger task by id, so the auth package does not
 * import the task bundle.
 */

import { tasks } from '@trigger.dev/sdk';
import { escapeHtml } from '../emails/escape.ts';
import type { LmsIdentity } from './ltiClaims.ts';

export type AuthOtpType = 'sign-in' | 'email-verification' | 'forget-password' | 'change-email';

/** One message: a heading, a lead line, an optional code or button, a footer. */
const messageHtml = ({
  heading,
  lead,
  code,
  button,
  footer,
}: {
  heading: string;
  lead: string;
  code?: string;
  button?: { label: string; href: string };
  footer?: string;
}): string => {
  const codeRow = code
    ? `<tr><td style="padding-top:20px;padding-left:32px;padding-right:32px;font-size:32px;font-weight:700;letter-spacing:6px;">${escapeHtml(code)}</td></tr>`
    : '';
  const buttonRow = button
    ? `<tr><td style="padding-top:24px;padding-left:32px;padding-right:32px;"><a href="${escapeHtml(button.href)}" style="display:inline-block;background-color:#1c1917;color:#ffffff;text-decoration:none;font-size:15px;font-weight:600;padding-top:12px;padding-bottom:12px;padding-left:20px;padding-right:20px;border-radius:8px;">${escapeHtml(button.label)}</a></td></tr>`
    : '';
  const footerRow = footer
    ? `<tr><td style="padding-top:20px;padding-bottom:32px;padding-left:32px;padding-right:32px;font-size:13px;line-height:20px;color:#78716c;">${escapeHtml(footer)}</td></tr>`
    : '<tr><td style="padding-bottom:32px;"></td></tr>';
  return `<!doctype html><html><body style="margin:0;padding:0;background-color:#f5f5f4;" bgcolor="#f5f5f4">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#f5f5f4" style="background-color:#f5f5f4;"><tr><td align="center" style="padding-top:32px;padding-bottom:32px;padding-left:16px;padding-right:16px;">
<table role="presentation" width="480" cellpadding="0" cellspacing="0" bgcolor="#ffffff" style="background-color:#ffffff;border-radius:12px;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#1c1917;">
<tr><td style="padding-top:32px;padding-left:32px;padding-right:32px;font-size:20px;font-weight:600;">${escapeHtml(heading)}</td></tr>
<tr><td style="padding-top:12px;padding-left:32px;padding-right:32px;font-size:15px;line-height:22px;color:#44403c;">${escapeHtml(lead)}</td></tr>
${codeRow}${buttonRow}${footerRow}
</table></td></tr></table></body></html>`;
};

export const NEVER_SHARE = 'Never share it.';

const CODE_FOOTER =
  'This code expires in 10 minutes. If you did not ask for it, you can ignore this email.';

/** The password-reset code's email (better-auth's `forget-password` code). */
export const resetPasswordHtml = (code: string): string =>
  messageHtml({
    heading: 'Reset your password',
    lead: `Enter this code to choose a new password for your Classmoji account. ${NEVER_SHARE}`,
    code,
    footer:
      'This code expires in 10 minutes. If you did not ask to reset your password, you can ignore this email; your password stays the same.',
  });

/** The purposes of addressCode.service.ts's codes, each with its own email wording. */
export type AddressCodeEmailPurpose = 'sign-up' | 'change-current' | 'change-new' | 'link';

/**
 * Every double quotation mark, straight, curly, angled, low, ornamental or
 * full width, and single ones in a row, which look like one.
 */
const QUOTATION_MARKS =
  /["\u00AB\u00BB\u201C-\u201F\u2033\u2034\u2036\u2037\u2039\u203A\u2057\u275D\u275E\u2E42\u300C-\u300F\u301D-\u301F\uFF02\u{1F676}-\u{1F678}]|['`\u00B4\u02B9-\u02BD\u2018-\u201B\u2032\u2035\u275B\u275C\uFF07\uFF40]{2,}/gu;

/**
 * An LMS identity as an email names it (escaped with the rest): the name in
 * quotation marks, its own taken out so none ends the quotation and at most 80
 * characters, then the email (a plausible address, `lmsIdentity`).
 */
const lmsLoginOf = ({ name, email }: LmsIdentity) => {
  const chars = Array.from((name ?? '').replace(QUOTATION_MARKS, '').replace(/\s+/g, ' ').trim());
  const shown = chars.length > 80 ? `${chars.slice(0, 79).join('')}…` : chars.join('');
  if (!shown) return email ?? 'an unnamed LMS user';
  return email ? `“${shown}” (${email})` : `“${shown}”`;
};

/** The sentence after a login the LMS gave no email for (the link is for Canvas classes only). */
const noLmsEmail = (identity: LmsIdentity | null) =>
  identity?.email ? '' : ' Canvas gave no email address for this login.';

/**
 * The lead line of an address code's email: what the code does, then "Never
 * share it.". `change-current` names the new address in full; `link` is the
 * only wording that speaks of an LMS, and names whose LMS login it links.
 */
export const addressCodeLead = (
  purpose: AddressCodeEmailPurpose,
  { newAddress, lmsIdentity }: { newAddress?: string; lmsIdentity?: LmsIdentity | null } = {}
): string => {
  switch (purpose) {
    case 'sign-up':
      return `This code finishes setting up your Classmoji account. ${NEVER_SHARE}`;
    case 'change-current':
      if (!newAddress) throw new Error('addressCodeLead: change-current needs the new address');
      return `This code changes your Classmoji address to ${newAddress}. ${NEVER_SHARE}`;
    case 'change-new':
      return `This code confirms this address for your Classmoji account. ${NEVER_SHARE}`;
    case 'link':
      if (!lmsIdentity) throw new Error('addressCodeLead: link needs the LMS identity');
      return `This code links your Classmoji account to the LMS login of ${lmsLoginOf(lmsIdentity)}.${noLmsEmail(lmsIdentity)} If that isn't you, don't use it. ${NEVER_SHARE}`;
  }
};

/** An address code's email: subject and HTML. A `link` code's names the classroom and the LMS identity. */
export const addressCodeEmail = (
  purpose: AddressCodeEmailPurpose,
  code: string,
  {
    newAddress,
    classroomName,
    lmsIdentity,
  }: { newAddress?: string; classroomName?: string; lmsIdentity?: LmsIdentity | null } = {}
): { subject: string; html: string } => {
  if (purpose === 'link' && !classroomName) {
    throw new Error('addressCodeEmail: a link code names its classroom');
  }
  const subject =
    purpose === 'link'
      ? `Your Classmoji code for ${classroomName}`
      : purpose === 'change-current'
        ? 'Confirm your new Classmoji address'
        : 'Your Classmoji code';
  return {
    subject,
    html: messageHtml({
      heading: subject,
      lead: addressCodeLead(purpose, { newAddress, lmsIdentity }),
      code,
      footer: CODE_FOOTER,
    }),
  };
};

/**
 * The notice of a new LMS link (Classmoji accounts): to the account's address
 * and, once, to the launch's email claim. It names the classroom, the account,
 * masked, and the name and email of the LMS login it was linked to.
 */
export const linkNoticeEmail = ({
  classroomName,
  maskedAccount,
  lmsIdentity,
}: {
  classroomName: string;
  maskedAccount: string;
  /** Null: the LMS named no one. */
  lmsIdentity: LmsIdentity | null;
}): { subject: string; html: string } => ({
  subject: `A Classmoji account was linked for ${classroomName}`,
  html: messageHtml({
    heading: `A Classmoji account was linked for ${classroomName}`,
    lead: `${maskedAccount} was linked to the LMS login of ${lmsIdentity ? lmsLoginOf(lmsIdentity) : 'an unnamed LMS user'} for ${classroomName}.${noLmsEmail(lmsIdentity)} If this is your Classmoji account and you didn't link it, sign in to Classmoji and choose "This isn't me" on that LMS account under Settings → Connected accounts. If you opened the class from Canvas and that isn't your account, open the class from Canvas and choose "This isn't my account" in the account menu.`,
  }),
});

export const SUPPORT_CHANGE_LEAD =
  "This link confirms this address for your Classmoji account, at Classmoji support's request. If you didn't ask Classmoji support for this, ignore it.";

/** The support confirmation link's email, sent only to the new address. */
export const supportChangeEmail = (link: string): { subject: string; html: string } => ({
  subject: 'Confirm your Classmoji address',
  html: messageHtml({
    heading: 'Confirm your Classmoji address',
    lead: SUPPORT_CHANGE_LEAD,
    button: { label: 'Confirm this address', href: link },
    footer: 'This link works once and expires in 24 hours.',
  }),
});

/** To the old address after the account's own two-code change in settings. */
export const addressChangedNoticeEmail = (
  newAddress: string
): { subject: string; html: string } => ({
  subject: 'Your Classmoji address was changed',
  html: messageHtml({
    heading: 'Your Classmoji address was changed',
    lead: `Your Classmoji address was changed to ${newAddress}. If this wasn't you, reply to support.`,
  }),
});

export const SUPPORT_CHANGED_NOTICE =
  "Classmoji support changed this account's address. If you didn't ask, reply to support.";

/** To the old address after a support change is confirmed from the new one. */
export const supportChangedNoticeEmail = (): { subject: string; html: string } => ({
  subject: 'Your Classmoji address was changed',
  html: messageHtml({
    heading: 'Your Classmoji address was changed',
    lead: SUPPORT_CHANGED_NOTICE,
  }),
});

/** better-auth's address-verification code (the sign-in page's email sign-up). */
export const verifyAddressHtml = (code: string): string =>
  messageHtml({
    heading: 'Your Classmoji code',
    lead: addressCodeLead('change-new'),
    code,
    footer: CODE_FOOTER,
  });

/** Mails `otp` to `email` for the given better-auth emailOTP purpose. */
export const sendAuthOtp = async (email: string, otp: string, type: AuthOtpType): Promise<void> => {
  if (type === 'forget-password') {
    await tasks.trigger('send_email', {
      to: email,
      subject: 'Reset your Classmoji password',
      html: resetPasswordHtml(otp),
    });
    return;
  }
  await tasks.trigger('send_email', {
    to: email,
    subject: 'Your Classmoji code',
    html: verifyAddressHtml(otp),
  });
};
