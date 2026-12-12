// @vitest-environment jsdom
/**
 * Submission feedback's screens, MOUNTED in jsdom (antd's modals render into
 * document.body, and the picker's moves need clicks):
 *
 *   - the assignment form's "Where feedback goes": the offered cards, Issue
 *     off for a push assignment, a mode change to push moving the selection
 *     off Issue, the place in the payload (REPO only; on edit, a place this
 *     form does not offer is kept by not sending it), and section numbers
 *     that run in order;
 *     The Issue card is aria-disabled (focusable, its reason read out, never
 *     selected); the arrow keys move a roving tab stop across the cards;
 *   - the gradebook panel's editor: the text read-only where the viewer
 *     cannot write; on their own submission no editor, the text once
 *     released; a changed text saved on blur, once (Save after the blur does
 *     not post again); a server error shown beside it;
 *   - the grading page's button: filled when a text exists, "Add feedback"
 *     when none, read-only where the viewer cannot write and on their own
 *     released submission, nothing on their own unreleased one; Save posts
 *     to `saveFeedback` once the text changed; a dirty draft survives the
 *     mask and Esc; a server error shows in the modal;
 *   - the student's reader: plain text with its line breaks, never markup.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchers = vi.hoisted(() => ({
  submit: vi.fn(),
  state: 'idle' as string,
  data: undefined as unknown,
}));

vi.mock('react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useParams: () => ({ class: 'cs52' }),
  useFetcher: () => ({
    submit: fetchers.submit,
    state: fetchers.state,
    data: fetchers.data,
    reset: () => {},
  }),
}));
vi.mock('@classmoji/ui-components', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/ui-components')>()),
  useCallout: () => ({ show: vi.fn(), update: vi.fn(), dismiss: vi.fn() }),
}));

// antd's grid and Drawer read these.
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
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const {
  SubmissionFeedbackButton,
  SubmissionFeedbackEditor,
  StudentFeedbackLine,
  useSaveSubmissionFeedback,
} = await import('../SubmissionFeedback');
type EditorProps = Omit<Parameters<typeof SubmissionFeedbackEditor>[0], 'saver'>;

/** The editor with a saver of its own, as the panel gives it one. */
const PanelEditor = (props: EditorProps) => {
  const saver = useSaveSubmissionFeedback();
  return <SubmissionFeedbackEditor {...props} saver={saver} />;
};
const { default: AssignmentFormModal } = await import('../AssignmentFormModal');
type Row = import('../AssignmentsTable').AssignmentRowData;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  fetchers.submit.mockReset();
  fetchers.state = 'idle';
  fetchers.data = undefined;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

const mount = async (node: React.ReactNode) => {
  await act(async () => {
    root.render(node);
  });
};
const click = async (el: Element | null | undefined) => {
  if (!el) throw new Error('nothing to click');
  await act(async () => {
    (el as HTMLElement).click();
  });
};
/** Type into a React-controlled field (the native setter, then an input event). */
const type = async (el: Element | null, value: string) => {
  if (!el) throw new Error('nothing to type into');
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const settle = () => act(async () => new Promise(resolve => setTimeout(resolve, 0)));
const byText = (text: string, selector = 'button') =>
  [...document.querySelectorAll(selector)].find(el => el.textContent?.trim() === text);

// ---------------------------------------------------------------------------
// The assignment form
// ---------------------------------------------------------------------------

const MODULES = [{ id: 'mod-1', title: 'Week 1' }];
const REPOSITORIES = [
  { id: 'repo-1', title: 'lab-1', slug: 'lab-1', type: 'INDIVIDUAL', is_published: true },
];

const formProps = (assignment: Row | null) => ({
  open: true,
  onClose: () => {},
  classSlug: 'cs52',
  moduleId: 'mod-1',
  modules: MODULES,
  repositories: REPOSITORIES,
  forms: [],
  boundFormIds: new Set<string>(),
  assignment,
});

const editRow = (overrides: Partial<Row> = {}): Row => ({
  id: 'a-1',
  title: 'Lab 1',
  type: 'REPO',
  submission_mode: 'ISSUE',
  feedback_place: 'ISSUE',
  weight: 10,
  is_extra_credit: false,
  is_published: false,
  grades_released: false,
  release_at: null,
  student_deadline: null,
  grader_deadline: null,
  tokens_per_hour: null,
  description: '',
  module: { id: 'mod-1', title: 'Week 1', slug: 'week-1' },
  repository: { id: 'repo-1', title: 'lab-1' },
  _count: { git_repo_assignments: 0 },
  ...overrides,
});

const card = (place: string) =>
  document.querySelector<HTMLButtonElement>(`[role="radio"][data-place="${place}"]`);
const modeRadio = (mode: 'REPO' | 'ISSUE') =>
  document.querySelector<HTMLInputElement>(`input[type="radio"][value="${mode}"]`);
const submitted = () => JSON.parse(fetchers.submit.mock.calls.at(-1)![0] as string);
const sections = () =>
  [...document.querySelectorAll('span.tracking-widest')].map(el => Number(el.textContent));

describe('assignment form: where feedback goes', () => {
  it('offers In Classmoji and Issue; Issue is off for a push assignment', async () => {
    await mount(<AssignmentFormModal {...formProps(null)} />);

    const cards = [...document.querySelectorAll('[role="radio"][data-place]')].map(el =>
      el.getAttribute('data-place')
    );
    expect(cards).toEqual(['IN_APP', 'ISSUE']);
    expect(card('IN_APP')!.getAttribute('aria-checked')).toBe('true');
    expect(card('ISSUE')!.getAttribute('aria-disabled')).toBe('true');
    expect(card('ISSUE')!.disabled).toBe(false);
    expect(card('ISSUE')!.textContent).toContain('For assignments submitted by closing an issue');
    // Its reason is its description, read out when it is focused.
    const reason = document.getElementById(card('ISSUE')!.getAttribute('aria-describedby')!);
    expect(reason?.textContent).toBe('For assignments submitted by closing an issue');

    // Clicked, it is not selected.
    await click(card('ISSUE'));
    expect(card('ISSUE')!.getAttribute('aria-checked')).toBe('false');
    expect(card('IN_APP')!.getAttribute('aria-checked')).toBe('true');
  });

  it('moves with the arrow keys: one tab stop, the selected card', async () => {
    const key = (el: Element | null, k: string) =>
      act(async () => {
        el!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
      });
    await mount(<AssignmentFormModal {...formProps(null)} />);
    expect(card('IN_APP')!.tabIndex).toBe(0);
    expect(card('ISSUE')!.tabIndex).toBe(-1);

    // Push mode: the arrow reaches the Issue card (for its reason) but selects nothing.
    await key(card('IN_APP'), 'ArrowRight');
    expect(document.activeElement).toBe(card('ISSUE'));
    expect(card('IN_APP')!.getAttribute('aria-checked')).toBe('true');

    // Issue mode: the arrow selects it, and the tab stop follows.
    await click(modeRadio('ISSUE'));
    await key(card('IN_APP'), 'ArrowDown');
    expect(card('ISSUE')!.getAttribute('aria-checked')).toBe('true');
    expect(card('ISSUE')!.tabIndex).toBe(0);
    expect(card('IN_APP')!.tabIndex).toBe(-1);
    // And wraps round.
    await key(card('ISSUE'), 'ArrowRight');
    expect(card('IN_APP')!.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(card('IN_APP'));
  });

  it('moves the selection off Issue when the mode changes to a push', async () => {
    await mount(<AssignmentFormModal {...formProps(null)} />);

    await click(modeRadio('ISSUE'));
    expect(card('ISSUE')!.hasAttribute('aria-disabled')).toBe(false);
    await click(card('ISSUE'));
    expect(card('ISSUE')!.getAttribute('aria-checked')).toBe('true');

    await click(modeRadio('REPO'));
    expect(card('ISSUE')!.getAttribute('aria-disabled')).toBe('true');
    expect(card('ISSUE')!.getAttribute('aria-checked')).toBe('false');
    expect(card('IN_APP')!.getAttribute('aria-checked')).toBe('true');
  });

  it('sends the place on create', async () => {
    await mount(<AssignmentFormModal {...formProps(null)} />);
    await type(document.querySelector('input#title'), 'Lab 2');
    await click(modeRadio('ISSUE'));
    await click(card('ISSUE'));
    // An issue-mode repository is named on its own.
    await type(document.querySelector('input#repo_name'), 'labs');

    await click(byText('Create'));
    await settle();

    expect(fetchers.submit).toHaveBeenCalledTimes(1);
    expect(submitted()).toMatchObject({
      type: 'REPO',
      submission_mode: 'ISSUE',
      feedback_place: 'ISSUE',
    });
  });

  it('starts an edit from the stored place and sends the one picked', async () => {
    await mount(<AssignmentFormModal {...formProps(editRow())} />);
    expect(card('ISSUE')!.getAttribute('aria-checked')).toBe('true');

    await click(modeRadio('REPO'));
    await click(byText('Save'));
    await settle();

    expect(submitted()).toMatchObject({
      id: 'a-1',
      submission_mode: 'REPO',
      feedback_place: 'IN_APP',
    });
  });

  it('keeps a place the form does not offer by not sending it', async () => {
    await mount(
      <AssignmentFormModal
        {...formProps(editRow({ submission_mode: 'REPO', feedback_place: 'PULL_REQUEST' }))}
      />
    );
    expect(document.querySelectorAll('[role="radio"][aria-checked="true"]')).toHaveLength(0);

    await click(byText('Save'));
    await settle();

    expect('feedback_place' in submitted()).toBe(false);
  });

  it('numbers the sections in order when creating and when editing', async () => {
    await mount(<AssignmentFormModal {...formProps(null)} />);
    expect(sections()).toEqual([1, 2, 3, 4, 5, 6]);
    await act(async () => root.unmount());
    document.body.innerHTML = '';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await mount(<AssignmentFormModal {...formProps(editRow())} />);
    expect(sections()).toEqual([1, 2, 3, 4, 5]);
  });

  it('has no picker and sends no place for a form assignment', async () => {
    await mount(
      <AssignmentFormModal
        {...formProps(
          editRow({
            type: 'FORM',
            submission_mode: 'ISSUE',
            feedback_place: 'IN_APP',
            repository: null,
            form: { id: 'form-1', title: 'Sign-up' },
          })
        )}
        forms={[{ id: 'form-1', title: 'Sign-up', status: 'PUBLISHED' }]}
      />
    );
    expect(card('IN_APP')).toBeNull();
    expect(sections()).toEqual([1, 2, 3]);

    await click(byText('Save'));
    await settle();
    expect('feedback_place' in submitted()).toBe(false);
  });

  it('has no picker for a quiz row (quizzes are edited in the quiz form)', async () => {
    await mount(
      <AssignmentFormModal
        {...formProps(
          editRow({
            type: 'QUIZ',
            submission_mode: 'ISSUE',
            feedback_place: 'IN_APP',
            repository: null,
            quiz: { id: 'quiz-1', name: 'Quiz 1' },
          })
        )}
      />
    );
    expect(card('IN_APP')).toBeNull();
    expect(document.body.textContent).not.toContain('Where feedback goes');
  });
});

// ---------------------------------------------------------------------------
// The grading page's button
// ---------------------------------------------------------------------------

const view = (overrides: Record<string, unknown> = {}) => ({
  text: 'Tests pass. Name the helpers.',
  authorName: 'TA Nine',
  updatedAt: '2026-12-02T15:30:00.000Z',
  isOwnSubmission: false,
  withheld: false,
  ...overrides,
});
const feedbackButton = () =>
  document.querySelector<HTMLButtonElement>('[data-testid="submission-feedback-button"]');

describe('grading page: the feedback button', () => {
  it('is filled and labelled for the student when a text exists', async () => {
    await mount(
      <SubmissionFeedbackButton submissionId="gra-1" name="Ada" feedback={view()} editable />
    );
    expect(feedbackButton()!.getAttribute('data-has-feedback')).toBe('true');
    expect(feedbackButton()!.getAttribute('aria-label')).toBe('Feedback for Ada');
  });

  it('reads "Add feedback" when there is none', async () => {
    await mount(
      <SubmissionFeedbackButton
        submissionId="gra-1"
        name="Ada"
        feedback={view({ text: null, authorName: null, updatedAt: null })}
        editable
      />
    );
    expect(feedbackButton()!.getAttribute('data-has-feedback')).toBe('false');
    expect(feedbackButton()!.getAttribute('aria-label')).toBe('Add feedback for Ada');
  });

  it("shows nothing on the viewer's own unreleased submission", async () => {
    await mount(
      <SubmissionFeedbackButton
        submissionId="gra-1"
        name="Ada"
        feedback={view({
          text: null,
          authorName: null,
          updatedAt: null,
          isOwnSubmission: true,
          withheld: true,
        })}
        editable
      />
    );
    expect(feedbackButton()).toBeNull();
  });

  it("shows the viewer's own released text read-only, with no editor", async () => {
    await mount(
      <SubmissionFeedbackButton
        submissionId="gra-1"
        name="Ada"
        feedback={view({ isOwnSubmission: true })}
        editable
      />
    );
    await click(feedbackButton());
    expect(document.body.textContent).toContain('Tests pass. Name the helpers.');
    expect(document.body.textContent).toContain('You can’t write feedback on your own submission.');
    expect(document.querySelector('textarea')).toBeNull();
    expect(byText('Save')).toBeUndefined();
  });

  it('read-only: nothing without a text, the text with Close and no Save with one', async () => {
    await mount(
      <SubmissionFeedbackButton
        submissionId="gra-1"
        name="Ada"
        feedback={view({ text: null })}
        editable={false}
      />
    );
    expect(feedbackButton()).toBeNull();

    await mount(
      <SubmissionFeedbackButton
        submissionId="gra-1"
        name="Ada"
        feedback={view()}
        editable={false}
      />
    );
    await click(feedbackButton());
    expect(document.body.textContent).toContain('Tests pass. Name the helpers.');
    expect(byText('Close')).toBeTruthy();
    expect(byText('Save')).toBeUndefined();
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('opens the editor; Save waits for a change, then posts saveFeedback', async () => {
    await mount(
      <SubmissionFeedbackButton submissionId="gra-1" name="Ada" feedback={view()} editable />
    );
    await click(feedbackButton());

    expect(document.body.textContent).toContain('Feedback for Ada');
    expect(document.body.textContent).toContain('Students see this once grades are released.');
    const save = byText('Save') as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    await type(document.querySelector('textarea'), 'Tests pass. Name the helpers well.');
    expect((byText('Save') as HTMLButtonElement).disabled).toBe(false);
    await click(byText('Save'));

    expect(fetchers.submit).toHaveBeenCalledExactlyOnceWith(
      { gitRepoAssignmentId: 'gra-1', feedback: 'Tests pass. Name the helpers well.' },
      {
        method: 'post',
        action: '/api/gitRepoAssignment/cs52?action=saveFeedback',
        encType: 'application/json',
      }
    );
  });

  it('keeps a dirty draft open on the mask and Esc; Cancel discards it', async () => {
    await mount(
      <SubmissionFeedbackButton submissionId="gra-1" name="Ada" feedback={view()} editable />
    );
    await click(feedbackButton());
    await type(document.querySelector('textarea'), 'A draft not saved yet.');

    // Esc (antd listens on window), then a click on the mask's wrapper.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    const wrap = document.querySelector('.ant-modal-wrap')!;
    await act(async () => {
      wrap.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      wrap.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    // Still open: nothing is leaving, the draft is there.
    expect(document.querySelector('[class*="-leave"]')).toBeNull();
    expect(document.querySelector('textarea')?.value).toBe('A draft not saved yet.');

    await click(byText('Cancel'));
    await click(feedbackButton());
    // Opened again: the stored text, the draft gone.
    expect(document.querySelector('textarea')?.value).toBe('Tests pass. Name the helpers.');
  });

  it("shows the server's refusal inside the modal, and stays open", async () => {
    await mount(
      <SubmissionFeedbackButton submissionId="gra-1" name="Ada" feedback={view()} editable />
    );
    await click(feedbackButton());
    await type(document.querySelector('textarea'), 'Longer text.');
    await click(byText('Save'));
    fetchers.state = 'submitting';
    await mount(
      <SubmissionFeedbackButton submissionId="gra-1" name="Ada" feedback={view()} editable />
    );
    fetchers.state = 'idle';
    fetchers.data = {
      action: 'save-submission-feedback',
      error: 'Feedback can be at most 10,000 characters.',
    };
    await mount(
      <SubmissionFeedbackButton submissionId="gra-1" name="Ada" feedback={view()} editable />
    );

    expect(document.querySelector('[data-testid="submission-feedback-error"]')?.textContent).toBe(
      'Feedback can be at most 10,000 characters.'
    );
    expect(document.querySelector('textarea')?.value).toBe('Longer text.');
  });
});

// ---------------------------------------------------------------------------
// The gradebook panel's editor
// ---------------------------------------------------------------------------

describe('gradebook panel: the feedback editor', () => {
  it('edits the stored text; Save waits for a change', async () => {
    await mount(<PanelEditor submissionId="gra-1" feedback={view()} editable />);
    const textarea = container.querySelector('textarea')!;
    expect(textarea.value).toBe('Tests pass. Name the helpers.');
    expect(textarea.maxLength).toBe(10_000);
    expect(container.textContent).toContain('Students see this once grades are released.');
    expect((byText('Save') as HTMLButtonElement).disabled).toBe(true);

    await type(textarea, '');
    await click(byText('Save'));
    expect(fetchers.submit.mock.calls[0][0]).toEqual({
      gitRepoAssignmentId: 'gra-1',
      feedback: '',
    });
  });

  it('read-only where the viewer cannot write: the text, no editor', async () => {
    await mount(<PanelEditor submissionId="gra-1" feedback={view()} editable={false} />);
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.textContent).toContain('Tests pass. Name the helpers.');
    expect(byText('Save')).toBeUndefined();
  });

  it("nothing of the text, and no editor, on the viewer's own unreleased submission", async () => {
    await mount(
      <PanelEditor
        submissionId="gra-1"
        feedback={view({
          text: null,
          authorName: null,
          updatedAt: null,
          isOwnSubmission: true,
          withheld: true,
        })}
        editable
      />
    );
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.textContent).toBe('You can’t write feedback on your own submission.');
  });

  it("the viewer's own released text, read-only, with the line where the editor was", async () => {
    await mount(
      <PanelEditor submissionId="gra-1" feedback={view({ isOwnSubmission: true })} editable />
    );
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.textContent).toContain('Tests pass. Name the helpers.');
    expect(container.textContent).toContain('You can’t write feedback on your own submission.');
  });

  const blur = (el: Element | null) =>
    act(async () => {
      el!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });

  it('saves a changed text when the field loses focus, once', async () => {
    await mount(<PanelEditor submissionId="gra-1" feedback={view()} editable />);
    const textarea = container.querySelector('textarea')!;
    await type(textarea, 'Tests pass. Rename the helpers.');

    // A click on Save blurs the field first: one request, not two.
    await blur(textarea);
    await click(byText('Save'));

    expect(fetchers.submit).toHaveBeenCalledExactlyOnceWith(
      { gitRepoAssignmentId: 'gra-1', feedback: 'Tests pass. Rename the helpers.' },
      expect.objectContaining({ action: '/api/gitRepoAssignment/cs52?action=saveFeedback' })
    );
  });

  it('saves nothing on blur when unchanged, when cleared, or while a save is in flight', async () => {
    await mount(<PanelEditor submissionId="gra-1" feedback={view()} editable />);
    const textarea = container.querySelector('textarea')!;
    await blur(textarea);
    // Clearing the text is a choice made with Save, never by moving on.
    await type(textarea, '   ');
    await blur(textarea);
    expect(fetchers.submit).not.toHaveBeenCalled();

    fetchers.state = 'submitting';
    await mount(<PanelEditor submissionId="gra-1" feedback={view()} editable />);
    await type(container.querySelector('textarea'), 'Another change.');
    await blur(container.querySelector('textarea'));
    expect(fetchers.submit).not.toHaveBeenCalled();
  });

  // A field removed while focused gets no blur (browser Back, a keyboard
  // move to another page): the editor going away saves the draft instead.
  it('saves a changed text when the editor goes away without a blur', async () => {
    await mount(<PanelEditor submissionId="gra-1" feedback={view()} editable />);
    await type(container.querySelector('textarea'), 'Tests pass. Rename the helpers.');
    expect(fetchers.submit).not.toHaveBeenCalled();

    await mount(null);

    expect(fetchers.submit).toHaveBeenCalledExactlyOnceWith(
      { gitRepoAssignmentId: 'gra-1', feedback: 'Tests pass. Rename the helpers.' },
      expect.objectContaining({ action: '/api/gitRepoAssignment/cs52?action=saveFeedback' })
    );
  });

  it('saves once when a blur save is followed by the editor going away', async () => {
    await mount(<PanelEditor submissionId="gra-1" feedback={view()} editable />);
    const textarea = container.querySelector('textarea')!;
    await type(textarea, 'Tests pass. Rename the helpers.');
    await blur(textarea);
    await mount(null);
    expect(fetchers.submit).toHaveBeenCalledTimes(1);
  });

  it('saves nothing when the editor goes away unchanged or cleared', async () => {
    await mount(<PanelEditor submissionId="gra-1" feedback={view()} editable />);
    await mount(null);
    await mount(<PanelEditor submissionId="gra-1" feedback={view()} editable />);
    await type(container.querySelector('textarea'), '  ');
    await mount(null);
    expect(fetchers.submit).not.toHaveBeenCalled();
  });

  it("shows the server's refusal beside the editor", async () => {
    await mount(<PanelEditor submissionId="gra-1" feedback={view()} editable />);
    await type(container.querySelector('textarea'), 'Changed.');
    await click(byText('Save'));
    fetchers.state = 'submitting';
    await mount(<PanelEditor submissionId="gra-1" feedback={view()} editable />);
    fetchers.state = 'idle';
    fetchers.data = {
      action: 'save-submission-feedback',
      error: "This assignment's feedback isn't written in Classmoji.",
    };
    await mount(<PanelEditor submissionId="gra-1" feedback={view()} editable />);

    expect(container.querySelector('[data-testid="submission-feedback-error"]')?.textContent).toBe(
      "This assignment's feedback isn't written in Classmoji."
    );
  });
});

// ---------------------------------------------------------------------------
// The student's reader
// ---------------------------------------------------------------------------

describe('student: the feedback reader', () => {
  it('opens the text, with its line breaks, as plain text', async () => {
    const text = 'First line.\n\nSecond <b>line</b> & **not bold**.';
    await mount(
      <StudentFeedbackLine
        title="Lab 1"
        feedback={{
          place: 'IN_APP',
          text,
          authorName: 'TA Nine',
          updatedAt: '2026-12-02T15:30:00.000Z',
        }}
      />
    );
    expect(container.textContent).toContain('Read feedback');
    expect(container.textContent).toContain('TA Nine · Dec 2');

    await click(document.querySelector('[data-testid="student-feedback-open"]'));

    expect(document.body.textContent).toContain('Feedback on Lab 1');
    const body = document.querySelector('[data-testid="student-feedback-text"] p')!;
    expect(body.className).toContain('whitespace-pre-wrap');
    expect(body.textContent).toBe(text);
    expect(body.querySelector('b')).toBeNull();
    expect(byText('Close')).toBeTruthy();
  });

  it('links to the issue, in a new tab', async () => {
    await mount(
      <StudentFeedbackLine
        title="Lab 1"
        feedback={{ place: 'ISSUE', url: 'https://github.com/org/lab-ada/issues/3' }}
      />
    );
    const link = document.querySelector<HTMLAnchorElement>(
      '[data-testid="student-feedback-issue"]'
    )!;
    expect(link.textContent).toBe('Feedback on the issue');
    expect(link.getAttribute('href')).toBe('https://github.com/org/lab-ada/issues/3');
    expect(link.getAttribute('target')).toBe('_blank');
  });

  it('compact: the issue icon reads "Read feedback on the issue", parallel to the in-app icon', async () => {
    await mount(
      <StudentFeedbackLine
        title="Lab 1"
        feedback={{ place: 'ISSUE', url: 'https://github.com/org/lab-ada/issues/3' }}
        compact
      />
    );
    const icon = document.querySelector('[data-testid="student-feedback-issue-icon"]')!;
    expect(icon.getAttribute('aria-label')).toBe('Read feedback on the issue');
  });
});
