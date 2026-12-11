import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';
import { isScopedId } from '@classmoji/services/scoped-id';
import { useEffect, useMemo, useState } from 'react';
import { Link, Outlet, useFetcher, useLoaderData } from 'react-router';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import {
  IconCopy,
  IconExternalLink,
  IconListDetails,
  IconPencil,
  IconPlus,
  IconSearch,
  IconTrash,
  IconUsersGroup,
} from '@tabler/icons-react';

import { ClassmojiService, prisma } from '~/utils/db.server.ts';
import { recordAudit } from '~/utils/audit.server.ts';
import { assertFormAdmin, formMutationBlocked } from '~/utils/formAuth.server.ts';
import { ConfirmDialog } from '~/components/forms/ConfirmDialog.tsx';
import { BackToClassroom } from '~/components/forms/BackToClassroom.tsx';
import { useCopyLink } from '~/components/forms/useCopyLink.ts';
import { BorderedChip, HUE_TOKENS } from '~/components/forms/BorderedChip.tsx';
import { formsListUrl, publicFormUrlFor } from './adminLinks.server.ts';

dayjs.extend(relativeTime);

/**
 * Renders a time that depends on the clock or the viewer's timezone. The
 * server and the browser disagree on both, which made hydration fail
 * (React #418) and dropped the `dark` class from <html>. So the server and
 * first client render show a placeholder, and the real value fills in after
 * mount.
 */
function ClientTime({ value, relative }: { value: string | Date; relative?: boolean }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    setText(relative ? dayjs(value).fromNow() : dayjs(value).format('MMM D, YYYY'));
  }, [value, relative]);
  return <>{text ?? '—'}</>;
}

/**
 * The admin forms list — the landing surface behind the webapp's Forms nav
 * entry.
 *
 * Auth: `assertFormAdmin` in the loader AND in the action, not just the loader.
 * The root gate recognizes forms paths and stops requiring a session for the
 * public fill pages, which means nothing upstream of this action is checking
 * anything; a loader-only gate would leave the status select and the delete
 * button as open POST endpoints.
 */

type FormAccess = 'PUBLIC' | 'CLASSROOM';
type FormStatus = 'DRAFT' | 'OPEN' | 'CLOSED';

interface FormRow {
  id: string;
  title: string;
  slug: string;
  access: FormAccess;
  status: FormStatus;
  published: boolean;
  responses: number;
  responseCap: number | null;
  closesAt: string | null;
  updatedAt: string;
  /**
   * Team sets can be made from it: a CLASSROOM form taking one response per
   * person. A public form's respondents are not a roster, and a team set reads
   * one response each.
   */
  teamSets: boolean;
  /**
   * The link the copy button hands out — built in the loader, because it is the
   * only place that knows whether this classroom has a course site and
   * therefore which PATH the link takes. See `publicFormUrlFor`.
   */
  publicUrl: string;
}

export const loader = async ({
  params,
  request,
  url,
}: {
  params: Record<string, string | undefined>;
  request: Request;
  url: URL;
}) => {
  const classroomSlug = params.classroomSlug!;
  const { classroom, membership } = await assertFormAdmin(
    classroomSlug,
    { request, url },
    {
      action: 'list_forms',
    }
  );

  const [forms, publicUrlFor] = await Promise.all([
    ClassmojiService.form.findByClassroomId(classroom.id),
    // The classroom's own site host when it has one, so what staff copy is the
    // short link they would put on a slide. Resolved ONCE for the classroom and
    // applied per row — the hostname is a property of the classroom, not of the
    // form. See publicFormUrlFor.
    publicFormUrlFor(classroom, new URL(request.url).origin, classroomSlug),
  ]);

  const classroomName = (classroom as { name?: string | null }).name ?? classroomSlug;

  return {
    classroomSlug,
    classroomName,
    classroomFormsUrl: formsListUrl(membership.role, classroomSlug),
    forms: forms.map((form): FormRow => ({
      id: form.id,
      title: form.title,
      slug: form.slug,
      access: form.access as FormAccess,
      status: form.status as FormStatus,
      // A form that has never been published cannot legally go OPEN — the
      // select disables that option rather than letting the action explain it
      // after the fact.
      published: Boolean(form.current_revision_id),
      responses: form._count.responses,
      responseCap: form.response_cap,
      // Dates are serialized here rather than left to the transport: the
      // client formats them and should not have to care which of Date and
      // string arrived.
      closesAt: form.closes_at ? form.closes_at.toISOString() : null,
      updatedAt: form.updated_at.toISOString(),
      teamSets: form.access === 'CLASSROOM' && form.responses_per_person !== 'MANY',
      publicUrl: publicUrlFor(form.slug),
    })),
  };
};

export const action = async ({
  params,
  request,
  url,
}: {
  params: Record<string, string | undefined>;
  request: Request;
  url: URL;
}) => {
  const classroomSlug = params.classroomSlug!;
  const { classroom, userId, membership, impersonatedBy } = await assertFormAdmin(
    classroomSlug,
    { request, url },
    {
      action: 'mutate_form',
      writeTool: 'forms.list',
    }
  );

  // A null body reads as an empty one; any other non-object has none of these
  // fields.
  const body = ((await request.json()) ?? {}) as {
    intent?: unknown;
    formId?: unknown;
    status?: unknown;
  };
  const intent = body.intent;
  // A JSON body can carry any value here; a form id is a string.
  const formId: unknown = body.formId;

  if (!isScopedId(formId)) return { error: 'Missing form id' };

  await recordMutationRefusal(
    request,
    { userId, classroom, role: membership.role, impersonatedBy },
    'forms.list'
  );
  const blocked = formMutationBlocked(classroom, membership.role);
  if (blocked) return blocked;

  // Read the record bound to the classroom that was authorized. A form id from
  // ANOTHER classroom must not be touched by a caller who is staff here — the
  // cross-classroom hole the MCP audit found and closed everywhere else.
  //
  // The read gives the message and the audit metadata; it is not what makes
  // this safe, since it and the write are two statements. Every write below
  // passes `classroomId` so the WRITE ITSELF is scoped.
  const form = await prisma.form.findFirst({
    where: { id: formId, classroom_id: classroom.id },
    select: { id: true, title: true, slug: true },
  });
  if (!form) {
    return { error: 'Form not found' };
  }

  if (intent === 'update-status') {
    const status = body.status;
    if (status !== 'DRAFT' && status !== 'OPEN' && status !== 'CLOSED') {
      return { error: 'Unknown status' };
    }
    try {
      await ClassmojiService.form.quickUpdate(formId, { status }, { classroomId: classroom.id });
    } catch (error) {
      const code = (error as { code?: string }).code;
      // The one refusal quickUpdate makes: OPEN on a form that has never been
      // published. Surfaced as the instruction, not the error code.
      if (code === 'FORM_NO_FIELDS') {
        return { error: 'Publish this form before opening it.' };
      }
      // The scoped write matched nothing: the form moved or was deleted
      // between the read above and this write.
      if (code === 'FORM_NOT_FOUND') return { error: 'Form not found' };
      throw error;
    }
    // The status is changed: a failed write is reported (`audit_miss`), not
    // answered as a failed change.
    await recordAudit(
      {
        user_id: userId,
        classroom_id: classroom.id,
        role: membership.role,
        resource_type: 'FORMS',
        resource_id: formId,
        action: 'UPDATE',
        data: { tool: 'forms.list.update-status', status },
      },
      { impersonatedBy }
    );
    return { ok: true };
  }

  if (intent === 'delete') {
    try {
      await ClassmojiService.form.deleteForm(formId, { classroomId: classroom.id });
    } catch (error) {
      if ((error as { code?: string }).code === 'FORM_NOT_FOUND') {
        return { error: 'Form not found' };
      }
      throw error;
    }
    // Deleting a form cascades to its responses, which is the point and also
    // why it is audited: this is the one action here that destroys collected
    // PII, and the row is the only record it happened.
    await recordAudit(
      {
        user_id: userId,
        classroom_id: classroom.id,
        role: membership.role,
        resource_type: 'FORMS',
        resource_id: formId,
        action: 'DELETE',
        data: { tool: 'forms.list.delete', title: form.title, slug: form.slug },
      },
      { impersonatedBy }
    );
    return { ok: true };
  }

  return { error: 'Unknown intent' };
};

// Mint for Public, Indigo for Classroom — same mapping as the form builder's
// own Access badge (both read BorderedChip's shared HUE_TOKENS).
const ACCESS_HUE: Record<FormAccess, keyof typeof HUE_TOKENS> = {
  PUBLIC: 'mint',
  CLASSROOM: 'indigo',
};

// Draft = Honey (the chip color system's "not yet committed" meaning),
// Open = Mint (active), Closed = Neutral (not active).
const STATUS_HUE: Record<FormStatus, keyof typeof HUE_TOKENS> = {
  DRAFT: 'honey',
  OPEN: 'mint',
  CLOSED: 'neutral',
};

export default function FormsList() {
  const { forms, classroomSlug, classroomName, classroomFormsUrl } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<{ error?: string; ok?: boolean }>();
  const [query, setQuery] = useState('');
  const { copiedKey, copy } = useCopyLink();
  // The form a delete has been REQUESTED for and not yet confirmed. Holding the
  // row (not a boolean) is what lets the dialog name the form being deleted.
  const [pendingDelete, setPendingDelete] = useState<FormRow | null>(null);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return forms;
    return forms.filter(
      form => form.title.toLowerCase().includes(needle) || form.slug.toLowerCase().includes(needle)
    );
  }, [forms, query]);

  const setStatus = (form: FormRow, status: FormStatus) => {
    fetcher.submit(
      { intent: 'update-status', formId: form.id, status },
      { method: 'post', encType: 'application/json' }
    );
  };

  // Only reached through the dialog — the row's trash button opens it.
  const remove = (form: FormRow) => {
    setPendingDelete(null);
    fetcher.submit(
      { intent: 'delete', formId: form.id },
      { method: 'post', encType: 'application/json' }
    );
  };

  return (
    <div className="mx-auto max-w-6xl px-6 py-8">
      {/* The new-form drawer renders here, over the table. */}
      <Outlet />

      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <BackToClassroom href={classroomFormsUrl} name={classroomName} />
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Forms</h1>
        </div>
        <div className="flex items-center gap-2">
          <div className="relative">
            <IconSearch
              size={15}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400"
            />
            <input
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder="Search forms…"
              aria-label="Search forms"
              className="w-56 rounded-lg border border-gray-200 bg-white py-2 pl-8 pr-3 text-sm text-gray-900 placeholder:text-gray-400 dark:border-gray-700 dark:bg-gray-900 dark:text-white"
            />
          </div>
          <Link
            to="new"
            className="flex items-center gap-1.5 rounded-lg bg-gray-900 px-4 py-2 text-sm font-medium text-white hover:bg-gray-700 dark:bg-white dark:text-gray-900 dark:hover:bg-gray-100"
          >
            <IconPlus size={16} /> New Form
          </Link>
        </div>
      </div>

      {fetcher.data?.error ? (
        <div
          role="alert"
          className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200"
        >
          {fetcher.data.error}
        </div>
      ) : null}

      {forms.length === 0 ? (
        <div className="rounded-lg border border-dashed border-gray-300 py-16 text-center dark:border-gray-700">
          <div className="font-medium text-gray-700 dark:text-gray-200">No forms yet</div>
          <div className="mt-1 text-sm text-gray-500 dark:text-gray-400">
            Waitlists, surveys, and team reviews all start here.
          </div>
        </div>
      ) : (
        <div className="overflow-hidden rounded-lg border border-gray-200 dark:border-gray-700">
          <table className="w-full">
            <thead className="bg-gray-50 dark:bg-gray-800">
              <tr>
                {['Title', 'Access', 'Status', 'Responses', 'Closes', 'Updated'].map(heading => (
                  <th
                    key={heading}
                    className="px-4 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400"
                  >
                    {heading}
                  </th>
                ))}
                <th className="px-4 py-3 text-right text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
              {visible.map(form => (
                <tr key={form.id} className="hover:bg-gray-50 dark:hover:bg-gray-800/50">
                  <td className="px-4 py-3">
                    <Link
                      to={`/${classroomSlug}/forms/${form.slug}/edit`}
                      className="text-sm font-medium text-gray-900 hover:text-blue-600 dark:text-white dark:hover:text-blue-400"
                    >
                      {form.title}
                    </Link>
                    <div className="text-xs text-gray-400">/{form.slug}</div>
                  </td>
                  <td className="px-4 py-3">
                    <BorderedChip tokens={HUE_TOKENS[ACCESS_HUE[form.access]]}>
                      {form.access === 'PUBLIC' ? 'Public' : 'Classroom'}
                    </BorderedChip>
                  </td>
                  <td className="px-4 py-3">
                    {/* A real <select>, invisible, handles the click and keyboard
                        interaction; a plain BorderedChip span paints the look.
                        Two separate native-<select> quirks made styling it
                        directly a losing fight: Chromium reserves its own
                        internal space for the (removed) dropdown arrow inside
                        a shadow part that plain CSS padding can't reach, so
                        its text never sits flush with a hand-drawn border the
                        way a span's does; and @mantine/core/styles.css resets
                        every form control's font-size/weight/line-height/
                        text-transform to `inherit`/`none`, unlayered, which
                        beats any Tailwind utility class regardless of import
                        order (Tailwind's own utilities sit inside `@layer`).
                        Easier to make the select purely functional and
                        invisible than to out-specificity both at once. */}
                    <span className="relative inline-block">
                      <select
                        value={form.status}
                        aria-label={`Status of ${form.title}`}
                        onChange={event => setStatus(form, event.target.value as FormStatus)}
                        className="peer absolute inset-0 cursor-pointer opacity-0"
                      >
                        <option value="DRAFT">Draft</option>
                        <option value="OPEN" disabled={!form.published}>
                          Open
                        </option>
                        <option value="CLOSED">Closed</option>
                      </select>
                      <BorderedChip
                        aria-hidden="true"
                        className="peer-focus-visible:ring-2 peer-focus-visible:ring-blue-500"
                        tokens={HUE_TOKENS[STATUS_HUE[form.status]]}
                      >
                        {form.status}
                      </BorderedChip>
                    </span>
                  </td>
                  <td className="px-4 py-3 text-sm text-gray-600 dark:text-gray-300">
                    {/* One of TWO ways in — the other is the Actions column's
                        responses button. The count is styled as a link at rest,
                        not on hover: a bare "0" that only reveals itself when
                        the pointer happens to cross it is exactly the state in
                        which staff most need to reach this page, and it read as
                        plain text. */}
                    <Link
                      to={`/${classroomSlug}/forms/${form.slug}/responses`}
                      title={`Responses to ${form.title}`}
                      className="text-blue-600 hover:underline dark:text-blue-400"
                    >
                      {form.responses}
                      {form.responseCap ? (
                        <span className="text-gray-400"> / {form.responseCap}</span>
                      ) : null}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">
                    {form.closesAt ? <ClientTime value={form.closesAt} /> : '—'}
                  </td>
                  <td className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">
                    <ClientTime value={form.updatedAt} relative />
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center justify-end gap-2">
                      {/* First, and an ICON like the rest: responses is the
                          most-used staff action on a live form, and it was
                          previously reachable only by guessing that the count
                          in the Responses column was clickable. */}
                      <Link
                        to={`/${classroomSlug}/forms/${form.slug}/responses`}
                        title="See the responses collected by this form"
                        aria-label={`Responses to ${form.title}`}
                        className="text-gray-400 hover:text-blue-600 dark:hover:text-blue-400"
                      >
                        <IconListDetails size={16} />
                      </Link>
                      {/* Team sets are built from a classroom roster, so a
                          PUBLIC form has none, and from one response per
                          person, so a form taking several has none either.
                          The spacer keeps the icons of every row in the same
                          columns. */}
                      {form.teamSets ? (
                        <Link
                          to={`/${classroomSlug}/forms/${form.slug}/teams`}
                          title="Team sets from this form"
                          aria-label={`Teams from ${form.title}`}
                          className="text-gray-400 hover:text-blue-600 dark:hover:text-blue-400"
                        >
                          <IconUsersGroup size={16} />
                        </Link>
                      ) : (
                        <span className="inline-block w-4" aria-hidden="true" />
                      )}
                      <button
                        type="button"
                        onClick={() => copy(form.publicUrl, form.id)}
                        title="Copy the link to this form"
                        aria-label={`Copy link to ${form.title}`}
                        className="text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
                      >
                        <IconCopy size={16} />
                      </button>
                      <a
                        href={form.publicUrl}
                        target="_blank"
                        rel="noreferrer"
                        title="Open the form as a respondent sees it"
                        aria-label={`Open ${form.title}`}
                        className="text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
                      >
                        <IconExternalLink size={16} />
                      </a>
                      <Link
                        to={`/${classroomSlug}/forms/${form.slug}/edit`}
                        title="Edit"
                        aria-label={`Edit ${form.title}`}
                        className="text-gray-400 hover:text-blue-600 dark:hover:text-blue-400"
                      >
                        <IconPencil size={16} />
                      </Link>
                      <button
                        type="button"
                        onClick={() => setPendingDelete(form)}
                        title="Delete"
                        aria-label={`Delete ${form.title}`}
                        className="text-gray-400 hover:text-red-600 dark:hover:text-red-400"
                      >
                        <IconTrash size={16} />
                      </button>
                      {copiedKey === form.id ? (
                        <span className="text-xs text-emerald-600 dark:text-emerald-400">
                          copied
                        </span>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))}
              {visible.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className="px-4 py-8 text-center text-sm text-gray-500 dark:text-gray-400"
                  >
                    No forms match “{query}”.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        title={pendingDelete ? `Delete “${pendingDelete.title}”?` : 'Delete this form?'}
        body="This also deletes every response collected against it. This cannot be undone."
        confirmLabel="Delete form"
        variant="danger"
        busy={fetcher.state !== 'idle'}
        onConfirm={() => pendingDelete && remove(pendingDelete)}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
}
