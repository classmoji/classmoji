import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { IconX } from '@tabler/icons-react';

import { LEXICON_LIMITS } from '@classmoji/utils';

import type { NewTermInput } from '../lexiconApi.ts';
import type { LexiconModuleOption } from '../types.ts';

/** A "See also" term, as the form keeps it. */
export interface RelatedTerm {
  id: string;
  term: string;
}

/** A term of the class the "See also" picker offers. */
export interface RelatedOption extends RelatedTerm {
  aliases?: readonly string[];
}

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
  /** "See also": other terms of the class, in order. */
  related: RelatedTerm[];
}

/**
 * What the API is sent for `values` (a create, or the whole of an update):
 * trimmed text, a blank example as null, and `module_id` only when the form
 * names one (undefined keeps the term's module; null is none).
 */
export function termInputOf(values: TermFormValues): NewTermInput {
  return {
    term: values.term.trim(),
    definition: values.definition.trim(),
    aliases: values.aliases,
    example: values.example.trim() ? values.example : null,
    related_ids: values.related.map(related => related.id),
    ...(values.moduleId !== undefined ? { module_id: values.moduleId } : {}),
  };
}

/** The most terms the picker lists at once. */
const RELATED_SHOWN = 8;

/**
 * The terms the "See also" picker lists for `query`: by name, then by another
 * name (whole, then the start, then anywhere; any case), A to Z within each,
 * leaving out the ids in `excluded` (the term itself, those already chosen).
 * Nothing for a blank query.
 */
export function relatedMatches<T extends RelatedOption>(
  options: readonly T[],
  query: string,
  excluded: ReadonlySet<string>,
  limit = RELATED_SHOWN
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const rank = (option: T): number => {
    const name = option.term.toLowerCase();
    const others = (option.aliases ?? []).map(alias => alias.toLowerCase());
    if (name === q) return 0;
    if (name.startsWith(q)) return 1;
    if (others.includes(q)) return 2;
    if (others.some(alias => alias.startsWith(q))) return 3;
    if (name.includes(q)) return 4;
    if (others.some(alias => alias.includes(q))) return 5;
    return -1;
  };
  return options
    .filter(option => !excluded.has(option.id))
    .map(option => ({ option, rank: rank(option) }))
    .filter(entry => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.option.term.localeCompare(b.option.term))
    .slice(0, limit)
    .map(entry => entry.option);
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
  if (values.related.length > LEXICON_LIMITS.maxRelated)
    return `A term has at most ${LEXICON_LIMITS.maxRelated} related terms.`;
  return null;
}

export interface TermFormProps {
  title: string;
  initial: TermFormValues;
  /** The class's modules, in their order. */
  modules: readonly LexiconModuleOption[];
  /** The class's terms, for "See also" (the term itself is left out by `termId`). */
  relatedOptions: readonly RelatedOption[];
  /** The term being edited; absent for a new one. */
  termId?: string | null;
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
 * The term form, in the editor's Define panel ("New term" and "Edit
 * definition") and the Lexicon page's dialog: the term, its other names
 * (chips: Enter or a comma adds one, Backspace in the empty box takes the
 * last off), its module, the definition (required), an optional code example
 * and "See also" (chips picked from the class's terms as you type: the arrow
 * keys move, Enter adds, Backspace in the empty box takes the last off).
 * Short plain text, so a card stays a card. Esc cancels (the panel or the
 * dialog handles the key, as Cancel).
 */
export function TermForm({
  title,
  initial,
  modules,
  relatedOptions,
  termId = null,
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
  const [related, setRelated] = useState<RelatedTerm[]>(initial.related);
  const [relatedQuery, setRelatedQuery] = useState('');
  const [relatedActive, setRelatedActive] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const firstRef = useRef<HTMLTextAreaElement | null>(null);
  const aliasInputRef = useRef<HTMLInputElement | null>(null);
  const relatedInputRef = useRef<HTMLInputElement | null>(null);
  const ids = useId();

  const relatedFull = related.length >= LEXICON_LIMITS.maxRelated;
  const matches = useMemo(() => {
    const excluded = new Set(related.map(item => item.id));
    if (termId) excluded.add(termId);
    return relatedFull ? [] : relatedMatches(relatedOptions, relatedQuery, excluded);
  }, [relatedOptions, relatedQuery, related, termId, relatedFull]);
  const matchIndex = Math.min(relatedActive, Math.max(0, matches.length - 1));
  const listOpen = relatedQuery.trim() !== '' && !relatedFull;

  // The highlighted match stays in sight as the arrow keys move it (the list
  // scrolls, and so does whatever holds the form).
  useEffect(() => {
    if (!listOpen || matches.length === 0) return;
    document.getElementById(`${ids}-related-${matchIndex}`)?.scrollIntoView({ block: 'nearest' });
  }, [listOpen, matches, matchIndex, ids]);

  // A form opened with no term (the Lexicon page's New term) starts at the
  // term. Otherwise the definition is what is missing (Define names the term
  // from the selection), and an edit starts there too.
  const termRef = useRef<HTMLInputElement | null>(null);
  const startsAtTerm = useRef(initial.term.trim() === '').current;
  useEffect(() => {
    (startsAtTerm ? termRef : firstRef).current?.focus();
  }, [startsAtTerm]);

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

  const addRelated = (option: RelatedOption) => {
    setRelated(prev =>
      prev.some(item => item.id === option.id) || prev.length >= LEXICON_LIMITS.maxRelated
        ? prev
        : [...prev, { id: option.id, term: option.term }]
    );
    setRelatedQuery('');
    setRelatedActive(0);
    relatedInputRef.current?.focus();
  };

  const removeRelated = (id: string) => {
    setRelated(prev => prev.filter(item => item.id !== id));
    relatedInputRef.current?.focus();
  };

  const onRelatedKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' && matches.length > 0) {
      event.preventDefault();
      setRelatedActive((matchIndex + 1) % matches.length);
    } else if (event.key === 'ArrowUp' && matches.length > 0) {
      event.preventDefault();
      setRelatedActive((matchIndex - 1 + matches.length) % matches.length);
    } else if (event.key === 'Enter' && relatedQuery.trim()) {
      // Enter picks; it never submits the form with words still in the box.
      event.preventDefault();
      const pick = matches[matchIndex];
      if (pick) addRelated(pick);
    } else if (event.key === 'Backspace' && relatedQuery === '' && related.length > 0) {
      event.preventDefault();
      setRelated(prev => prev.slice(0, -1));
    } else if (event.key === 'Escape' && listOpen) {
      // Escape closes the list only; the dialog or panel around it stays (its
      // own Escape is the next one).
      event.preventDefault();
      event.stopPropagation();
      setRelatedQuery('');
    }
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
      related,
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
          ref={termRef}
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
                    <IconX size={12} stroke={2.5} aria-hidden="true" />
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
      <div className="lx-field">
        <label htmlFor={`${ids}-related`}>See also</label>
        <div
          className="lx-input lx-chips"
          onClick={event => {
            if (event.target === event.currentTarget) relatedInputRef.current?.focus();
          }}
        >
          {related.length > 0 ? (
            <ul className="lx-chip-list">
              {related.map(item => (
                <li key={item.id} className="lx-name-chip">
                  <span>{item.term}</span>
                  <button
                    type="button"
                    className="lx-name-chip-remove"
                    aria-label={`Remove “${item.term}” from See also`}
                    onClick={() => removeRelated(item.id)}
                  >
                    <IconX size={12} stroke={2.5} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          <input
            id={`${ids}-related`}
            ref={relatedInputRef}
            className="lx-chips-input"
            value={relatedQuery}
            readOnly={relatedFull}
            onChange={event => {
              setRelatedQuery(event.target.value);
              setRelatedActive(0);
            }}
            onKeyDown={onRelatedKeyDown}
            onBlur={() => setRelatedQuery('')}
            placeholder={related.length === 0 ? 'Search the class’s terms' : ''}
            role="combobox"
            aria-expanded={listOpen}
            aria-controls={`${ids}-related-list`}
            aria-activedescendant={
              listOpen && matches.length > 0 ? `${ids}-related-${matchIndex}` : undefined
            }
            aria-autocomplete="list"
            aria-describedby={`${ids}-related-help`}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        {listOpen ? (
          matches.length > 0 ? (
            <ul
              id={`${ids}-related-list`}
              role="listbox"
              aria-label="Terms"
              className="lx-related-list"
            >
              {matches.map((option, index) => (
                <li
                  key={option.id}
                  id={`${ids}-related-${index}`}
                  role="option"
                  aria-selected={index === matchIndex}
                  className={`lx-related-option${index === matchIndex ? ' is-active' : ''}`}
                  // The box keeps focus: a press here is a pick, not a blur.
                  onPointerDown={event => event.preventDefault()}
                  onMouseEnter={() => setRelatedActive(index)}
                  onClick={() => addRelated(option)}
                >
                  {option.term}
                </li>
              ))}
            </ul>
          ) : (
            <p id={`${ids}-related-list`} className="lx-related-none" role="status">
              No other term matches.
            </p>
          )
        ) : null}
        <span id={`${ids}-related-help`} className="lx-field-help">
          {relatedFull
            ? `At most ${LEXICON_LIMITS.maxRelated} terms. Remove one to add another.`
            : 'Terms to read alongside this one.'}
        </span>
      </div>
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
