// @vitest-environment jsdom
/**
 * The staff attempt drawer's grade blocks, rendered in a data router:
 *
 *   - resolving the open request in its banner shows the toast after the
 *     banner has gone (the loader revalidates without the request), because
 *     the toast lives in `QuizResolveToast`, which stays mounted;
 *   - a read-only classroom (no `panel` on the banner) shows the request with
 *     a "View in Regrade/Resubmit Requests" link to the queue, and no
 *     "Resolve" wording or form anywhere;
 *   - the picker marks the attempt's current grade "current", and picking it
 *     says it keeps the score (the resolve button then reads "Keep score").
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider, useLoaderData } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StaffAttemptGradePanel } from '~/utils/quizPayloads';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const callout = vi.hoisted(() => ({ show: vi.fn() }));
vi.mock('@classmoji/ui-components', async importOriginal => {
  const actual = await importOriginal<typeof import('@classmoji/ui-components')>();
  return { ...actual, useCallout: () => callout };
});
// The late shield posts through the app's global fetcher.
const globalFetcher = vi.hoisted(() => ({ submit: vi.fn(), notify: vi.fn() }));
vi.mock('~/hooks', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useGlobalFetcher: () => ({
    fetcher: { submit: globalFetcher.submit, data: undefined },
    notify: globalFetcher.notify,
  }),
}));
vi.mock('~/components/ui/display/Emoji', () => ({
  default: ({ emoji }: { emoji: string }) => <span data-emoji={emoji} />,
}));

const { QuizAttemptGradePanel, QuizRegradeRequestBanner, QuizResolveToast } =
  await import('../QuizAttemptGradePanel');

const panel = (over: Partial<StaffAttemptGradePanel> = {}): StaffAttemptGradePanel => ({
  attemptId: 'att-1',
  adjustable: true,
  canEdit: true,
  grade: {
    emoji: 'eyes',
    originalEmoji: null,
    adjusted: false,
    band: null,
    lateHours: null,
    countedEmoji: null,
    lateWaived: false,
    countsTowardGrade: null,
  },
  adjustedEmoji: null,
  orphaned: false,
  comment: null,
  adjustedByName: null,
  adjustedAt: null,
  commentByName: null,
  commentAt: null,
  scaleEmojis: ['rocket', '+1', 'eyes', '-1'],
  countedByEmoji: { rocket: 'rocket', '+1': '+1', eyes: 'eyes', '-1': '-1' },
  openRequest: {
    id: 'req-1',
    comment: 'Q2 was right.',
    studentName: 'Ada',
    createdAt: '2026-10-20T10:00:00.000Z',
  },
  ...over,
});

/** The drawer's `beforeResults` slot, as the route renders it. */
function Blocks() {
  const p = useLoaderData() as StaffAttemptGradePanel;
  return (
    <>
      <QuizResolveToast attemptId={p.attemptId} />
      {p.openRequest && (
        <QuizRegradeRequestBanner
          request={p.openRequest}
          queueUrl={
            p.canEdit
              ? `/admin/cs1/regrade-requests?resolve=${p.openRequest.id}`
              : '/admin/cs1/regrade-requests'
          }
          panel={p.canEdit ? p : null}
        />
      )}
      {p.adjustable && <QuizAttemptGradePanel panel={p} />}
    </>
  );
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  callout.show.mockClear();
  // antd reads matchMedia.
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
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const mount = async (
  loader: () => StaffAttemptGradePanel,
  action: (body: unknown) => unknown = () => ({})
) => {
  const router = createMemoryRouter(
    [
      {
        path: '/admin/:class/quizzes/:quizId/attempt/:attemptId',
        loader,
        action: async ({ request }) => action(await request.json()),
        element: <Blocks />,
      },
    ],
    { initialEntries: ['/admin/cs1/quizzes/quiz-1/attempt/att-1'] }
  );
  await act(async () => {
    root.render(<RouterProvider router={router} />);
  });
  return router;
};

const byTestId = (id: string) => container.querySelector(`[data-testid="${id}"]`);
const click = async (el: Element | null) => {
  if (!el) throw new Error('missing element');
  await act(async () => {
    (el as HTMLElement).click();
  });
};
const type = async (el: Element | null, value: string) => {
  if (!el) throw new Error('missing element');
  const input = el as HTMLTextAreaElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const settle = () => act(async () => new Promise(resolve => setTimeout(resolve, 0)));

describe('the drawer resolve toast', () => {
  it('shows after the banner is gone, from the component that stays mounted', async () => {
    let open = true;
    const bodies: unknown[] = [];
    await mount(
      () => panel({ openRequest: open ? panel().openRequest : null }),
      body => {
        bodies.push(body);
        open = false;
        return { success: 'Score adjusted' };
      }
    );

    expect(byTestId('quiz-regrade-banner')).not.toBeNull();
    await click(byTestId('quiz-emoji-option-+1'));
    await type(byTestId('quiz-resolve-reply'), 'Adjusted.');
    await click(byTestId('quiz-regrade-resolve-submit'));
    await settle();

    expect(bodies).toEqual([
      expect.objectContaining({ _action: 'resolve', requestId: 'req-1', resolution: 'APPROVED' }),
    ]);
    // The request is resolved: the banner is gone, the toast still shows.
    expect(byTestId('quiz-regrade-banner')).toBeNull();
    expect(callout.show).toHaveBeenCalledWith(
      expect.objectContaining({ variant: 'success', title: 'Score adjusted' })
    );
  });

  it('does not toast an old result on mount', async () => {
    await mount(() => panel());
    expect(callout.show).not.toHaveBeenCalled();
  });
});

describe('a read-only classroom', () => {
  it('shows the request with a View link to the queue, and no Resolve anywhere', async () => {
    await mount(() => panel({ canEdit: false }));
    const banner = byTestId('quiz-regrade-banner');
    expect(banner?.textContent).toContain('Q2 was right.');
    const link = byTestId('quiz-regrade-banner-link') as HTMLAnchorElement;
    expect(link.textContent).toBe('View in Regrade/Resubmit Requests');
    expect(link.getAttribute('href')).toBe('/admin/cs1/regrade-requests');
    expect(container.textContent).not.toMatch(/Resolve/);
    expect(byTestId('quiz-regrade-resolve')).toBeNull();
    expect(byTestId('quiz-adjust-open')).toBeNull();
  });
});

describe('the picker marks the current grade', () => {
  it('in the banner: "current", and picking it keeps the score', async () => {
    await mount(() => panel());
    const current = byTestId('quiz-emoji-option-eyes');
    expect(current?.querySelector('[data-testid="quiz-emoji-current"]')?.textContent).toBe(
      'current'
    );
    expect(container.querySelectorAll('[data-testid="quiz-emoji-current"]')).toHaveLength(1);

    await click(current);
    expect(byTestId('quiz-resolve-keeps')?.textContent).toMatch(/keeps the score/);
    expect(byTestId('quiz-regrade-resolve-submit')?.textContent).toBe('Keep score');

    await click(byTestId('quiz-emoji-option-+1'));
    expect(byTestId('quiz-resolve-keeps')).toBeNull();
    expect(byTestId('quiz-regrade-resolve-submit')?.textContent).toBe('Adjust score');
  });

  it('in the adjust panel too', async () => {
    await mount(() => panel({ openRequest: null }));
    await click(byTestId('quiz-adjust-open'));
    const panelEl = byTestId('quiz-adjust-panel');
    expect(
      panelEl?.querySelector(
        '[data-testid="quiz-emoji-option-eyes"] [data-testid="quiz-emoji-current"]'
      )
    ).not.toBeNull();
    await click(panelEl!.querySelector('[data-testid="quiz-emoji-option-eyes"]'));
    expect(byTestId('quiz-adjust-keeps')?.textContent).toMatch(/keeps the score/);
  });
});

describe('an orphaned adjustment (E17)', () => {
  const orphaned = (over: Partial<StaffAttemptGradePanel> = {}) =>
    panel({ openRequest: null, adjustedEmoji: 'heart', orphaned: true, ...over });

  it('shows the AI grade with a "needs remap" chip', async () => {
    await mount(() => orphaned());
    const chip = byTestId('quiz-grade-needs-remap');
    expect(chip?.textContent).toBe('Needs remap');
    expect(container.querySelector('[data-emoji="eyes"]')).not.toBeNull();
    expect(container.querySelector('[data-emoji="heart"]')).toBeNull();
  });

  it('shows the chip beside the grade when there is a comment too', async () => {
    await mount(() => orphaned({ comment: 'See Q2.' }));
    expect(byTestId('quiz-grade-needs-remap')).not.toBeNull();
  });

  it('opens the picker with nothing picked', async () => {
    await mount(() => orphaned());
    await click(byTestId('quiz-adjust-open'));
    expect(container.querySelectorAll('[aria-checked="true"]')).toHaveLength(0);
  });

  it('no chip on an adjustment in effect or none', async () => {
    await mount(() => panel({ openRequest: null }));
    expect(byTestId('quiz-grade-needs-remap')).toBeNull();
  });
});

describe('the late shield (#813)', () => {
  const late = (lateHours: number, lateWaived = false) => ({
    ...panel().grade!,
    lateHours,
    lateWaived,
  });
  const waiver = (over: Record<string, unknown> = {}) => ({
    assignmentId: 'asg-1',
    studentId: 'stu-1',
    waived: false,
    canWaive: true,
    ...over,
  });

  beforeEach(() => {
    globalFetcher.submit.mockClear();
    globalFetcher.notify.mockClear();
  });

  it('offers an owner or teacher "Waive late penalty" on a late attempt, and posts it', async () => {
    await mount(() => panel({ openRequest: null, grade: late(6), lateWaiver: waiver() }));

    const row = byTestId('quiz-late-waiver');
    expect(row?.textContent).toContain('6h late');
    const button = row?.querySelector('button[aria-label="Waive late penalty"]') ?? null;
    await click(button);

    expect(globalFetcher.submit).toHaveBeenCalledWith(
      { assignment_id: 'asg-1', student_id: 'stu-1', waived: true },
      expect.objectContaining({
        method: 'post',
        action: '/api/quizLateWaiver/cs1',
        encType: 'application/json',
      })
    );
  });

  it('shows "Late waived" with "Restore late penalty" once waived', async () => {
    await mount(() =>
      panel({ openRequest: null, grade: late(0, true), lateWaiver: waiver({ waived: true }) })
    );

    const row = byTestId('quiz-late-waiver');
    expect(row?.textContent).toContain('Late waived');
    expect(row?.querySelector('button[aria-label="Restore late penalty"]')).not.toBeNull();
  });

  it('shows an assistant the state only, never the shield', async () => {
    await mount(() =>
      panel({
        openRequest: null,
        grade: late(0, true),
        lateWaiver: waiver({ waived: true, canWaive: false }),
      })
    );

    expect(byTestId('quiz-late-waiver')?.textContent).toContain('Late waived');
    expect(byTestId('quiz-late-waiver')?.querySelector('button')).toBeNull();
  });

  it('shows nothing for an on-time attempt that is not waived', async () => {
    await mount(() => panel({ openRequest: null, grade: late(0), lateWaiver: waiver() }));
    expect(byTestId('quiz-late-waiver')).toBeNull();
  });
});
