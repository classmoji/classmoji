import { useEffect, useId, useRef, useState, type FormEvent } from 'react';

import { LEXICON_LIMITS } from '@classmoji/utils';

/** What the term form edits. */
export interface TermFormValues {
  term: string;
  aliases: string[];
  definition: string;
  example: string;
}

/** Comma-separated other names, as the person typed them, back to a list. */
export function parseAliases(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(',')) {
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
  submitLabel: string;
  busy: boolean;
  /** The server's sentence (or the form's own) for the last try. */
  error: string | null;
  onSubmit: (values: TermFormValues) => void;
  onCancel: () => void;
}

/**
 * The inline term form of the Define panel ("New term" and "Edit
 * definition"): the term, its other names, the definition (required) and an
 * optional code example. Short plain text, so a card stays a card.
 */
export function TermForm({
  title,
  initial,
  submitLabel,
  busy,
  error,
  onSubmit,
  onCancel,
}: TermFormProps) {
  const [term, setTerm] = useState(initial.term);
  const [aliases, setAliases] = useState(initial.aliases.join(', '));
  const [definition, setDefinition] = useState(initial.definition);
  const [example, setExample] = useState(initial.example);
  const [problem, setProblem] = useState<string | null>(null);
  const firstRef = useRef<HTMLTextAreaElement | HTMLInputElement | null>(null);
  const ids = useId();

  // The definition is what is missing for a new term; the term for an edit
  // that has one already starts on the definition too.
  useEffect(() => {
    firstRef.current?.focus();
  }, []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const values = { term, aliases: parseAliases(aliases), definition, example };
    const found = termFormProblem(values);
    setProblem(found);
    if (!found) onSubmit(values);
  };

  const shown = problem ?? error;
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
      <label className="lx-field" htmlFor={`${ids}-aliases`}>
        Other names (comma-separated)
        <input
          id={`${ids}-aliases`}
          className="lx-input"
          value={aliases}
          onChange={event => setAliases(event.target.value)}
          placeholder="useEffect, side effect"
          autoComplete="off"
        />
      </label>
      <label className="lx-field" htmlFor={`${ids}-definition`}>
        Definition
        <textarea
          id={`${ids}-definition`}
          ref={element => {
            firstRef.current = element;
          }}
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
