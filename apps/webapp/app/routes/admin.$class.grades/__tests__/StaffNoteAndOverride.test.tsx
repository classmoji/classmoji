// @vitest-environment jsdom
/**
 * The gradebook row's private-note button and the Override column's cell,
 * MOUNTED on a data router: each must post exactly the body the gradebook
 * action reads, to the gradebook's own URL (the submission panel may be open
 * over it), and nothing else.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('~/components', () => ({
  UserThumbnailView: ({ user }: { user: { name: string | null } }) => <span>{user.name}</span>,
}));

const { default: StaffNoteButton } = await import('../StaffNoteButton');
const { default: LetterOverrideCell } = await import('../LetterOverrideCell');

const ACTION_PATH = '/admin/intro-101/grades';
const SCALE = [
  { letter_grade: 'A', min_grade: 93 },
  { letter_grade: 'B', min_grade: 80 },
];

let container: HTMLDivElement;
let root: Root;
let posted: unknown[];
let answer: Record<string, unknown>;

beforeAll(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  posted = [];
  answer = { success: true };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

const mount = async (element: React.ReactNode) => {
  const router = createMemoryRouter(
    [
      {
        path: ACTION_PATH,
        element,
        action: async ({ request }) => {
          posted.push(await request.json());
          return answer;
        },
      },
    ],
    { initialEntries: [ACTION_PATH] }
  );
  await act(async () => {
    root.render(<RouterProvider router={router} />);
  });
};

const settle = () => act(async () => new Promise(r => setTimeout(r, 0)));
const button = (label: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const buttonByText = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    b => b.textContent?.trim() === text
  );
const typeInto = (el: HTMLTextAreaElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
};

const ADA = { name: 'Ada Lovelace', login: 'ada', avatar_url: null };

describe('StaffNoteButton', () => {
  it('offers to add a note when there is none, and posts the new one', async () => {
    await mount(
      <StaffNoteButton student={ADA} membershipId="m-1" note={null} actionPath={ACTION_PATH} />
    );
    act(() => button('Add private note')!.click());

    const textarea = document.querySelector('textarea')!;
    expect(textarea.value).toBe('');
    expect(document.body.textContent).toContain('never shown to the student');
    // Nothing changed yet: Save waits for a change.
    expect(buttonByText('Save')!.disabled).toBe(true);

    act(() => typeInto(textarea, 'asked for an extension'));
    await act(async () => buttonByText('Save')!.click());
    await settle();

    expect(posted).toEqual([
      { intent: 'update-comment', membership_id: 'm-1', comment: 'asked for an extension' },
    ]);
  });

  it('closes once the save has landed', async () => {
    await mount(
      <StaffNoteButton student={ADA} membershipId="m-1" note={null} actionPath={ACTION_PATH} />
    );
    act(() => button('Add private note')!.click());
    act(() => typeInto(document.querySelector('textarea')!, 'done'));
    await act(async () => buttonByText('Save')!.click());
    await settle();
    await settle();

    expect(posted).toHaveLength(1);
    // Closing: antd starts its leave animation (jsdom never finishes it).
    expect(document.querySelector('.ant-modal')!.className).toContain('ant-zoom-leave');
  });

  it('opens on the stored note, and clears it with an empty one', async () => {
    await mount(
      <StaffNoteButton student={ADA} membershipId="m-1" note="old" actionPath={ACTION_PATH} />
    );
    act(() => button('Edit private note')!.click());

    const textarea = document.querySelector('textarea')!;
    expect(textarea.value).toBe('old');
    act(() => typeInto(textarea, ''));
    await act(async () => buttonByText('Save')!.click());
    await settle();

    expect(posted).toEqual([{ intent: 'update-comment', membership_id: 'm-1', comment: '' }]);
  });

  it('keeps the modal and the draft open with the error when the save is refused', async () => {
    answer = { error: 'Student not found.' };
    await mount(
      <StaffNoteButton student={ADA} membershipId="m-1" note={null} actionPath={ACTION_PATH} />
    );
    act(() => button('Add private note')!.click());
    act(() => typeInto(document.querySelector('textarea')!, 'draft'));
    await act(async () => buttonByText('Save')!.click());
    await settle();

    expect(document.body.textContent).toContain('Student not found.');
    expect(document.querySelector('textarea')!.value).toBe('draft');
  });
});

describe('LetterOverrideCell', () => {
  it('shows the stored override', async () => {
    await mount(
      <LetterOverrideCell
        membershipId="m-1"
        override="A"
        computed="B"
        letterGradeMappings={SCALE}
        actionPath={ACTION_PATH}
      />
    );
    expect(container.textContent).toContain('A');
    expect(posted).toEqual([]);
  });

  const openSelect = () =>
    act(() => {
      container
        .querySelector('.ant-select')!
        .dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
  const pick = async (label: string) => {
    const option = [...document.querySelectorAll<HTMLElement>('.ant-select-item-option')].find(
      o => o.textContent === label
    )!;
    await act(async () => option.click());
    await settle();
  };
  const cell = (override: string | null) => (
    <LetterOverrideCell
      membershipId="m-1"
      override={override}
      computed="B"
      letterGradeMappings={SCALE}
      actionPath={ACTION_PATH}
    />
  );

  it("offers the classroom's letters, the empty choice naming the computed one", async () => {
    await mount(cell(null));
    openSelect();
    expect(
      [...document.querySelectorAll('.ant-select-item-option')].map(o => o.textContent)
    ).toEqual(['Computed (B)', 'A', 'B']);
  });

  it('posts the picked letter', async () => {
    await mount(cell(null));
    openSelect();
    await pick('A');
    expect(posted).toEqual([{ membership_id: 'm-1', letter_grade: 'A' }]);
  });

  it('posts the empty choice to clear an override', async () => {
    await mount(cell('A'));
    openSelect();
    await pick('Computed (B)');
    expect(posted).toEqual([{ membership_id: 'm-1', letter_grade: '' }]);
  });

  it('shows a dash without one', async () => {
    await mount(
      <LetterOverrideCell
        membershipId="m-1"
        override={null}
        computed="B"
        letterGradeMappings={SCALE}
        actionPath={ACTION_PATH}
      />
    );
    expect(container.textContent).toBe('–');
  });
});
