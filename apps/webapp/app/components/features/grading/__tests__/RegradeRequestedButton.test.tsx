// @vitest-environment jsdom
/**
 * The "Regrade requested" drawer's own grading: the picker opens blank —
 * never pre-selecting the real grade(s), which the Grade section's own
 * history above it still shows — so a click is a fresh pick, built up from
 * nothing rather than from what's already saved; several emojis can be
 * stacked, a click adds or removes just that one, the same as grading
 * immediately allows. Picks made here while the request is still open are
 * staged, not saved: they reach the server only as part of the same
 * Approve/Deny submit (as the add/remove calls it takes to turn the real
 * grades into the staged set, replayed in order), never on their own and
 * never if the drawer is closed first. Deny and Approve must also agree with
 * the staged set (Deny keeps it as it was, Approve changes it): a mismatch
 * is refused in place, with an amber message, instead of submitting or
 * closing. The Grade history above the picker shows the grader's own
 * original grade (if there was one), an arrow, then everything they've
 * staged — kept and added together, as one set of details, never a chip
 * repeated per emoji — whenever they've touched the picker at all, stacked
 * or replaced alike; another grader's own grade stands beside it, untouched
 * and unarrowed. Either way, the highest-scoring emoji leads, the same
 * order the submission row's own badges sort in, whatever order the grader
 * clicked them in.
 */
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface FetcherCall {
  body: unknown;
  action: string;
}
const calls: FetcherCall[] = [];
// One response per submit, consumed in order; undefined means success.
let responses: Array<{ error?: string } | undefined> = [];

vi.mock('~/hooks', async importOriginal => {
  const actual = await importOriginal<typeof import('~/hooks')>();
  return {
    ...actual,
    useDarkMode: () => ({ isDarkMode: false }),
    useUser: () => ({ user: { id: 'ta-9', name: 'TA' } }),
    // A real fetcher goes idle -> submitting -> idle around each submit, and
    // RegradeRequestedButton's own effect only fires its second step (the
    // resolve, once a staged grade has saved) on that transition: a static
    // stub can't exercise it, so this one actually re-renders through it.
    useGlobalFetcher: () => {
      const [state, setState] = useState<{
        state: 'idle' | 'submitting';
        formAction?: string;
        data?: unknown;
      }>({ state: 'idle' });
      const submit = (body: unknown, opts: { action: string }) => {
        calls.push({ body, action: opts.action });
        setState({ state: 'submitting', formAction: opts.action });
        queueMicrotask(() => {
          const data = responses.shift();
          setState({ state: 'idle', formAction: opts.action, data });
        });
      };
      return { fetcher: { ...state, submit }, notify: vi.fn() };
    },
  };
});

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

const { default: RegradeRequestedButton } = await import('../RegradeRequestedButton');
const { default: useStore } = await import('~/store');
useStore.setState({
  classroom: { slug: 'cs52', git_organization: { login: 'acme', provider: 'GITHUB' } },
} as never);

/** The full detail the drawer fetches — `/api/submission-panel/:class/:submissionId`. */
const detailPayload = (
  /** The viewer's own real row(s): one emoji, several (a real, already-saved stack), or none. */
  ownEmoji: string | string[] | null,
  regradeStatus: 'IN_REVIEW' | 'APPROVED' | 'DENIED' = 'IN_REVIEW',
  /**
   * Another grader's own real row: untouched by anything staged here, unless
   * it predates the regrade (`created_at` defaults to a date after it, so it
   * stays untouched) — then it's this regrade's own prior grade too, every
   * bit as replaceable as if the viewer had given it themselves.
   */
  otherGrades: {
    id: string;
    emoji: string;
    grader_id: string;
    grader_name: string;
    created_at?: string;
  }[] = [],
  previousGrade: string[] = ['red']
) => ({
  submission: {
    id: 'sub-1',
    status: 'CLOSED',
    closed_at: '2026-12-01T00:00:00.000Z',
    provider_issue_number: null,
    is_late: false,
    is_late_override: false,
    num_late_hours: 0,
    extension_hours: 0,
    repo_name: 'lab-ada',
    student_id: 's-ada',
    team_id: null,
    grades: [
      ...(ownEmoji === null ? [] : Array.isArray(ownEmoji) ? ownEmoji : [ownEmoji]).map(
        (emoji, i) => ({
          id: i === 0 ? 'g-ta-9' : `g-ta-9-${i}`,
          emoji,
          grader_id: 'ta-9',
          grader: { id: 'ta-9', name: 'TA' },
          created_at: '2026-12-01T00:00:00.000Z',
        })
      ),
      ...otherGrades.map(g => ({
        id: g.id,
        emoji: g.emoji,
        grader_id: g.grader_id,
        grader: { id: g.grader_id, name: g.grader_name },
        created_at: g.created_at ?? '2026-12-02T00:00:00.000Z',
      })),
    ],
  },
  who: { kind: 'student', id: 's-ada', name: 'Ada', login: 'ada', avatar_url: null },
  assignment: {
    id: 'asg-1',
    title: 'Lab 1',
    weight: 10,
    is_extra_credit: false,
    submission_mode: 'REPO',
    feedback_place: 'ISSUE',
    student_deadline: null,
    module_title: null,
    instructions: null,
  },
  analytics: null,
  submitted_commit: null,
  autograding: null,
  feedback: null,
  regrade: {
    id: 'req-1',
    student_comment: 'Please take another look.',
    previous_grade: previousGrade,
    created_at: '2026-12-01T00:00:00.000Z',
    status: regradeStatus,
    resolved_by: regradeStatus === 'IN_REVIEW' ? null : { id: 'ta-9', name: 'TA' },
    resolved_at: regradeStatus === 'IN_REVIEW' ? null : '2026-12-05T00:00:00.000Z',
    grader_comment: null,
  },
  canMutate: true,
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  calls.length = 0;
  responses = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const stubFetch = (
  ownEmoji: string | string[] | null,
  regradeStatus?: 'IN_REVIEW' | 'APPROVED' | 'DENIED',
  otherGrades?: Parameters<typeof detailPayload>[2],
  previousGrade?: Parameters<typeof detailPayload>[3]
) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        ({
          ok: true,
          json: async () => detailPayload(ownEmoji, regradeStatus, otherGrades, previousGrade),
        }) as unknown as Response
    )
  );
};

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

const render = async () => {
  await act(async () => {
    root.render(
      <RegradeRequestedButton
        submissionId="sub-1"
        open
        name="Ada"
        emojiMappings={{ red: 50, green: 100 }}
      />
    );
  });
};

const openButton = () =>
  container.querySelector<HTMLButtonElement>('[data-testid="regrade-requested-button"]')!;
const emojiOption = (emoji: string) =>
  document.querySelector<HTMLButtonElement>(`[data-testid="emoji-grade-option-${emoji}"] button`)!;
const isSelected = (emoji: string) =>
  emojiOption(emoji).closest('[data-selected]')?.getAttribute('data-selected') === 'true';
const approveButton = () =>
  document.querySelector<HTMLButtonElement>('[data-testid="submission-panel-regrade-approve"]');
const denyButton = () =>
  document.querySelector<HTMLButtonElement>('[data-testid="submission-panel-regrade-deny"]');
const validationMessage = () =>
  document.querySelector('[data-testid="submission-detail-grade-validation"]')?.textContent;
const nowFooter = () =>
  document.querySelector('[data-testid="submission-panel-regrade-was-now"]')?.textContent;
const gradeHistory = () =>
  document.querySelector('[data-testid="submission-detail-grade-history"]');
const gradeHistoryArrows = () =>
  gradeHistory()?.querySelectorAll('[data-testid="submission-detail-grade-arrow"]').length ?? 0;

describe('RegradeRequestedButton: the picker opens blank', () => {
  it('pre-selects nothing, even though the viewer already has a real grade, which the history above still shows', async () => {
    stubFetch('red');
    await render();
    await act(async () => openButton().click());
    await flush();

    expect(isSelected('red')).toBe(false);
    expect(isSelected('green')).toBe(false);
    // The real grade is still shown, with its grader and date, just not
    // pre-checked in the picker below it.
    expect(document.body.textContent).toContain('TA');
    // "now" is never blank: untouched, it's what the grade actually is right
    // now (Deny would keep it), unlike the picker, which is asking for a new
    // pick rather than showing the current one.
    expect(nowFooter()).toMatch(/now:?red/);
  });

  it('a single click picks exactly that grade, not stacked with the real one', async () => {
    stubFetch('red');
    await render();
    await act(async () => openButton().click());
    await flush();

    await act(async () => emojiOption('green').click());
    expect(calls).toHaveLength(0);
    expect(isSelected('green')).toBe(true);
    // Not re-added automatically: a single click replaces, it doesn't stack
    // with the real grade unless that's also clicked.
    expect(isSelected('red')).toBe(false);
  });

  it('clicking several emojis stacks them, same as the immediate picker', async () => {
    stubFetch('red');
    await render();
    await act(async () => openButton().click());
    await flush();

    await act(async () => emojiOption('green').click());
    await act(async () => emojiOption('red').click());
    expect(isSelected('green')).toBe(true);
    expect(isSelected('red')).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('closing the drawer without resolving discards every staged pick', async () => {
    stubFetch('red');
    await render();
    await act(async () => openButton().click());
    await flush();

    await act(async () => emojiOption('green').click());
    const closeBtn = document.querySelector<HTMLButtonElement>('.ant-drawer-close')!;
    await act(async () => closeBtn.click());
    expect(calls).toHaveLength(0);
  });
});

describe('RegradeRequestedButton: the Grade history above the picker', () => {
  it('stacking a new grade beside the kept real one shows the original, an arrow, then one merged detail for both', async () => {
    stubFetch('red');
    await render();
    await act(async () => openButton().click());
    await flush();

    // Green is new; red is kept (re-clicked), not removed — still a real
    // change for this grader (nothing before this click), so the original
    // (red alone) leads, an arrow, then one merged "after" set carrying both
    // emoji under one name and date, never a chip repeated per emoji.
    await act(async () => emojiOption('green').click());
    await act(async () => emojiOption('red').click());

    expect(gradeHistoryArrows()).toBe(1);
    const text = gradeHistory()!.textContent!;
    const beforeRedIndex = text.indexOf(':red:');
    expect(beforeRedIndex).toBeGreaterThan(-1);
    // The merged "after" set: highest score first (green: 100, red: 50),
    // both after the original.
    const greenIndex = text.indexOf(':green:');
    expect(greenIndex).toBeGreaterThan(beforeRedIndex);
    const afterRedIndex = text.indexOf(':red:', greenIndex);
    expect(afterRedIndex).toBeGreaterThan(greenIndex);
    // One name per group, not one per emoji: "TA" appears twice total (the
    // original, and once for the whole merged "after" set), never three times.
    expect(text.match(/TA/g)).toHaveLength(2);
    // The footer's "now" sorts the same way, whatever order the clicks came
    // in — read only what comes after the "now" label, since "was" (red)
    // leads the same footer and would otherwise be mistaken for it.
    const now = nowFooter()!.slice(nowFooter()!.indexOf('now'));
    expect(now.indexOf(':green:')).toBeGreaterThan(-1);
    expect(now.indexOf(':red:')).toBeGreaterThan(now.indexOf(':green:'));
  });

  it('replacing the real grade (nothing kept) shows one arrow from the old grade to the new', async () => {
    stubFetch('red');
    await render();
    await act(async () => openButton().click());
    await flush();

    // Only green is clicked: red is never re-selected, so it's genuinely
    // being replaced, not kept alongside green.
    await act(async () => emojiOption('green').click());

    expect(gradeHistoryArrows()).toBe(1);
    const text = gradeHistory()!.textContent!;
    // The removed grade (red) leads, the arrow, then what's left (green).
    expect(text.indexOf(':red:')).toBeLessThan(text.indexOf(':green:'));
  });

  it('two original graders, before anything is staged, combine into one "before" step named for whoever touched it last', async () => {
    // Nothing clicked yet: both rows predate the regrade (Other TA's
    // explicitly, by an earlier created_at; the viewer's own defaults to the
    // regrade's own moment), and the regrade's own previous_grade snapshot
    // names exactly this set, so nothing differs yet — the state the drawer
    // is actually in the instant it opens on an untouched, multi-grader
    // regrade, not only once the viewer has picked something.
    stubFetch(
      'red',
      undefined,
      [
        {
          id: 'g-other-1',
          emoji: 'green',
          grader_id: 'ta-other',
          grader_name: 'Other TA',
          created_at: '2026-11-01T00:00:00.000Z',
        },
      ],
      ['red', 'green']
    );
    await render();
    await act(async () => openButton().click());
    await flush();

    expect(gradeHistoryArrows()).toBe(0);
    const text = gradeHistory()!.textContent!;
    expect(text).toContain(':red:');
    expect(text).toContain(':green:');
    // One combined chip, named for the latest toucher (the viewer's own row,
    // dated after Other TA's) — never a second chip under Other TA's own
    // name, which would wrongly imply two prior graders touched it in
    // sequence rather than both simply predating the regrade.
    expect(text).not.toContain('Other TA');
    expect(text.match(/(?<!Other )\bTA\b/g)).toHaveLength(1);
  });

  it("a different grader's own grade stands beside a staged change, untouched and unarrowed", async () => {
    stubFetch('red', undefined, [
      { id: 'g-other-1', emoji: 'red', grader_id: 'ta-other', grader_name: 'Other TA' },
    ]);
    await render();
    await act(async () => openButton().click());
    await flush();

    // The viewer swaps their own red for green; the other grader's own red
    // is a different group entirely — untouched, so it never joins the
    // viewer's own arrow, and it's never mistaken for the viewer's "before".
    await act(async () => emojiOption('green').click());

    expect(gradeHistoryArrows()).toBe(1);
    const text = gradeHistory()!.textContent!;
    expect(text).toContain('Other TA');
    // One name per group: "TA" (the viewer's own) shows twice — once for
    // their "before", once for their "after" — and "Other TA" once for the
    // untouched grader, never repeated for a second emoji in that group.
    expect(text.match(/(?<!Other )\bTA\b/g)).toHaveLength(2);
    expect(text.match(/Other TA/g)).toHaveLength(1);
  });

  it("replaces a different grader's own prior pick, with full attribution on both sides, when the viewer resolving it never had one of their own", async () => {
    // The viewer has no real grade here at all: the prior grade (what the
    // regrade is actually about) belongs entirely to another grader, given
    // before the regrade was ever filed — every bit as replaceable as if the
    // viewer had given it themselves, since a regrade answers "what should
    // the grade be now" for the whole submission, not just this grader's own
    // slice of it.
    stubFetch(null, undefined, [
      {
        id: 'g-other-1',
        emoji: 'red',
        grader_id: 'ta-other',
        grader_name: 'Other TA',
        created_at: '2026-11-01T00:00:00.000Z',
      },
    ]);
    await render();
    await act(async () => openButton().click());
    await flush();

    await act(async () => emojiOption('green').click());

    expect(gradeHistoryArrows()).toBe(1);
    const text = gradeHistory()!.textContent!;
    // The other grader's prior pick leads, full attribution and all, then
    // the viewer's own new one — not a bare, unattributed step: the row is
    // still real, not yet actually gone.
    expect(text).toContain('Other TA');
    const beforeIndex = text.indexOf('Other TA');
    const afterIndex = text.indexOf('TA', beforeIndex + 'Other TA'.length);
    expect(afterIndex).toBeGreaterThan(-1);
    expect(text.indexOf(':red:')).toBeLessThan(text.indexOf(':green:'));
    // "now" shows only the new pick — not stacked with the grade it replaces.
    const now = nowFooter()!.slice(nowFooter()!.indexOf('now'));
    expect(now).toContain(':green:');
    expect(now).not.toContain(':red:');
  });

  it("re-picking a different grader's own prior emoji alongside a new one merges both under the viewer's own name — a separate grader's own stacked grade", async () => {
    // Re-selecting red (the other grader's own prior pick) is not "leaving
    // their row untouched": it's the viewer's own deliberate choice to keep
    // it as part of their resolution, the same as stacking an emoji onto
    // one's own earlier grade — so it joins green under the viewer's own
    // name, not Other TA's.
    stubFetch(null, undefined, [
      {
        id: 'g-other-1',
        emoji: 'red',
        grader_id: 'ta-other',
        grader_name: 'Other TA',
        created_at: '2026-11-01T00:00:00.000Z',
      },
    ]);
    await render();
    await act(async () => openButton().click());
    await flush();

    await act(async () => emojiOption('green').click());
    await act(async () => emojiOption('red').click());

    expect(gradeHistoryArrows()).toBe(1);
    const text = gradeHistory()!.textContent!;
    // Other TA's prior pick leads, full attribution, then one merged "after"
    // set carrying both emoji under the viewer's own name — never split
    // across Other TA's name and the viewer's just because an emoji repeats.
    expect(text).toContain('Other TA');
    const beforeRedIndex = text.indexOf(':red:');
    expect(beforeRedIndex).toBeGreaterThan(-1);
    const greenIndex = text.indexOf(':green:');
    expect(greenIndex).toBeGreaterThan(beforeRedIndex);
    const afterRedIndex = text.indexOf(':red:', greenIndex);
    expect(afterRedIndex).toBeGreaterThan(greenIndex);
    // "Other TA" names only the before step; "TA" (the viewer's own) names
    // only the one merged after step, never split or repeated.
    expect(text.match(/Other TA/g)).toHaveLength(1);
    expect(text.match(/(?<!Other )\bTA\b/g)).toHaveLength(1);
    // "now" shows both, stacked — a genuinely different grade than before.
    const now = nowFooter()!.slice(nowFooter()!.indexOf('now'));
    expect(now.indexOf(':green:')).toBeGreaterThan(-1);
    expect(now.indexOf(':red:')).toBeGreaterThan(now.indexOf(':green:'));
  });
});

describe('RegradeRequestedButton: committing a staged set', () => {
  it('Approve replays the add/remove calls it takes to reach the staged set, then resolves, then closes', async () => {
    stubFetch('red');
    await render();
    await act(async () => openButton().click());
    await flush();

    // A single click on green, nothing else: approving swaps red for green
    // entirely (one remove, one add), not just an add.
    await act(async () => emojiOption('green').click());
    await act(async () => {
      approveButton()!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(calls).toHaveLength(3);
    expect(calls[0].action).toBe('/api/gitRepoAssignment/cs52?action=removeGrade');
    expect(calls[0].body).toMatchObject({ grade: { id: 'g-ta-9' } });
    expect(calls[1].action).toBe('/api/gitRepoAssignment/cs52?action=addGrade');
    expect(calls[1].body).toMatchObject({ grade: 'green' });
    expect(calls[2].action).toBe('/api/operation/?action=updateRegradeRequest');
    expect(calls[2].body).toMatchObject({ request: { id: 'req-1' }, status: 'APPROVED' });

    // The resolve succeeded (no error queued): the drawer closes.
    expect(
      document.querySelector('[data-testid="regrade-requested-drawer"].ant-drawer-open')
    ).toBeNull();
  });

  it("Approve removes a different grader's own prior pick, not only the viewer's, when that's what the regrade's prior grade was", async () => {
    stubFetch(null, undefined, [
      {
        id: 'g-other-1',
        emoji: 'red',
        grader_id: 'ta-other',
        grader_name: 'Other TA',
        created_at: '2026-11-01T00:00:00.000Z',
      },
    ]);
    await render();
    await act(async () => openButton().click());
    await flush();

    await act(async () => emojiOption('green').click());
    await act(async () => {
      approveButton()!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(calls).toHaveLength(3);
    expect(calls[0].action).toBe('/api/gitRepoAssignment/cs52?action=removeGrade');
    expect(calls[0].body).toMatchObject({ grade: { id: 'g-other-1' } });
    expect(calls[1].action).toBe('/api/gitRepoAssignment/cs52?action=addGrade');
    expect(calls[1].body).toMatchObject({ grade: 'green', graderId: 'ta-9' });
    expect(calls[2].action).toBe('/api/operation/?action=updateRegradeRequest');
  });

  it('stacking the real grade back in alongside a new one needs only one add — no remove for the kept grade', async () => {
    stubFetch('red');
    await render();
    await act(async () => openButton().click());
    await flush();

    await act(async () => emojiOption('green').click());
    await act(async () => emojiOption('red').click()); // keep red too: stack it back in

    await act(async () => {
      approveButton()!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(calls).toHaveLength(2);
    expect(calls[0].action).toBe('/api/gitRepoAssignment/cs52?action=addGrade');
    expect(calls[0].body).toMatchObject({ grade: 'green' });
    expect(calls[1].body).toMatchObject({ status: 'APPROVED' });
  });

  it("a failed staged save doesn't resolve the request or close the drawer", async () => {
    stubFetch('red');
    responses = [{ error: 'boom' }];
    await render();
    await act(async () => openButton().click());
    await flush();

    await act(async () => emojiOption('green').click());
    await act(async () => {
      approveButton()!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // The remove (red -> nothing yet) is attempted first and fails: the
    // queued add for green never fires, nothing resolves.
    expect(calls).toHaveLength(1);
    expect(calls[0].action).toBe('/api/gitRepoAssignment/cs52?action=removeGrade');
    // Still open, resolve controls still there: nothing was resolved.
    expect(approveButton()).not.toBeNull();
  });

  it('picking exactly the real grade is "unchanged", not an approvable no-op', async () => {
    stubFetch('red');
    await render();
    await act(async () => openButton().click());
    await flush();

    // Explicitly re-selecting the only grade that was already there lands
    // right back on the real set — treated the same as never touching it.
    await act(async () => emojiOption('red').click());
    expect(isSelected('red')).toBe(true);

    await act(async () => {
      approveButton()!.click();
    });
    expect(calls).toHaveLength(0);
    expect(validationMessage()).toBe('To Approve this regrade request, please select a new grade.');

    await act(async () => {
      denyButton()!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].action).toBe('/api/operation/?action=updateRegradeRequest');
    expect(calls[0].body).toMatchObject({ status: 'DENIED' });
  });

  it('touching green and then undoing it lands on an empty set, which counts as unchanged — never a staged removal', async () => {
    stubFetch('red');
    await render();
    await act(async () => openButton().click());
    await flush();

    // Red is never touched here — only green, picked then un-picked — but
    // an empty staged set is never "changed", whatever path led to it:
    // there is no way to stage a removal through a picker that starts
    // blank, only a new, distinct pick.
    await act(async () => emojiOption('green').click());
    await act(async () => emojiOption('green').click());
    expect(isSelected('green')).toBe(false);
    expect(isSelected('red')).toBe(false);
    // "now" falls back to the real, unchanged grade rather than showing blank.
    expect(nowFooter()).toMatch(/now:?red/);

    await act(async () => {
      approveButton()!.click();
    });
    expect(calls).toHaveLength(0);
    expect(validationMessage()).toBe('To Approve this regrade request, please select a new grade.');

    await act(async () => {
      denyButton()!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({ status: 'DENIED' });
  });
});

describe('RegradeRequestedButton: Approve/Deny must agree with the staged set', () => {
  it('refuses Deny when a new grade is staged, without sending or closing', async () => {
    stubFetch('red');
    await render();
    await act(async () => openButton().click());
    await flush();

    await act(async () => emojiOption('green').click());
    await act(async () => denyButton()!.click());

    expect(calls).toHaveLength(0);
    expect(validationMessage()).toBe(
      'To Deny this regrade request, please deselect the grade you chose above. The final grade will be unchanged.'
    );
    expect(approveButton()).not.toBeNull();
  });

  it('refuses Approve when nothing is staged at all, without sending or closing', async () => {
    stubFetch('red');
    await render();
    await act(async () => openButton().click());
    await flush();

    await act(async () => approveButton()!.click());

    expect(calls).toHaveLength(0);
    expect(validationMessage()).toBe('To Approve this regrade request, please select a new grade.');
    expect(denyButton()).not.toBeNull();
  });

  it('clears the validation message once the grader touches the picker again', async () => {
    stubFetch('red');
    await render();
    await act(async () => openButton().click());
    await flush();

    await act(async () => approveButton()!.click());
    expect(validationMessage()).toBeTruthy();

    await act(async () => emojiOption('green').click());
    expect(validationMessage()).toBeUndefined();
  });
});

describe('RegradeRequestedButton: once a regrade is resolved', () => {
  it('shows no grade picker at all — grading only happens through the normal picker elsewhere', async () => {
    stubFetch('red', 'APPROVED');
    await render();
    await act(async () => openButton().click());
    await flush();

    // The history still shows what the decision left...
    expect(gradeHistory()?.textContent).toContain(':red:');
    // ...but there is nothing to click: no live picker, whatever `canMutate`
    // says, and no Approve/Deny (this decision is already made).
    expect(document.querySelector('[data-testid="submission-detail-grade-options"]')).toBeNull();
    expect(approveButton()).toBeNull();
    expect(denyButton()).toBeNull();
  });

  it('shows no picker for a denied request either', async () => {
    stubFetch('red', 'DENIED');
    await render();
    await act(async () => openButton().click());
    await flush();

    expect(document.querySelector('[data-testid="submission-detail-grade-options"]')).toBeNull();
    expect(approveButton()).toBeNull();
    expect(denyButton()).toBeNull();
  });

  it('a stack the resolution kept alongside a new pick still shows the original and an arrow, not just the merged group', async () => {
    // The snapshot only ever named red (what the grade was at request time);
    // the resolution stacked green onto it rather than replacing it, so both
    // are now real rows for the same grader — the snapshot no longer matches
    // the grade as a whole, even though red itself never actually left.
    stubFetch(['red', 'green'], 'APPROVED');
    await render();
    await act(async () => openButton().click());
    await flush();

    expect(gradeHistoryArrows()).toBe(1);
    const text = gradeHistory()!.textContent!;
    const beforeRedIndex = text.indexOf(':red:');
    expect(beforeRedIndex).toBeGreaterThan(-1);
    // The merged current group: highest score first (green: 100, red: 50).
    const greenIndex = text.indexOf(':green:');
    expect(greenIndex).toBeGreaterThan(beforeRedIndex);
    const afterRedIndex = text.indexOf(':red:', greenIndex);
    expect(afterRedIndex).toBeGreaterThan(greenIndex);
    // The bare "was" step carries no grader of its own: "TA" shows once only,
    // for the one merged current group.
    expect(text.match(/TA/g)).toHaveLength(1);
  });

  it("a resolution that kept a different grader's own prior pick alongside its own new one still merges both under the resolver, not the original grader", async () => {
    // The original grade (what the snapshot names) came from Other TA; the
    // resolver (TA, per `resolved_by`) kept it and stacked their own new
    // pick onto it rather than replacing it — the live preview while
    // staging showed this merged under the resolver's own name, and the
    // record left behind must match, not revert to splitting it by whoever
    // each individual row still happens to be attributed to.
    stubFetch('green', 'APPROVED', [
      { id: 'g-other-1', emoji: 'red', grader_id: 'ta-other', grader_name: 'Other TA' },
    ]);
    await render();
    await act(async () => openButton().click());
    await flush();

    expect(gradeHistoryArrows()).toBe(1);
    const text = gradeHistory()!.textContent!;
    const beforeRedIndex = text.indexOf(':red:');
    expect(beforeRedIndex).toBeGreaterThan(-1);
    const greenIndex = text.indexOf(':green:');
    expect(greenIndex).toBeGreaterThan(beforeRedIndex);
    const afterRedIndex = text.indexOf(':red:', greenIndex);
    expect(afterRedIndex).toBeGreaterThan(greenIndex);
    // The merged "after" group names only the resolver ("TA"), never
    // "Other TA" — the bare "was" step carries no grader of its own.
    expect(text).not.toContain('Other TA');
    expect(text.match(/\bTA\b/g)).toHaveLength(1);
  });
});
