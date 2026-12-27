// @vitest-environment jsdom
/**
 * The module card's header and its Module actions menu from the keyboard,
 * MOUNTED with antd's real Dropdown: the menu is portaled but sits in the
 * header's React tree, so its keys bubble to the header's own key handler.
 * Space on an item, and the repeats of an Enter held on the kebab, leave the
 * card as it was; Enter and Space on the header itself still toggle it.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { App } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CourseworkRow } from '../useCourseworkDrag';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom has no matchMedia; antd's breakpoint hook reads it.
window.matchMedia ??= (() => ({
  matches: false,
  addEventListener: () => {},
  removeEventListener: () => {},
  addListener: () => {},
  removeListener: () => {},
})) as unknown as typeof window.matchMedia;

const fetcher = vi.hoisted(() => ({ submit: vi.fn(), state: 'idle', data: undefined }));
vi.mock('react-router', () => ({
  useFetcher: () => fetcher,
  useLocation: () => ({ pathname: '/admin/cs52/modules' }),
  useNavigate: () => vi.fn(),
}));
vi.mock('~/routes/admin.$class.modules/ModuleFormModal', () => ({ default: () => null }));
vi.mock('~/components/features/assignments/AssignmentFormModal', () => ({ default: () => null }));
vi.mock('~/components/features/assignments/AssignmentsTable', () => ({
  ASSIGNMENT_TYPE_META: {},
  assignmentTarget: () => null,
}));
vi.mock('../AddContentItemModal', () => ({ default: () => null }));
vi.mock('~/components/features/repositories/RepositoryFormDrawer', () => ({
  default: () => null,
}));
vi.mock('~/components/features/assignments/useOrphanedRepositoryPrompt', () => ({
  useOrphanedRepositoryPrompt: () => {},
}));
vi.mock('~/components/features/repositories/useRepositoryActions', () => ({
  useRepositoryActions: () => ({
    confirmPublishAssignment: vi.fn(),
    confirmSync: vi.fn(),
    pending: null,
    editRepository: vi.fn(),
    editingRepositoryTitle: null,
    closeRepositoryForm: vi.fn(),
  }),
}));

const { default: ModuleCard } = await import('../ModuleCard');

const list = (items: CourseworkRow[]) => ({
  items,
  rowProps: () => undefined,
  handleProps: () => undefined,
  rowClassName: () => '',
});

const onToggle = vi.fn();
let container: HTMLDivElement;
let root: Root;
// rc-menu moves focus only among items it finds laid out (an offsetParent);
// jsdom lays nothing out, so every element here sits in its parent.
const offsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')!;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame'] });
  onToggle.mockClear();
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get(this: HTMLElement) {
      return this.parentElement;
    },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetParent);
  vi.useRealTimers();
});

const settle = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });

const KEY_CODES: Record<string, number> = { Enter: 13, ' ': 32, ArrowDown: 40 };
const key = (target: Element, name: string, repeat = false) => {
  const event = new KeyboardEvent('keydown', {
    key: name,
    repeat,
    bubbles: true,
    cancelable: true,
  });
  // jsdom's KeyboardEvent drops keyCode and which from the init; rc-menu reads `which`.
  Object.defineProperty(event, 'keyCode', { value: KEY_CODES[name] });
  Object.defineProperty(event, 'which', { value: KEY_CODES[name] });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
};

const mount = () =>
  act(() =>
    root.render(
      <App>
        <ModuleCard
          module={
            {
              id: 'mod-1',
              title: 'Week 1',
              slug: 'week-1',
              description: null,
              position: 0,
              is_published: true,
              is_public: false,
              items: [],
              assignments: [],
              hasUnlistedAssignments: false,
            } as never
          }
          index={0}
          classSlug="cs52"
          slidesUrl="http://slides"
          expanded={false}
          onToggle={onToggle}
          candidates={{ pages: [], slides: [], quizzes: [], forms: [] }}
          repositories={[]}
          boundFormIds={new Set()}
          quizzesVisible={false}
          coursework={{
            content: list([]),
            assignments: list([]),
            cardProps: undefined,
            isDropTarget: false,
          }}
        />
      </App>
    )
  );

const header = () => container.querySelector<HTMLElement>('[role="button"][tabindex="0"]')!;
const kebab = () =>
  container.querySelector<HTMLButtonElement>('button[aria-label="Module actions: Week 1"]')!;

/** Opens Module actions as a keyboard does: Enter on the kebab is its click. */
async function openFromKeyboard() {
  kebab().focus();
  key(kebab(), 'Enter');
  act(() => kebab().click());
  await settle();
  const menu = document.querySelector<HTMLElement>('.ant-dropdown-menu')!;
  expect(menu.contains(document.activeElement)).toBe(true);
  return menu;
}

describe('ModuleCard header and Module actions, from the keyboard', () => {
  it('toggles on Enter and Space on the header itself', () => {
    mount();
    key(header(), 'Enter');
    key(header(), ' ');
    expect(onToggle).toHaveBeenCalledTimes(2);
  }, 30_000);

  // MUTATION: drop the header's own-target check → Space on the item toggles the card.
  it('leaves the card alone on Space on a menu item', async () => {
    mount();
    await openFromKeyboard();
    key(document.activeElement!, ' ');
    expect(onToggle).not.toHaveBeenCalled();
  }, 30_000);

  // MUTATION: drop the header's own-target check and the repeat's stopPropagation
  // → each repeat that lands on the focused item toggles the card.
  it('leaves the card alone while Enter is held on the kebab', async () => {
    mount();
    await openFromKeyboard();
    // The held key's repeats land on the item the open menu focused.
    for (let i = 0; i < 4; i++) {
      key(document.activeElement ?? document.body, 'Enter', true);
      await settle();
    }
    expect(onToggle).not.toHaveBeenCalled();
    // A repeat chooses nothing: no dialog opened.
    expect(document.querySelector('.ant-modal')).toBeNull();
  }, 30_000);

  it('keeps focus on the kebab when the menu is opened with the mouse', async () => {
    mount();
    act(() => {
      kebab().dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    // A pointer's click carries `detail` 1; a bare click() (0) reads as a key.
    act(() => {
      kebab().dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
      );
    });
    await settle();
    expect(document.querySelector('.ant-dropdown-menu')).not.toBeNull();
    expect(document.activeElement).not.toBe(
      document.querySelector('.ant-dropdown-menu-item-active')
    );
    expect(document.querySelector('.ant-dropdown-menu')!.contains(document.activeElement)).toBe(
      false
    );
  }, 30_000);
});
