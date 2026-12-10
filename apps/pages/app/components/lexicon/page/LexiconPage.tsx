import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useOutletContext, useRevalidator } from 'react-router';
import { toast } from 'react-toastify';

import {
  buildEmbeddedLexiconHref,
  buildEmbeddedPageHref,
  buildScrollMessage,
  termAnchorId,
} from '~/routes/$classroomSlug/embedBridge.ts';
import { TermForm, type TermFormValues } from '../editor/TermForm.tsx';

import { LexiconDialog } from './LexiconDialog.tsx';
import { PlusIcon, SearchIcon } from './icons.tsx';
import * as api from './lexiconPageApi.ts';
import {
  LETTERS,
  NO_FILTERS,
  filterTerms,
  letterOf,
  plural,
  summaryLine,
  type LexiconFilters,
} from './lexiconView.ts';
import { StudyView } from './StudyView.tsx';
import { TermCardsView, TermListView, type TermControls } from './TermList.tsx';
import type { LexiconPageData, LexiconPageTerm } from './types.ts';

type View = 'list' | 'cards' | 'study';

/** The embedded layout's context (absent outside the webapp's frame). */
interface EmbedContext {
  viewportTracking?: boolean;
  embedParentOrigin?: string | null;
}

/** Where a jumped-to entry lands below the top of the viewport. */
const JUMP_OFFSET = 80;
/** How long a jumped-to entry stays highlighted. */
const HIGHLIGHT_MS = 2400;

const VIEWING_AS = 'Not available while viewing as another user';
const READ_ONLY = 'This class is read-only';
const NOT_OPEN = 'This class is not open yet';

const termIdFromHash = (hash: string) => {
  const raw = decodeURIComponent(hash.replace(/^#/, ''));
  return raw.startsWith('term-') ? raw.slice('term-'.length) : null;
};

type Dialog =
  | { kind: 'new' }
  | { kind: 'edit'; term: LexiconPageTerm }
  | { kind: 'delete'; term: LexiconPageTerm };

/**
 * The class lexicon: every term, built from the terms themselves (never
 * edited as a page). List (A–Z, each term in full), Cards and Study, with
 * search, a module filter and a letter bar; "Still learning" for a reader
 * who ticks "Know it", "Not on any page yet" for the teaching team, and the
 * teaching team's New term, Edit and Delete.
 */
export function LexiconPage({ data }: { data: LexiconPageData }) {
  const { classroom, terms, modules, formModules, access } = data;
  const location = useLocation();
  const revalidator = useRevalidator();
  const embed = (useOutletContext<EmbedContext | undefined>() ?? {}) as EmbedContext;

  const [view, setView] = useState<View>('list');
  const [filters, setFilters] = useState<LexiconFilters>(NO_FILTERS);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [highlightId, setHighlightId] = useState<string | null>(null);

  // "Know it", as the server sent it, with this reader's ticks since.
  const [knownMap, setKnownMap] = useState<Record<string, boolean>>({});
  const [knowPending, setKnowPending] = useState<Record<string, true>>({});
  useEffect(() => {
    setKnownMap(Object.fromEntries(terms.map(term => [term.id, term.known === true])));
  }, [terms]);
  const known = useCallback((termId: string) => knownMap[termId] === true, [knownMap]);
  const knownCount = terms.filter(term => knownMap[term.id]).length;

  const defineBlocked = access.canDefine ? null : access.viewingAs ? VIEWING_AS : READ_ONLY;
  const knowBlocked = access.canKnow ? null : access.viewingAs ? VIEWING_AS : NOT_OPEN;

  // ── Jumping to a term (`#term-<id>`, "See also", a card) ──────────────────
  const pendingJump = useRef<string | null>(null);
  const jumpTo = useCallback(
    (termId: string) => {
      if (!terms.some(term => term.id === termId)) return;
      pendingJump.current = termId;
      setView('list');
      // A filter that hides the term is cleared; any other stays.
      setFilters(current =>
        filterTerms(
          terms.filter(term => term.id === termId),
          current,
          id => knownMap[id] === true
        ).length > 0
          ? current
          : NO_FILTERS
      );
      setHighlightId(termId);
      try {
        const url = new URL(window.location.href);
        url.hash = termAnchorId(termId);
        window.history.replaceState(window.history.state, '', url.toString());
      } catch {
        // The address bar keeps the old hash; the jump still happens.
      }
    },
    [terms, knownMap]
  );

  useEffect(() => {
    const termId = termIdFromHash(location.hash);
    if (termId) jumpTo(termId);
    // Only a new address jumps, not a change of the terms.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.hash, location.key]);

  // Scroll once the entry is drawn.
  useEffect(() => {
    const termId = pendingJump.current;
    if (!termId || view !== 'list') return;
    const element = document.getElementById(termAnchorId(termId));
    if (!element) return;
    pendingJump.current = null;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    element.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    element.focus({ preventScroll: true });
    // Inside the webapp's auto-height frame the host does the scrolling.
    if (embed.viewportTracking && embed.embedParentOrigin && window.parent !== window) {
      window.parent.postMessage(
        buildScrollMessage({
          classroomSlug: classroom.slug,
          top: element.getBoundingClientRect().top,
          align: 'start',
          offset: JUMP_OFFSET,
        }),
        embed.embedParentOrigin
      );
    }
  });

  useEffect(() => {
    if (!highlightId) return;
    const timer = window.setTimeout(() => setHighlightId(null), HIGHLIGHT_MS);
    return () => window.clearTimeout(timer);
  }, [highlightId]);

  // ── "Know it" ─────────────────────────────────────────────────────────────
  const toggleKnown = useCallback(
    async (termId: string, next?: boolean) => {
      if (!access.canKnow || knowPending[termId]) return;
      const value = next ?? !(knownMap[termId] === true);
      setKnownMap(map => ({ ...map, [termId]: value }));
      setKnowPending(map => ({ ...map, [termId]: true }));
      try {
        const held = await api.setKnown(classroom.slug, termId, value);
        setKnownMap(map => ({ ...map, [termId]: held }));
      } catch (error) {
        setKnownMap(map => ({ ...map, [termId]: !value }));
        toast.error(error instanceof Error ? error.message : 'Couldn’t save “Know it”.');
      } finally {
        setKnowPending(({ [termId]: _done, ...rest }) => rest);
      }
    },
    [access.canKnow, classroom.slug, knowPending, knownMap]
  );

  // ── Term writes ───────────────────────────────────────────────────────────
  const openDialog = (next: Dialog) => {
    setDialogError(null);
    setDialog(next);
  };
  const closeDialog = () => {
    if (busy) return;
    setDialog(null);
    setDialogError(null);
  };

  const run = async (write: () => Promise<void>, done: string) => {
    setBusy(true);
    setDialogError(null);
    try {
      await write();
      setDialog(null);
      toast.success(done);
      revalidator.revalidate();
    } catch (error) {
      setDialogError(error instanceof Error ? error.message : 'Something went wrong. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const submitTerm = (values: TermFormValues) => {
    const input: api.LexiconPageTermInput = {
      term: values.term.trim(),
      definition: values.definition.trim(),
      aliases: values.aliases,
      example: values.example.trim() ? values.example : null,
      ...(values.moduleId !== undefined ? { module_id: values.moduleId } : {}),
    };
    if (dialog?.kind === 'edit') {
      const termId = dialog.term.id;
      void run(() => api.updateTerm(classroom.slug, termId, input), 'Term saved');
    } else {
      void run(() => api.createTerm(classroom.slug, input), 'Term added');
    }
  };

  // ── What is shown ─────────────────────────────────────────────────────────
  const shown = useMemo(() => filterTerms(terms, filters, known), [terms, filters, known]);
  const lettersPresent = useMemo(
    () =>
      new Set(
        filterTerms(terms, filters, known, { ignoreLetter: true }).map(t => letterOf(t.term))
      ),
    [terms, filters, known]
  );
  const unusedCount = terms.filter(term => term.pages.length === 0).length;
  const filtered =
    filters.q.trim() !== '' ||
    filters.moduleId !== null ||
    filters.letter !== null ||
    filters.learningOnly ||
    filters.unusedOnly;

  const setFilter = (patch: Partial<LexiconFilters>) =>
    setFilters(current => ({ ...current, letter: null, ...patch }));

  const controls: TermControls = {
    access,
    defineBlocked,
    knowBlocked,
    known,
    knowPending: termId => knowPending[termId] === true,
    onToggleKnown: termId => void toggleKnown(termId),
    onEdit: term => openDialog({ kind: 'edit', term }),
    onDelete: term => openDialog({ kind: 'delete', term }),
    onJump: jumpTo,
    termHref: termId => buildEmbeddedLexiconHref(classroom.slug, location.search, termId),
    pageHref: pageId => buildEmbeddedPageHref(classroom.slug, pageId, location.search),
  };

  const moduleChips =
    modules.length > 0 ? (
      <>
        <button
          type="button"
          className="lxp-filter"
          aria-pressed={filters.moduleId === null}
          onClick={() => setFilter({ moduleId: null })}
        >
          All modules
        </button>
        {modules.map(module => (
          <button
            key={module.id}
            type="button"
            className="lxp-filter"
            aria-pressed={filters.moduleId === module.id}
            onClick={() => setFilter({ moduleId: module.id })}
          >
            {module.title}
          </button>
        ))}
      </>
    ) : null;

  return (
    <div className="lxp">
      <div className="lxp-head">
        <h1 className="lxp-title">Lexicon</h1>
        <div className="lxp-actions">
          {access.staff ? (
            <button
              type="button"
              className="lx-btn lx-btn-primary lxp-new"
              disabled={defineBlocked !== null}
              title={defineBlocked ?? undefined}
              onClick={() => openDialog({ kind: 'new' })}
            >
              <PlusIcon />
              New term
            </button>
          ) : null}
          {terms.length > 0 ? (
            <div className="lxp-seg" role="group" aria-label="View">
              {(['list', 'cards', 'study'] as const).map(option => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={view === option}
                  onClick={() => setView(option)}
                >
                  {option === 'list' ? 'List' : option === 'cards' ? 'Cards' : 'Study'}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      {access.viewingAs ? (
        <p className="lxp-notice">
          Viewing as another user: their “Know it” ticks are shown, and nothing can be changed here.
        </p>
      ) : null}

      {terms.length === 0 ? (
        <div className="lxp-empty">
          <p className="lxp-empty-title">No terms yet</p>
          <p className="lxp-empty-text">
            {access.staff
              ? 'Add one with New term, or select a word on a page you are editing and choose Define.'
              : 'Your teaching team has not defined any terms for this class.'}
          </p>
        </div>
      ) : (
        <>
          <p className="lxp-sub">
            {summaryLine({ terms, staff: access.staff, showKnown: access.showKnown, knownCount })}
          </p>

          {view === 'study' ? (
            <>
              {moduleChips ? (
                <div className="lxp-filters" role="group" aria-label="Module">
                  {moduleChips}
                </div>
              ) : null}
              <StudyView
                terms={terms}
                moduleId={filters.moduleId}
                showKnown={access.showKnown}
                known={known}
                knowBlocked={knowBlocked}
                onKnow={termId => void toggleKnown(termId, true)}
                paused={dialog !== null}
              />
            </>
          ) : (
            <>
              <div className="lxp-tools">
                <label className="lxp-search">
                  <SearchIcon />
                  <input
                    type="search"
                    value={filters.q}
                    placeholder="Search terms and definitions"
                    aria-label="Search terms and definitions"
                    onChange={event => setFilter({ q: event.target.value })}
                  />
                </label>
              </div>
              {moduleChips || access.showKnown || (access.staff && unusedCount > 0) ? (
                <div className="lxp-filters" role="group" aria-label="Filters">
                  {moduleChips}
                  {access.showKnown ? (
                    <button
                      type="button"
                      className="lxp-filter"
                      aria-pressed={filters.learningOnly}
                      onClick={() => setFilter({ learningOnly: !filters.learningOnly })}
                    >
                      Still learning
                    </button>
                  ) : null}
                  {access.staff && unusedCount > 0 ? (
                    <button
                      type="button"
                      className="lxp-filter"
                      aria-pressed={filters.unusedOnly}
                      onClick={() => setFilter({ unusedOnly: !filters.unusedOnly })}
                    >
                      Not on any page yet ({unusedCount})
                    </button>
                  ) : null}
                </div>
              ) : null}
              {view === 'list' ? (
                <nav className="lxp-az" aria-label="Jump to a letter">
                  {[...LETTERS, '#'].map(letter =>
                    letter === '#' && !lettersPresent.has('#') ? null : (
                      <button
                        key={letter}
                        type="button"
                        disabled={!lettersPresent.has(letter)}
                        aria-pressed={filters.letter === letter}
                        onClick={() =>
                          setFilters(current => ({
                            ...current,
                            letter: current.letter === letter ? null : letter,
                          }))
                        }
                      >
                        {letter}
                      </button>
                    )
                  )}
                </nav>
              ) : null}

              {shown.length === 0 ? (
                <div className="lxp-empty">
                  <p className="lxp-empty-title">No terms match</p>
                  <p className="lxp-empty-text">Try another word, or clear the filters.</p>
                  {filtered ? (
                    <button
                      type="button"
                      className="lx-btn lx-btn-ghost lxp-empty-action"
                      onClick={() => setFilters(NO_FILTERS)}
                    >
                      Clear filters
                    </button>
                  ) : null}
                </div>
              ) : view === 'list' ? (
                <TermListView terms={shown} controls={controls} highlightId={highlightId} />
              ) : (
                <TermCardsView terms={shown} controls={controls} />
              )}
            </>
          )}
        </>
      )}

      {dialog && dialog.kind !== 'delete' ? (
        <LexiconDialog
          label={dialog.kind === 'edit' ? `Edit ${dialog.term.term}` : 'New term'}
          onClose={closeDialog}
          busy={busy}
        >
          <TermForm
            title={dialog.kind === 'edit' ? 'Edit term' : 'New term'}
            initial={
              dialog.kind === 'edit'
                ? {
                    term: dialog.term.term,
                    aliases: dialog.term.aliases,
                    definition: dialog.term.definition,
                    example: dialog.term.example ?? '',
                    moduleId: dialog.term.module?.id ?? null,
                  }
                : { term: '', aliases: [], definition: '', example: '', moduleId: null }
            }
            modules={formModules}
            submitLabel={dialog.kind === 'edit' ? 'Save' : 'Add term'}
            busy={busy}
            error={dialogError}
            onSubmit={submitTerm}
            onCancel={closeDialog}
          />
        </LexiconDialog>
      ) : null}

      {dialog?.kind === 'delete' ? (
        <LexiconDialog
          label={`Delete ${dialog.term.term}`}
          role="alertdialog"
          onClose={closeDialog}
          busy={busy}
        >
          <div className="lxp-confirm">
            <h2 className="lxp-confirm-title">Delete “{dialog.term.term}”?</h2>
            <p>
              {dialog.term.pages.length > 0
                ? `It is marked on ${plural(dialog.term.pages.length, 'page')}. The words stay on ${
                    dialog.term.pages.length === 1 ? 'that page' : 'those pages'
                  } as plain text.`
                : 'No page marks it.'}{' '}
              Everyone’s “Know it” tick on it goes too. This can’t be undone.
            </p>
            {dialogError ? (
              <p className="lx-form-error" role="alert">
                {dialogError}
              </p>
            ) : null}
            <div className="lx-form-buttons">
              <button
                type="button"
                className="lx-btn lx-btn-ghost"
                onClick={closeDialog}
                disabled={busy}
              >
                Cancel
              </button>
              <button
                type="button"
                className="lx-btn lxp-btn-danger"
                disabled={busy}
                onClick={() => {
                  const termId = dialog.term.id;
                  void run(() => api.deleteTerm(classroom.slug, termId), 'Term deleted');
                }}
              >
                {busy ? 'Deleting…' : 'Delete term'}
              </button>
            </div>
          </div>
        </LexiconDialog>
      ) : null}
    </div>
  );
}
