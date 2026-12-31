import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { codeExerciseStartProblem } from '@classmoji/utils/code-exercise';
import type {
  MojishellAuthoring,
  MojishellEdit,
  MojishellExercise,
  MojishellFileRole,
  MojishellModule,
  MojishellProblem,
} from '@classmoji/ui-components/mojishell';
import { authorCopy, differs, mendEntry, nextRevision, runnable, withFiles } from './draft.ts';
import { keepEvents } from './keepEvents.ts';
import { registryFor, type CodeExerciseRunner } from './runner.ts';
import type { SaveCodeExercise } from './save.ts';

interface CodeExerciseDialogProps {
  /** The stored exercise, as JSON. */
  exercise: string;
  runner: CodeExerciseRunner;
  mojishell: MojishellModule;
  /**
   * Called with the next revision, and only when something changed. Anything
   * but null keeps the dialog open.
   */
  onSave: SaveCodeExercise;
  onClose: () => void;
}

const ROLES: ReadonlyArray<{ role: MojishellFileRole; label: string }> = [
  { role: 'starter', label: 'Students edit it' },
  { role: 'read-only', label: 'Students read it' },
  { role: 'hidden', label: 'Not shown in the editor' },
];

const LAYOUTS = [
  { layout: '', label: 'Automatic' },
  { layout: 'preview-right', label: 'Preview beside the code' },
  { layout: 'preview-bottom', label: 'Preview under the code' },
  { layout: 'preview-only', label: 'Preview only' },
] as const;

const parse = (json: string): unknown => {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
};

let sandboxes = 0;
/** An id no other sandbox of this document has. */
const newSandboxId = () => `edit-${(sandboxes += 1)}`;

/** What is wrong, one line each, named by file rather than by place in the JSON. */
function Problems({ problems }: { problems: MojishellProblem[] }) {
  if (problems.length === 0) return null;
  return (
    <ul role="alert" className="code-exercise-problem">
      {problems.map((problem, index) => (
        <li key={index}>
          {problem.file && !problem.message.includes(problem.file) && (
            <>
              <code>{problem.file}</code>{' '}
            </>
          )}
          {problem.message}
        </li>
      ))}
    </ul>
  );
}

interface FileRowProps {
  file: MojishellExercise['files'][number];
  /** The exercise needs it: it cannot be removed. */
  fixed: boolean;
  onEdit: (edit: MojishellEdit) => boolean;
}

function FileRow({ file, fixed, onEdit }: FileRowProps) {
  const [name, setName] = useState(file.path);
  const rename = () => {
    const to = name.trim();
    if (to === file.path) return setName(file.path);
    if (!to || !onEdit({ files: [{ type: 'rename', path: file.path, to }] })) setName(file.path);
  };
  // A role this menu does not offer (another tool set it) is kept and shown.
  const roles = ROLES.some(({ role }) => role === file.role)
    ? ROLES
    : [...ROLES, { role: file.role, label: file.role }];
  return (
    <li className="code-exercise-file-row">
      <input
        aria-label={`Name of ${file.path}`}
        value={name}
        onChange={event => setName(event.target.value)}
        onBlur={rename}
        onKeyDown={event => {
          if (event.key === 'Enter') event.currentTarget.blur();
        }}
      />
      <select
        aria-label={`Who sees ${file.path}`}
        value={file.role}
        onChange={event =>
          onEdit({
            files: [
              { type: 'change', path: file.path, role: event.target.value as MojishellFileRole },
            ],
          })
        }
      >
        {roles.map(({ role, label }) => (
          <option key={role} value={role}>
            {label}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="code-exercise-button"
        aria-label={`Remove ${file.path}`}
        disabled={fixed}
        onClick={() => onEdit({ files: [{ type: 'remove', path: file.path }] })}
      >
        Remove
      </button>
    </li>
  );
}

/**
 * The author's dialog: title, instructions and files beside a sandbox that
 * holds the code being written and runs it. Nothing is stored until Save.
 */
export function CodeExerciseDialog({
  exercise,
  runner,
  mojishell,
  onSave,
  onClose,
}: CodeExerciseDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleField = useRef<HTMLInputElement>(null);
  const ids = useId();
  const [authoring, setAuthoring] = useState<MojishellAuthoring | null>(null);
  const [stored, setStored] = useState<MojishellExercise | null>(null);
  /** The exercise as of the last change to its files; typed code is in the sandbox. */
  const [draft, setDraft] = useState<MojishellExercise | null>(null);
  const [sandboxId, setSandboxId] = useState(newSandboxId);
  const [title, setTitle] = useState('');
  const [instructions, setInstructions] = useState('');
  /** A SQL exercise's tables as being typed; null = as in the draft. */
  const [seed, setSeed] = useState<string | null>(null);
  const [newFile, setNewFile] = useState('');
  const [problems, setProblems] = useState<MojishellProblem[]>([]);
  const [leaving, setLeaving] = useState(false);
  const [saving, setSaving] = useState(false);
  /** Another author's version, found when saving, until this one decides. */
  const [theirs, setTheirs] = useState<string | null>(null);

  // The dialog edits the exercise it was opened with, whatever is saved to the
  // block meanwhile; the save finds out.
  const [opened, setOpened] = useState(exercise);
  useEffect(() => {
    let current = true;
    mojishell.loadAuthoring().then(
      loaded => {
        if (!current) return;
        const input = parse(opened);
        const result = loaded.normaliseExercise(input);
        setAuthoring(loaded);
        // One that is not valid leaves nothing to edit, and no earlier draft,
        // unless only the file it runs is wrong: another is chosen, to save.
        const found = result.ok ? result.exercise : mendEntry(loaded, input);
        if (!result.ok) setProblems(result.problems);
        const { entry } = (input ?? {}) as MojishellExercise;
        setStored(found && !result.ok ? { ...found, entry } : found);
        setDraft(found);
        setTitle(found?.title ?? '');
        setInstructions(found?.instructions ?? '');
        setSeed(null);
        setSandboxId(newSandboxId());
      },
      error => {
        console.error('Could not load the exercise editor:', error);
        if (!current) return;
        setProblems([{ field: 'exercise', message: 'The exercise editor could not be loaded.' }]);
      }
    );
    return () => {
      current = false;
    };
  }, [mojishell, opened]);

  // The browser's own modal: focus stays in it and the page behind is inert.
  // Closing it while it is still in the document gives the focus back to what
  // opened it.
  useLayoutEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => element?.close();
  }, []);

  // The title cannot take the focus until there is one.
  const loaded = draft !== null;
  useEffect(() => {
    if (loaded) titleField.current?.focus();
  }, [loaded]);

  const registry = registryFor(mojishell, runner);
  const copy = useMemo(() => draft && authorCopy(draft, sandboxId), [draft, sandboxId]);

  const seedStored = draft?.files.find(file => file.path === draft.seed)?.content;

  /** The draft with the code typed since. */
  const typed = () => {
    if (!authoring || !draft) return null;
    const files = { ...registry.get(sandboxId)?.getFiles() };
    if (draft.seed && seed !== null) files[draft.seed] = seed;
    return withFiles(authoring, draft, files);
  };

  /** Applies a change to the files or layout; false when it is refused. */
  const edit = (change: MojishellEdit): boolean => {
    const before = typed();
    const result =
      before?.ok && authoring ? authoring.editExercise(before.exercise, change) : before;
    if (!result) return false;
    if (!result.ok) {
      setProblems(result.problems);
      return false;
    }
    setProblems([]);
    setDraft(result.exercise);
    setSeed(null);
    setSandboxId(newSandboxId());
    return true;
  };

  /** The exercise as Save would store it. */
  const finished = () => {
    const code = typed();
    if (!code?.ok || !authoring || !stored) return code;
    const said = instructions.trim();
    const fields: MojishellEdit = {};
    if (title.trim() !== stored.title) fields.title = title.trim();
    if (said !== (stored.instructions ?? '')) fields.instructions = said || null;
    return Object.keys(fields).length > 0 ? authoring.editExercise(code.exercise, fields) : code;
  };

  /** Saves over `over`: what the dialog opened, or another version the author chose to replace. */
  const save = async (over = opened) => {
    const result = finished();
    if (!result || !stored || saving) return;
    setTheirs(null);
    if (!result.ok) return setProblems(result.problems);
    if (over === opened && !differs(stored, result.exercise)) return onClose();
    const cannotStart = codeExerciseStartProblem(result.exercise);
    if (cannotStart) return setProblems([{ field: 'entry', message: cannotStart }]);
    setProblems([]);
    setSaving(true);
    try {
      const saved = await onSave(JSON.stringify(nextRevision(stored, result.exercise, over)), over);
      if (saved === null) return onClose();
      if ('changed' in saved) setTheirs(saved.changed);
      else setProblems([{ field: 'exercise', message: saved.problem }]);
    } catch (error) {
      console.error('Could not save the exercise:', error);
      setProblems([{ field: 'exercise', message: 'The exercise could not be saved.' }]);
    } finally {
      setSaving(false);
    }
  };

  /** Takes the other author's version, and with it drops what was typed here. */
  const takeTheirs = () => {
    if (theirs === null) return;
    setOpened(theirs);
    setTheirs(null);
  };

  const leave = () => {
    if (saving) return;
    setTheirs(null);
    const result = finished();
    if (result && stored && (!result.ok || differs(stored, result.exercise))) setLeaving(true);
    else onClose();
  };

  const add = () => {
    const path = newFile.trim();
    if (path && edit({ files: [{ type: 'add', path }] })) setNewFile('');
  };

  const { Sandbox } = mojishell;
  return createPortal(
    <dialog
      ref={dialog}
      className="code-exercise-dialog"
      aria-labelledby={`${ids}-heading`}
      {...keepEvents}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        leave();
      }}
      // Escape that the code editor kept to itself, or a phone's back gesture.
      onCancel={event => {
        event.preventDefault();
        leave();
      }}
      // A browser lets `cancel` be prevented only so often, then closes.
      onClose={event => {
        const element = event.currentTarget;
        if (element.open || !element.isConnected) return;
        element.showModal();
        leave();
      }}
    >
      <div className="code-exercise-dialog-head">
        <h2 id={`${ids}-heading`}>Edit code exercise</h2>
      </div>

      {/* What is typed while a save is on its way would not be in it. */}
      <div className="code-exercise-dialog-body" inert={saving}>
        <div className="code-exercise-fields">
          <label>
            Title
            <input
              ref={titleField}
              value={title}
              disabled={!draft}
              onChange={event => setTitle(event.target.value)}
            />
          </label>
          <label>
            Instructions
            <textarea
              rows={4}
              value={instructions}
              disabled={!draft}
              onChange={event => setInstructions(event.target.value)}
            />
          </label>
          {draft?.template && (
            <label>
              Layout
              <select
                value={draft.display?.layout ?? ''}
                onChange={event => edit({ display: { layout: event.target.value || null } })}
              >
                {LAYOUTS.map(({ layout, label }) => (
                  <option key={layout} value={layout}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          )}
          {draft && (draft.entry !== undefined || codeExerciseStartProblem(draft)) && (
            <label>
              File that runs
              <select
                value={draft.entry ?? ''}
                onChange={event => edit({ entry: event.target.value })}
              >
                {draft.entry === undefined && (
                  <option value="" disabled>
                    Choose a file
                  </option>
                )}
                {runnable(draft).map(path => (
                  <option key={path} value={path}>
                    {path}
                  </option>
                ))}
              </select>
            </label>
          )}
          {draft && seedStored !== undefined && (
            <label>
              Tables
              <textarea
                className="code-exercise-seed"
                rows={10}
                spellCheck={false}
                value={seed ?? seedStored}
                onChange={event => setSeed(event.target.value)}
                // The sandbox makes its tables when it starts, so it starts again.
                onBlur={() => {
                  if (seed !== null && seed !== seedStored) edit({});
                }}
              />
            </label>
          )}
          {draft && (
            <fieldset>
              <legend>Files</legend>
              <ul>
                {draft.files.map(file => (
                  <FileRow
                    key={file.path}
                    file={file}
                    fixed={draft.files.length === 1 || file.path === draft.seed}
                    onEdit={edit}
                  />
                ))}
              </ul>
              {/* The whole exercise is in the page or deck each reader gets. */}
              {draft.files.some(file => file.role === 'hidden') && (
                <p className="code-exercise-note">
                  Readers can still find a file that is not shown. Keep answers out of it.
                </p>
              )}
              <div className="code-exercise-add">
                <input
                  aria-label="Name of a new file"
                  placeholder="File name"
                  value={newFile}
                  onChange={event => setNewFile(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter') add();
                  }}
                />
                <button
                  type="button"
                  className="code-exercise-button"
                  disabled={!newFile.trim()}
                  onClick={add}
                >
                  Add file
                </button>
              </div>
            </fieldset>
          )}
        </div>

        <div className="code-exercise-preview">
          {copy && (
            <Sandbox
              className="code-exercise-sandbox"
              registry={registry}
              exercise={copy}
              options={{ id: sandboxId, user: null }}
              theme="classmoji"
              live="current"
            />
          )}
        </div>
      </div>

      <div className="code-exercise-dialog-foot">
        <Problems problems={problems} />
        {leaving ? (
          <>
            <span>Discard your changes?</span>
            <button type="button" className="code-exercise-button" onClick={onClose}>
              Discard
            </button>
            <button
              type="button"
              className="code-exercise-button"
              autoFocus
              onClick={() => setLeaving(false)}
            >
              Keep editing
            </button>
          </>
        ) : theirs !== null ? (
          <>
            <span role="alert">This exercise was changed after you opened it.</span>
            <button type="button" className="code-exercise-button" onClick={takeTheirs}>
              Discard mine
            </button>
            <button
              type="button"
              className="code-exercise-button"
              onClick={() => void save(theirs)}
            >
              Replace with mine
            </button>
            <button
              type="button"
              className="code-exercise-button"
              autoFocus
              onClick={() => setTheirs(null)}
            >
              Keep editing
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="code-exercise-button"
              disabled={saving}
              onClick={leave}
            >
              Cancel
            </button>
            <button
              type="button"
              className="code-exercise-button code-exercise-button-main"
              disabled={!draft || saving}
              onClick={() => void save()}
            >
              Save
            </button>
          </>
        )}
      </div>
    </dialog>,
    document.body
  );
}
