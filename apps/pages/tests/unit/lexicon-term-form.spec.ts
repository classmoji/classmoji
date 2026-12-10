/**
 * The term form's rules, shared by the editor's Define panel and the Lexicon
 * page's dialog: what a save sends (`termInputOf`), the "See also" limit, and
 * how the "See also" picker ranks the class's terms; and the pages app's
 * count and list words (`~/utils/listText`).
 */
import { expect, test } from '@playwright/test';
import { LEXICON_LIMITS } from '@classmoji/utils';

import {
  relatedMatches,
  termFormProblem,
  termInputOf,
  type TermFormValues,
} from '~/components/lexicon/editor/TermForm.tsx';
import { listJoin, plural } from '~/utils/listText.ts';

test.describe('the term form, on the page and in the editor', () => {
  const values: TermFormValues = {
    term: '  Effect ',
    aliases: ['side effect'],
    definition: ' Runs after a render. ',
    example: '   ',
    moduleId: undefined,
    related: [{ id: 'h', term: 'Hook' }],
  };

  test('what is sent: trimmed text, a blank example as null, the module only when named', () => {
    expect(termInputOf(values)).toEqual({
      term: 'Effect',
      definition: 'Runs after a render.',
      aliases: ['side effect'],
      example: null,
      related_ids: ['h'],
    });
    expect(termInputOf({ ...values, moduleId: null })).toMatchObject({ module_id: null });
    expect(termInputOf({ ...values, moduleId: 'm1', example: 'f()' })).toMatchObject({
      module_id: 'm1',
      example: 'f()',
    });
    expect(termInputOf({ ...values, related: [] }).related_ids).toEqual([]);
  });

  test('"See also" holds at most the limit', () => {
    const related = Array.from({ length: LEXICON_LIMITS.maxRelated }, (_, i) => ({
      id: `t${i}`,
      term: `T${i}`,
    }));
    expect(termFormProblem({ ...values, related })).toBeNull();
    expect(termFormProblem({ ...values, related: [...related, { id: 'x', term: 'X' }] })).toBe(
      `A term has at most ${LEXICON_LIMITS.maxRelated} related terms.`
    );
  });

  test('the picker: by name before another name, whole before start before anywhere', () => {
    const options = [
      { id: 'a', term: 'State', aliases: ['useState'] },
      { id: 'b', term: 'Use effect', aliases: [] },
      { id: 'c', term: 'Hook', aliases: ['use'] },
      { id: 'd', term: 'Reuse', aliases: [] },
      { id: 'e', term: 'Effect', aliases: [] },
    ];
    const none = new Set<string>();
    expect(relatedMatches(options, 'use', none).map(o => o.id)).toEqual(['b', 'c', 'a', 'd']);
    expect(relatedMatches(options, '  ', none)).toEqual([]);
    expect(relatedMatches(options, 'USE', new Set(['b', 'c'])).map(o => o.id)).toEqual(['a', 'd']);
    expect(relatedMatches(options, 'e', none, 2)).toHaveLength(2);
  });
});

test.describe('counts and lists in copy', () => {
  test('plural and listJoin', () => {
    expect(plural(1, 'term')).toBe('1 term');
    expect(plural(0, 'term')).toBe('0 terms');
    expect(plural(2, 'person', 'people')).toBe('2 people');
    expect(listJoin([])).toBe('');
    expect(listJoin(['a'])).toBe('a');
    expect(listJoin(['a', 'b'])).toBe('a and b');
    expect(listJoin(['a', 'b', 'c'])).toBe('a, b and c');
  });
});
