/**
 * The class-to-class import's row planner: which source pages and decks get a
 * row and which id each row gets, decided once, before the content is pushed.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@classmoji/services', async () => {
  const { uuidV5 } = await vi.importActual<
    typeof import('../../../../services/src/media/uuidV5.ts')
  >('../../../../services/src/media/uuidV5.ts');
  return { ClassmojiService: { media: { uuidV5 } } };
});

const { importedContentId, isUniqueViolation, planContentRows } =
  await import('../importContentPlan.ts');

const rows = (...ids: string[]) =>
  ids.map(id => ({ id, kind: id.startsWith('f') ? 'FILE' : 'DECK' }));
const derive = (id: string) => `new-${id}`;

describe('importedContentId', () => {
  it('is pinned: a retry of a job started before a deploy derives the same ids', () => {
    // Changing the namespace or the name format breaks every in-flight retry.
    expect(importedContentId('job-1', 'page', 'src-1')).toBe(
      '5a0a0a53-1471-5fe0-a652-8967d8d9b2ec'
    );
  });

  it('differs by job, kind and source id', () => {
    const id = importedContentId('job-1', 'page', 'src-1');
    expect(importedContentId('job-2', 'page', 'src-1')).not.toBe(id);
    expect(importedContentId('job-1', 'slide', 'src-1')).not.toBe(id);
    expect(importedContentId('job-1', 'page', 'src-2')).not.toBe(id);
  });
});

describe('planContentRows', () => {
  it('plans every row, oldest first, when there is no limit', () => {
    const plan = planContentRows({
      sourceRows: rows('a', 'b'),
      existing: {},
      remaining: null,
      limit: null,
      deriveId: derive,
    });
    expect([...plan.planned]).toEqual([
      ['a', 'new-a'],
      ['b', 'new-b'],
    ]);
    expect([...plan.ids]).toEqual([...plan.planned]);
    expect(plan.overLimit).toBe(0);
  });

  it('cuts off at the room left; rows free of the limit are always planned', () => {
    const plan = planContentRows({
      sourceRows: rows('a', 'f1', 'b', 'f2', 'c'),
      existing: {},
      remaining: 1,
      limit: 10,
      counts: row => row.kind === 'DECK',
      deriveId: derive,
    });
    expect([...plan.planned.keys()]).toEqual(['a', 'f1', 'f2']);
    expect(plan.overLimit).toBe(2);
    expect(plan.limit).toBe(10);
  });

  it('keeps recorded ids (they win), plans no row for them, and does not count them', () => {
    const plan = planContentRows({
      sourceRows: rows('a', 'b', 'c'),
      existing: { a: 'recorded-a', gone: 'recorded-gone' },
      remaining: 1,
      limit: 10,
      deriveId: derive,
    });
    expect(plan.ids.get('a')).toBe('recorded-a');
    expect(plan.ids.get('gone')).toBe('recorded-gone');
    expect([...plan.planned]).toEqual([['b', 'new-b']]);
    expect(plan.already).toEqual(new Set(['a', 'gone']));
    expect(plan.overLimit).toBe(1);
  });

  it('recovered rows keep their id, take no slot and are not over the limit', () => {
    const plan = planContentRows({
      sourceRows: rows('a', 'b', 'c'),
      existing: {},
      recovered: { a: 'row-a', b: 'row-b' },
      remaining: 1,
      limit: 10,
      deriveId: derive,
    });
    expect([...plan.recovered]).toEqual([
      ['a', 'row-a'],
      ['b', 'row-b'],
    ]);
    expect([...plan.planned]).toEqual([['c', 'new-c']]);
    expect([...plan.ids.keys()]).toEqual(['a', 'b', 'c']);
    expect(plan.overLimit).toBe(0);
  });

  it('plans nothing new for a target with no room', () => {
    const plan = planContentRows({
      sourceRows: rows('a'),
      existing: {},
      remaining: 0,
      limit: 10,
      deriveId: derive,
    });
    expect(plan.planned.size).toBe(0);
    expect(plan.ids.size).toBe(0);
    expect(plan.overLimit).toBe(1);
  });
});

describe('isUniqueViolation', () => {
  it('is any P2002, whatever constraint it names', () => {
    expect(isUniqueViolation({ code: 'P2002', meta: { target: ['id'] } })).toBe(true);
    expect(isUniqueViolation({ code: 'P2002' })).toBe(true);
    expect(isUniqueViolation({ code: 'P2025' })).toBe(false);
    expect(isUniqueViolation(new Error('connection reset'))).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
  });
});
