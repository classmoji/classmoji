// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MojishellEdit,
  MojishellExercise,
  MojishellModule,
} from '@classmoji/ui-components/mojishell';
import { CodeExerciseDialog } from '../CodeExerciseDialog.tsx';
import type { SaveCodeExercise } from '../save.ts';

const exercise = (title: string, revision = 2) =>
  JSON.stringify({ id: 'x', revision, title, files: [{ path: 'a.js', content: '1' }] });

const runner = {
  release: 'abc',
  site: 'https://runner.example',
  preview: 'https://preview.example',
  origins: ['https://app.example'],
  tokenUrl: '/token',
  user: null,
};

/** Mojishell with its editor left out: an exercise with files is taken as it is. */
const mojishell = {
  Sandbox: () => <div data-testid="sandbox" />,
  createSandboxRegistry: () => ({ get: () => undefined }),
  loadAuthoring: async () => ({
    normaliseExercise: (input: MojishellExercise) =>
      !input.files
        ? { ok: false, problems: [{ field: 'files', message: 'It has no files.' }] }
        : input.entry && !input.files.some(({ path }) => path === input.entry)
          ? { ok: false, problems: [{ field: 'entry', message: `No file is “${input.entry}”.` }] }
          : { ok: true, exercise: input },
    editExercise: (input: MojishellExercise, { title, entry }: MojishellEdit) => ({
      ok: true,
      exercise: { ...input, title: title ?? input.title, ...(entry && { entry }) },
    }),
  }),
} as unknown as MojishellModule;

let host: HTMLElement;
let root: Root;
const onSave = vi.fn<SaveCodeExercise>();
const onClose = vi.fn();

// jsdom has the element without its methods.
beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  onSave.mockReset().mockReturnValue(null);
  onClose.mockReset();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <CodeExerciseDialog
        exercise={exercise('Opened')}
        runner={runner}
        mojishell={mojishell}
        onSave={onSave}
        onClose={onClose}
      />
    )
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const dialog = () => document.querySelector('dialog') as HTMLDialogElement;
const titleField = () => dialog().querySelector('input') as HTMLInputElement;
const typeTitle = (value: string) =>
  act(async () => {
    const { set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!;
    set!.call(titleField(), value);
    titleField().dispatchEvent(new Event('input', { bubbles: true }));
  });
const press = (name: string) =>
  act(async () => {
    const button = [...dialog().querySelectorAll('button')].find(one => one.textContent === name);
    if (!button) throw new Error(`no ${name} button: ${dialog().textContent}`);
    button.click();
  });

describe('leaving the dialog', () => {
  const escape = () =>
    act(async () => {
      const event = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      titleField().dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    });

  it('starts in the title', () => {
    expect(document.activeElement).toBe(titleField());
  });

  it('closes on Escape when nothing changed', async () => {
    await escape();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('asks on Escape when something did, however often it is pressed', async () => {
    await typeTitle('Mine');
    for (let i = 0; i < 4; i++) await escape();
    expect(dialog().textContent).toContain('Discard your changes?');
    expect(onClose).not.toHaveBeenCalled();
    await press('Keep editing');
    expect(titleField().value).toBe('Mine');
    await escape();
    await press('Discard');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('opens again with the draft when the browser closed it', async () => {
    await typeTitle('Mine');
    await act(async () => {
      dialog().close();
      dialog().dispatchEvent(new Event('close'));
    });
    expect(dialog().open).toBe(true);
    expect(titleField().value).toBe('Mine');
    expect(dialog().textContent).toContain('Discard your changes?');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes before it goes, which is what gives the focus back', async () => {
    const element = dialog();
    const inPage = vi.fn();
    element.close = () => inPage(element.isConnected);
    await act(async () => root.render(null));
    expect(inPage).toHaveBeenCalledWith(true);
  });
});

describe('who sees a file', () => {
  const NOTE = 'Readers can still find a file that is not shown. Keep answers out of it.';
  const open = (role: string) =>
    act(async () =>
      root.render(
        <CodeExerciseDialog
          key={role}
          exercise={JSON.stringify({
            ...JSON.parse(exercise('Opened')),
            files: [{ path: 'a.js', content: '1', role }],
          })}
          runner={runner}
          mojishell={mojishell}
          onSave={onSave}
          onClose={onClose}
        />
      )
    );
  const chosen = () => dialog().querySelector('select')?.selectedOptions[0].textContent;

  it('does not promise that a hidden file is secret, and says so', async () => {
    await open('hidden');
    expect(chosen()).toBe('Not shown in the editor');
    expect(dialog().textContent).toContain(NOTE);
  });

  it('says nothing of it when every file is shown', async () => {
    await open('starter');
    expect(chosen()).toBe('Students edit it');
    expect(dialog().textContent).not.toContain(NOTE);
  });
});

describe('the file that runs', () => {
  const open = (entry?: string) =>
    act(async () =>
      root.render(
        <CodeExerciseDialog
          key={entry ?? 'none'}
          exercise={JSON.stringify({
            ...JSON.parse(exercise('Opened')),
            files: ['data.sql', 'a.sql', 'b.sql'].map(path => ({ path, content: '1' })),
            language: 'sql',
            seed: 'data.sql',
            entry,
          })}
          runner={runner}
          mojishell={mojishell}
          onSave={onSave}
          onClose={onClose}
        />
      )
    );
  const picker = () =>
    [...dialog().querySelectorAll('label')]
      .find(label => label.textContent?.startsWith('File that runs'))
      ?.querySelector('select');
  const saved = () => JSON.parse(onSave.mock.calls[0][0]);

  it('can be changed to another file, but not the tables of a SQL exercise', async () => {
    await open('a.sql');
    expect([...picker()!.options].map(option => option.value)).toEqual(['a.sql', 'b.sql']);
    await act(async () => {
      picker()!.value = 'b.sql';
      picker()!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await press('Save');
    expect(saved()).toMatchObject({ entry: 'b.sql', revision: 3 });
  });

  it('is chosen, and saved, for an exercise whose own is not there', async () => {
    await open('nope.sql');
    expect(dialog().textContent).toContain('No file is “nope.sql”.');
    expect(picker()!.value).toBe('a.sql');
    await press('Save');
    expect(saved()).toMatchObject({ entry: 'a.sql', revision: 3 });
  });

  it('has no field where none is named and one runs anyway', () => {
    expect(picker()).toBeUndefined();
  });

  it('can be chosen where none is named and none would run', async () => {
    await open();
    expect(picker()!.value).toBe('');
    expect([...picker()!.options].map(option => option.value)).toEqual(['', 'a.sql', 'b.sql']);
    await typeTitle('Mine');
    await press('Save');
    expect(dialog().textContent).toContain('as the file that runs');
    expect(onSave).not.toHaveBeenCalled();
    await act(async () => {
      picker()!.value = 'b.sql';
      picker()!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect([...picker()!.options].map(option => option.value)).toEqual(['a.sql', 'b.sql']);
    await press('Save');
    expect(saved()).toMatchObject({ entry: 'b.sql' });
  });
});

describe('saving from the dialog', () => {
  it('stores nothing when nothing changed', async () => {
    await press('Save');
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('hands over the next revision and what it was made from, then closes', async () => {
    await typeTitle('Mine');
    await press('Save');
    const [saved, over] = onSave.mock.calls[0];
    expect(JSON.parse(saved)).toMatchObject({ title: 'Mine', revision: 3 });
    expect(over).toBe(exercise('Opened'));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('stays open and says so when no file can run', async () => {
    const stored = { ...JSON.parse(exercise('Text')), files: [{ path: 'a.txt', content: '' }] };
    await act(async () =>
      root.render(
        <CodeExerciseDialog
          key="text"
          exercise={JSON.stringify(stored)}
          runner={runner}
          mojishell={mojishell}
          onSave={onSave}
          onClose={onClose}
        />
      )
    );
    await typeTitle('Mine');
    await press('Save');
    expect(dialog().textContent).toContain('needs a script, such as index.js');
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('stays open with the draft when the save is refused, or fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await typeTitle('Mine');
    onSave.mockResolvedValueOnce({ problem: 'Grace is editing this slide.' });
    await press('Save');
    expect(dialog().textContent).toContain('Grace is editing this slide.');
    onSave.mockRejectedValueOnce(new Error('offline'));
    await press('Save');
    expect(dialog().textContent).toContain('could not be saved');
    expect(titleField().value).toBe('Mine');
    expect(onClose).not.toHaveBeenCalled();
    await press('Save');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('asks before replacing another author’s version, and numbers past it', async () => {
    const theirs = exercise('Theirs', 7);
    await typeTitle('Mine');
    onSave.mockResolvedValueOnce({ changed: theirs });
    await press('Save');
    expect(dialog().textContent).toContain('was changed after you opened it');
    await press('Keep editing');
    expect(titleField().value).toBe('Mine');

    onSave.mockResolvedValueOnce({ changed: theirs });
    await press('Save');
    await press('Replace with mine');
    const [saved, over] = onSave.mock.calls[2];
    expect(over).toBe(theirs);
    expect(JSON.parse(saved)).toMatchObject({ title: 'Mine', revision: 8 });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('can take the other version instead', async () => {
    const theirs = exercise('Theirs', 7);
    await typeTitle('Mine');
    onSave.mockResolvedValueOnce({ changed: theirs });
    await press('Save');
    await press('Discard mine');
    expect(titleField().value).toBe('Theirs');
    await typeTitle('Both');
    await press('Save');
    expect(onSave.mock.calls[1][1]).toBe(theirs);
    expect(JSON.parse(onSave.mock.calls[1][0])).toMatchObject({ title: 'Both', revision: 8 });
  });

  it('drops the draft for another version that is not valid, and shows why', async () => {
    await typeTitle('Mine');
    onSave.mockResolvedValueOnce({ changed: JSON.stringify({ id: 'x', revision: 7 }) });
    await press('Save');
    await press('Discard mine');
    expect(dialog().textContent).toContain('It has no files.');
    expect(titleField().value).toBe('');
    expect(titleField().disabled).toBe(true);
    expect(dialog().querySelector('[data-testid="sandbox"]')).toBeNull();
    // Nothing is left to store, or to be asked about.
    await press('Save');
    expect(onSave).toHaveBeenCalledOnce();
    await press('Cancel');
    expect(onClose).toHaveBeenCalledOnce();
  });
});
