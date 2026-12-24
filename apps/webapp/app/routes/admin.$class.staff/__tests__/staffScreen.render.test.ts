/**
 * REAL render tests for the Teaching Staff screen and its add form.
 *
 * Two things changed that only a render can check.
 *
 * 1. The page used to draw for an owner and nobody else — the loader was
 *    OWNER-gated, so the non-owner branch had never executed. It now serves
 *    /assistant/:class/staff and /teacher/:class/staff, where `canManage` is
 *    false and every management affordance has to be absent, not merely
 *    disabled. Absent is the claim, so the markup is the evidence.
 * 2. The invite form can offer OWNER, which must never be one click.
 *
 * apps/webapp has NO @testing-library/react — see package.json. Rather than fake
 * a render, this mounts the components for real with `react-dom/server`, which
 * executes every column `render` callback on every row exactly as the server
 * render of the page does.
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

// Real implementations, reached relatively because `~` is not aliased in
// vitest.config.ts.
vi.mock('~/components', async () => ({
  TableActionButtons: (await import('../../../components/ui/buttons/TableActionButtons')).default,
  RowActionButton: (await import('../../../components/ui/buttons/RowActionButton')).default,
  UserThumbnailView: (await import('../../../components/features/profile/UserThumbnailView'))
    .default,
  InlineNotice: (await import('../../../components/ui/feedback/InlineNotice')).default,
  PageTitle: (await import('../../../components/ui/display/PageTitle')).default,
  SearchInput: () => null,
  ButtonNew: ({ children }: { children?: React.ReactNode }) =>
    createElement('button', { type: 'button' }, children),
}));

vi.mock('~/hooks', () => ({
  useGlobalFetcher: () => ({ fetcher: { submit: vi.fn() }, notify: vi.fn() }),
  useDisclosure: () => ({ show: vi.fn(), close: vi.fn(), visible: false }),
  useProportionalTable: ({ weights }: { weights: Record<string, number> }) => ({
    columnWidths: Object.fromEntries(Object.keys(weights).map(key => [key, '10%'])),
    containerProps: { ref: { current: null }, className: '', style: {} },
    overlayProps: { className: '', 'aria-hidden': true },
  }),
}));

vi.mock('~/constants', () => ({
  ActionTypes: { SAVE_USER: 'save-user', REMOVE_USER: 'remove-user' },
}));

vi.mock('@classmoji/ui-components', async importOriginal => {
  const actual = await importOriginal<typeof import('@classmoji/ui-components')>();
  return { ...actual, useCallout: () => ({ show: vi.fn() }) };
});

vi.mock('@classmoji/auth/client', () => ({
  authClient: { admin: { impersonateUser: vi.fn() } },
}));
vi.mock('~/utils/impersonationReturn', () => ({ rememberImpersonationReturn: vi.fn() }));

// The loader half of the route module pulls in the service layer and the auth
// helpers; only the component is under test here.
vi.mock('@classmoji/services', () => ({
  ClassmojiService: { classroomMembership: {}, staff: {} },
  StaffServiceError: class StaffServiceError extends Error {},
}));
vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomTeachingTeam: vi.fn(),
  requireClassroomAdmin: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  mayViewAs: vi.fn(),
}));
vi.mock('~/utils/helpers', () => ({ waitForRunCompletion: vi.fn() }));

const StaffScreen = (await import('../route.tsx')).default;
const FormStaff = (await import('../FormStaff')).default;
const UngradedChoice = (await import('../UngradedChoice')).default;

// ─── Row fixtures, shaped exactly as the loader emits them ──────────────────

const row = (over: Record<string, unknown>) => ({
  id: 'user-1',
  name: 'Ada Lovelace',
  login: 'ada',
  avatar_url: 'https://avatars.githubusercontent.com/u/424242?v=4',
  role: 'ASSISTANT',
  is_grader: false,
  has_accepted_invite: true,
  ...over,
});

const OWNER_ROW = row({ id: 'user-owner', name: 'Grace Hopper', login: 'grace', role: 'OWNER' });
const TEACHER_ROW = row({ id: 'user-teach', name: 'Alan Turing', login: 'alan', role: 'TEACHER' });
const ASSISTANT_ROW = row({});

const ALL_ROWS = [OWNER_ROW, TEACHER_ROW, ASSISTANT_ROW];

const renderScreen = (props: {
  staff: Record<string, unknown>[];
  invitations?: Record<string, unknown>[];
  canManage: boolean;
  canViewAs?: boolean;
}) =>
  renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: ['/admin/cs52-26f/staff'] },
      createElement(
        Routes,
        null,
        createElement(Route, {
          path: '/:role/:class/staff',
          element: createElement(StaffScreen, { loaderData: props } as never),
        })
      )
    )
  );

const renderForm = (initialRole?: 'ASSISTANT' | 'TEACHER' | 'OWNER') =>
  renderToStaticMarkup(createElement(FormStaff, { close: vi.fn(), initialRole }));

// ─── The read-only branch, which had never rendered ─────────────────────────

describe('Teaching Staff screen with canManage=false', () => {
  it('renders every role without throwing', () => {
    expect(() => renderScreen({ staff: ALL_ROWS, canManage: false })).not.toThrow();
  });

  it('still shows the whole team — that is the point of the widening', () => {
    const html = renderScreen({ staff: ALL_ROWS, canManage: false });

    expect(html).toContain('Grace Hopper');
    expect(html).toContain('Alan Turing');
    expect(html).toContain('Ada Lovelace');
    expect(html).toContain('Owner');
    expect(html).toContain('Teacher');
    expect(html).toContain('Assistant');
  });

  it('offers no way in to the add form', () => {
    const html = renderScreen({ staff: ALL_ROWS, canManage: false });

    expect(html).not.toContain('Invite staff');
    // The modal that holds the role selector is not mounted at all, so the
    // selector is unreachable rather than merely hidden.
    expect(html).not.toContain('Invite teaching staff');
  });

  it('drops the whole Actions column, not just its buttons', () => {
    const html = renderScreen({ staff: ALL_ROWS, canManage: false });

    expect(html).not.toContain('Actions');
    expect(html).not.toContain('Remove');
    expect(html).not.toContain('View as');
  });

  it('shows the grader flag as text, with no control to change it', () => {
    const html = renderScreen({ staff: [row({ is_grader: true })], canManage: false });

    expect(html).toContain('Grader Role');
    expect(html).not.toContain('type="radio"');
  });
});

// ─── The manage branch ──────────────────────────────────────────────────────

describe('Teaching Staff screen with canManage=true', () => {
  it('offers the add form and the actions column', () => {
    const html = renderScreen({ staff: ALL_ROWS, canManage: true });

    expect(html).toContain('Invite staff');
    expect(html).toContain('Actions');
    expect(html).toContain('Remove');
  });

  it('renders a grader toggle for the roles that grade', () => {
    const assistant = renderScreen({ staff: [ASSISTANT_ROW], canManage: true });
    const teacher = renderScreen({ staff: [TEACHER_ROW], canManage: true });

    expect(assistant).toContain('type="radio"');
    expect(teacher).toContain('type="radio"');
  });

  it('renders NO grader toggle on an owner row — the service refuses the flag', () => {
    // updateStaff throws grader_flag_invalid for OWNER, so a control that could
    // only ever fail must not exist.
    const html = renderScreen({ staff: [OWNER_ROW], canManage: true });

    expect(html).not.toContain('type="radio"');
  });

  it('offers Remove on an owner row but not the grading drawer', () => {
    // The drawer is a grading-progress view; an owner has no grading queue.
    const html = renderScreen({ staff: [OWNER_ROW], canManage: true });

    expect(html).toContain('Remove');
    expect(html).not.toContain('data-testid="user-thumbnail-view"');
  });

  it('offers the grading drawer on the roles that grade', () => {
    expect(renderScreen({ staff: [ASSISTANT_ROW], canManage: true })).toContain(
      'data-testid="user-thumbnail-view"'
    );
    expect(renderScreen({ staff: [TEACHER_ROW], canManage: true })).toContain(
      'data-testid="user-thumbnail-view"'
    );
  });

  it('offers "View as" on the same roles the drawer does', () => {
    // The list used to offer it on ASSISTANT alone while the drawer offered it
    // for TEACHER too, so the same person had it in one place and not the
    // other. Teacher in both is the intent.
    const viewAs = { canManage: true, canViewAs: true };
    expect(renderScreen({ staff: [ASSISTANT_ROW], ...viewAs })).toContain('View as');
    expect(renderScreen({ staff: [TEACHER_ROW], ...viewAs })).toContain('View as');
    expect(renderScreen({ staff: [OWNER_ROW], ...viewAs })).not.toContain('View as');
  });

  it('offers "View as" only when the loader says the viewer may (platform admins)', () => {
    const html = renderScreen({ staff: ALL_ROWS, canManage: true, canViewAs: false });

    expect(html).toContain('Remove');
    expect(html).not.toContain('View as');
  });

  it('offers no "View as" on an owner row', () => {
    // There is no owner shell to view: the impersonation prefixes are the
    // assistant and teacher ones.
    expect(renderScreen({ staff: [OWNER_ROW], canManage: true })).not.toContain('View as');
  });
});

// ─── Open invitations ───────────────────────────────────────────────────────

describe('Teaching Staff screen with someone invited', () => {
  const INVITATION = {
    id: 'inv-1',
    name: 'Alan Turing',
    role: 'TEACHER',
    state: 'invited',
    sent_at: new Date('2026-12-22T12:00:00Z'),
    email: 'alan@invited.test',
  };

  it('lists them as invited, with their role, Resend and Cancel, for an owner', () => {
    const html = renderScreen({ staff: [], invitations: [INVITATION], canManage: true });

    for (const text of [
      'Alan Turing',
      'alan@invited.test',
      'Teacher',
      'Invited',
      'Resend',
      'Cancel',
    ])
      expect(html).toContain(text);
    // A screen reader hears whose invitation each button is about.
    expect(html).toContain('aria-label="Resend the invitation to Alan Turing"');
    expect(html).toContain('aria-label="Cancel the invitation to Alan Turing"');
    expect(html).not.toContain('Remove');
    expect(html).not.toContain('type="radio"');
    expect(html).not.toContain('View as');
  });

  it('lists them above the staff, and says which expired or never left', () => {
    const html = renderScreen({
      staff: [ASSISTANT_ROW],
      invitations: [
        { ...INVITATION, state: 'expired' },
        { ...INVITATION, id: 'inv-2', state: 'not_sent', sent_at: null },
      ],
      canManage: true,
    });
    expect(html).toContain('Expired');
    expect(html).toContain('Not sent');
    expect(html.indexOf('Alan Turing')).toBeLessThan(html.indexOf(ASSISTANT_ROW.name));
  });

  it('shows the address when no name was given', () => {
    const html = renderScreen({
      staff: [],
      invitations: [{ ...INVITATION, name: null }],
      canManage: true,
    });
    expect(html).toContain('alan@invited.test');
  });

  it('shows the rest of the staff who was invited, with nothing to act on', () => {
    const { email: _email, ...withoutAddress } = INVITATION;
    const html = renderScreen({
      staff: [],
      invitations: [withoutAddress, { ...withoutAddress, id: 'inv-2', name: null }],
      canManage: false,
    });
    expect(html).toContain('Alan Turing');
    expect(html).toContain('No name given');
    expect(html).not.toContain('Resend');
    expect(html).not.toContain('Cancel');
  });
});

// ─── The add form ───────────────────────────────────────────────────────────

describe('FormStaff — the role selector', () => {
  it('offers all three staff roles', () => {
    const html = renderForm();

    expect(html).toContain('Assistant');
    expect(html).toContain('Teacher');
    expect(html).toContain('Co-owner');
  });

  it('opens on Assistant, the common case', () => {
    const html = renderForm();

    expect(html).toContain('Grades work assigned to them');
    expect(html).not.toContain('full control of this classroom');
  });

  it('submits directly for a non-owner role', () => {
    // Nothing to confirm: a submit button that posts on click.
    expect(renderForm('TEACHER')).toContain('type="submit"');
    expect(renderForm('TEACHER')).toContain('Send invitation');
  });
});

describe('FormStaff — what the instructor has to type', () => {
  it('demands the email and nothing else, and never a username', () => {
    // antd marks a required field's label with this class, so the count is the
    // evidence that exactly one field is mandatory. The lookahead leaves out
    // the longer `-mark-hidden` class the same label carries (the form hides
    // the asterisk, as the other modal forms do).
    const html = renderForm();

    expect(html.match(/ant-form-item-required(?![\w-])/g) ?? []).toHaveLength(1);
    expect(html).toMatch(/ant-form-item-required[^>]*>Email/);
    expect(html).toContain('Name (optional)');
    expect(html).not.toMatch(/username/i);
  });
});

describe('FormStaff — granting OWNER', () => {
  it('cannot be submitted by the button itself', () => {
    // The submit control degrades to a plain button wrapped in a Popconfirm, so
    // the click opens the confirmation instead of posting the form. If this
    // ever reads type="submit" again, granting ownership became one click.
    const html = renderForm('OWNER');

    expect(html).toContain('Invite co-owner');
    expect(html).not.toContain('type="submit"');
    expect(html).toContain('type="button"');
  });

  it('says plainly what a co-owner can do before the click', () => {
    const html = renderForm('OWNER');

    expect(html).toContain('full control of this classroom');
    expect(html).toContain('deleting');
  });

  it('says a co-owner is a Classmoji role, not a Github organization admin', () => {
    // The distinction is load-bearing: the danger-zone GitHub cleanup runs with
    // the requester's own credentials and will fail for a co-owner who is not
    // an org admin.
    const html = renderForm('OWNER');

    expect(html).toContain('not a Github organization admin');
    expect(html).toContain('Github credentials');
  });
});

// ─── The remove dialog's ungraded-submissions choice ────────────────────────

describe('UngradedChoice — what happens to ungraded submissions', () => {
  const renderChoice = (over: Partial<{ count: number; canReassign: boolean }> = {}) =>
    renderToStaticMarkup(
      createElement(UngradedChoice, {
        name: 'Ada Lovelace',
        count: 9,
        canReassign: true,
        value: 'reassign',
        onChange: vi.fn(),
        ...over,
      })
    );

  it('states the count and offers the three choices, reassign selected', () => {
    const html = renderChoice();

    expect(html).toContain('Ada Lovelace is assigned 9 ungraded submissions.');
    expect(html).toContain('Spread across other graders');
    expect(html).toContain('Unassign');
    expect(html).toContain('Leave as is');
    expect(html.match(/type="radio"/g)).toHaveLength(3);
    // The checked radio is the reassign one.
    expect(html).toMatch(/value="reassign"[^>]*checked|checked[^>]*value="reassign"/);
  });

  it('uses the singular for one submission', () => {
    expect(renderChoice({ count: 1 })).toContain('is assigned 1 ungraded submission.');
  });

  it('disables reassign and says why when nobody else grades', () => {
    const html = renderChoice({ canReassign: false });

    expect(html).toContain('No other assistant or teacher is marked as a grader.');
    expect(html).toMatch(/value="reassign"[^>]*disabled|disabled[^>]*value="reassign"/);
  });

  it('uses dark-mode-aware ink tokens on its text, not literal grays', () => {
    const html = renderChoice();
    expect(html).toContain('text-ink-0');
    expect(html).toContain('text-ink-3');
    expect(html).not.toMatch(/text-gray-\d/);
  });

  it('sets the graded-submissions note apart from the choices', () => {
    expect(renderChoice()).toMatch(
      /<p class="mt-2 [^"]*text-ink-3">Graded submissions keep their grader\./
    );
  });
});
