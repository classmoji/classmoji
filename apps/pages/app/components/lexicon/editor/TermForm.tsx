import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';

import { LEXICON_LIMITS } from '@classmoji/utils';

import type { LexiconModuleOption } from '../types.ts';

/** What the term form edits. */
export interface TermFormValues {
  term: string;
  aliases: string[];
  definition: string;
  example: string;
  /**
   * The term's module: an id, or null for none. Undefined in `initial` for a
   * module the form cannot name (`keptModule`); undefined in what the form
   * submits when the person left the module as it opened.
   */
  moduleId: string | null | undefined;
}

/** `names` and then `more`, trimmed, without blanks or a repeat (any case). */
export function addAliases(names: readonly string[], more: readonly string[]): string[] {
  const seen = new Set(names.map(name => name.toLowerCase()));
  const out = [...names];
  for (const raw of more) {
    const name = raw.trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/** The first thing wrong with `values`, as a sentence, or null. */
export function termFormProblem(values: TermFormValues): string | null {
  const term = values.term.trim();
  if (!term) return 'Give the term a name.';
  if (term.length > LEXICON_LIMITS.termMaxChars)
    return `A term is at most ${LEXICON_LIMITS.termMaxChars} characters.`;
  if (!values.definition.trim()) return 'Write a definition.';
  if (values.definition.trim().length > LEXICON_LIMITS.definitionMaxChars)
    return `A definition is at most ${LEXICON_LIMITS.definitionMaxChars} characters.`;
  if (values.example.length > LEXICON_LIMITS.exampleMaxChars)
    return `An example is at most ${LEXICON_LIMITS.exampleMaxChars} characters.`;
  if (values.aliases.length > LEXICON_LIMITS.maxAliases)
    return `A term has at most ${LEXICON_LIMITS.maxAliases} other names.`;
  if (values.aliases.some(alias => alias.length > LEXICON_LIMITS.aliasMaxChars))
    return `Each other name is at most ${LEXICON_LIMITS.aliasMaxChars} characters.`;
  return null;
}

export interface TermFormProps {
  title: string;
  initial: TermFormValues;
  /** The class's modules, in their order. */
  modules: readonly LexiconModuleOption[];
  /**
   * The title of the module the term has when `initial.moduleId` is
   * undefined (two modules share the title): offered as it is, and kept.
   */
  keptModule?: string | null;
  submitLabel: string;
  busy: boolean;
  /** The server's sentence (or the form's own) for the last try. */
  error: string | null;
  onSubmit: (values: TermFormValues) => void;
  onCancel: () => void;
}

const KEPT = 'kept';
const NONE = '';

/**
 * The inline term form of the Define panel ("New term" and "Edit
 * definition"): the term, its other names (chips: Enter or a comma adds one,
 * Backspace in the empty box takes the last off), its module, the definition
 * (required) and an optional code example. Short plain text, so a card stays
 * a card. Esc cancels (the panel handles the key, as Cancel).
 */
export function TermForm({
  title,
  initial,
  modules,
  keptModule = null,
  submitLabel,
  busy,
  error,
  onSubmit,
  onCancel,
}: TermFormProps) {
  const [term, setTerm] = useState(initial.term);
  const [aliases, setAliases] = useState<string[]>(initial.aliases);
  const [aliasDraft, setAliasDraft] = useState('');
  const [initialModule] = useState(
    initial.moduleId === undefined ? KEPT : (initial.moduleId ?? NONE)
  );
  const [moduleValue, setModuleValue] = useState(initialModule);
  const [definition, setDefinition] = useState(initial.definition);
  const [example, setExample] = useState(initial.example);
  const [problem, setProblem] = useState<string | null>(null);
  const firstRef = useRef<HTMLTextAreaElement | null>(null);
  const aliasInputRef = useRef<HTMLInputElement | null>(null);
  const ids = useId();

  // The definition is what is missing for a new term; an edit starts there too.
  useEffect(() => {
    firstRef.current?.focus();
  }, []);

  const commitDraft = (text = aliasDraft) => {
    setAliases(prev => addAliases(prev, text.split(',')));
    setAliasDraft('');
  };

  const onAliasKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if ((event.key === 'Enter' || event.key === ',') && aliasDraft.trim()) {
      event.preventDefault();
      commitDraft();
    } else if (event.key === ',') {
      event.preventDefault();
    } else if (event.key === 'Backspace' && aliasDraft === '' && aliases.length > 0) {
      event.preventDefault();
      setAliases(prev => prev.slice(0, -1));
    }
  };

  const removeAlias = (index: number) => {
    setAliases(prev => prev.filter((_, at) => at !== index));
    aliasInputRef.current?.focus();
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const allAliases = addAliases(aliases, aliasDraft.split(','));
    if (aliasDraft.trim()) {
      setAliases(allAliases);
      setAliasDraft('');
    }
    const values: TermFormValues = {
      term,
      aliases: allAliases,
      definition,
      example,
      moduleId:
        moduleValue === initialModule || moduleValue === KEPT
          ? undefined
          : moduleValue === NONE
            ? null
            : moduleValue,
    };
    const found = termFormProblem(values);
    setProblem(found);
    if (!found) onSubmit(values);
  };

  const shown = problem ?? error;
  const hasKept = initialModule === KEPT;
  const showModules = modules.length > 0 || hasKept;
  return (
    <form className="lx-form" onSubmit={submit} noValidate>
      <div className="lx-form-head">
        <b>{title}</b>
        <span>Esc to cancel</span>
      </div>
      <label className="lx-field" htmlFor={`${ids}-term`}>
        Term
        <input
          id={`${ids}-term`}
          className="lx-input"
          value={term}
          maxLength={LEXICON_LIMITS.termMaxChars}
          onChange={event => setTerm(event.target.value)}
          autoComplete="off"
        />
      </label>
      <div className="lx-field">
        <label htmlFor={`${ids}-aliases`}>Other names</label>
        {/* A click on the box's empty part goes to its text box. */}
        <div
          className="lx-input lx-chips"
          onClick={event => {
            if (event.target === event.currentTarget) aliasInputRef.current?.focus();
          }}
        >
          {aliases.length > 0 ? (
            <ul className="lx-chip-list">
              {aliases.map((alias, index) => (
                <li key={alias} className="lx-name-chip">
                  <span>{alias}</span>
                  <button
                    type="button"
                    className="lx-name-chip-remove"
                    aria-label={`Remove “${alias}”`}
                    onClick={() => removeAlias(index)}
                  >
                    <svg
                      width="12"
                      height="12"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.5"
                      aria-hidden="true"
                    >
                      <path d="M6 6l12 12M18 6 6 18" />
                    </svg>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          <input
            id={`${ids}-aliases`}
            ref={aliasInputRef}
            className="lx-chips-input"
            value={aliasDraft}
            onChange={event => {
              const next = event.target.value;
              // Pasted text with commas becomes one chip per name.
              if (next.includes(',')) {
                const parts = next.split(',');
                setAliases(prev => addAliases(prev, parts.slice(0, -1)));
                setAliasDraft(parts[parts.length - 1] ?? '');
              } else {
                setAliasDraft(next);
              }
            }}
            onKeyDown={onAliasKeyDown}
            onBlur={() => {
              if (aliasDraft.trim()) commitDraft();
            }}
            placeholder={aliases.length === 0 ? 'useEffect, side effect' : ''}
            aria-describedby={`${ids}-aliases-help`}
            autoComplete="off"
          />
        </div>
        <span id={`${ids}-aliases-help`} className="lx-field-help">
          Enter or a comma adds a name.
        </span>
      </div>
      {showModules ? (
        <label className="lx-field" htmlFor={`${ids}-module`}>
          Module
          <select
            id={`${ids}-module`}
            className="lx-input lx-select"
            value={moduleValue}
            onChange={event => setModuleValue(event.target.value)}
          >
            <option value={NONE}>None</option>
            {hasKept ? <option value={KEPT}>{keptModule ?? 'Its current module'}</option> : null}
            {modules.map(module => (
              <option key={module.id} value={module.id}>
                {module.title}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <label className="lx-field" htmlFor={`${ids}-definition`}>
        Definition
        <textarea
          id={`${ids}-definition`}
          ref={firstRef}
          className="lx-input lx-textarea"
          value={definition}
          maxLength={LEXICON_LIMITS.definitionMaxChars}
          rows={3}
          required
          onChange={event => setDefinition(event.target.value)}
        />
      </label>
      <label className="lx-field" htmlFor={`${ids}-example`}>
        Example (optional)
        <textarea
          id={`${ids}-example`}
          className="lx-input lx-textarea lx-mono"
          value={example}
          maxLength={LEXICON_LIMITS.exampleMaxChars}
          rows={2}
          spellCheck={false}
          onChange={event => setExample(event.target.value)}
        />
      </label>
      {shown ? (
        <p className="lx-form-error" role="alert">
          {shown}
        </p>
      ) : null}
      <div className="lx-form-buttons">
        <button type="button" className="lx-btn lx-btn-ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
        <button type="submit" className="lx-btn lx-btn-primary" disabled={busy}>
          {busy ? 'Saving…' : submitLabel}
        </button>
      </div>
    </form>
  );
}
