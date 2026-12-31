/**
 * The page content check's loader: a validator that cannot be loaded is a
 * coded error (nothing is ever written unchecked), and the failure is not
 * cached, so the next call loads it again.
 */
import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ fail: true }));

vi.mock('@classmoji/page-schema/server', async () => {
  if (state.fail) throw new Error('module failed to load');
  return vi.importActual('@classmoji/page-schema/server');
});

describe('the content check loader', () => {
  it('fails closed with a code, then loads on a later call', async () => {
    const { pageContentProblems } = await import('../pageContentRules.ts');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(pageContentProblems([])).rejects.toMatchObject({
      kind: 'internal',
      code: 'CONTENT_CHECK_UNAVAILABLE',
    });

    state.fail = false;
    vi.resetModules();
    const bad = [
      {
        id: 'p1',
        type: 'paragraph',
        content: [{ type: 'text', text: 'x', styles: { code: true, bold: true } }],
      },
    ];
    await expect(pageContentProblems(bad)).resolves.toEqual([
      expect.objectContaining({ blockId: 'p1', problem: "inline code can't also be bold" }),
    ]);
  });

  it('names the code exercise block for a type that reads like a guess at it', async () => {
    state.fail = false;
    vi.resetModules();
    const { assertWritablePageContent } = await import('../pageContentRules.ts');
    const refusal = (type: string) =>
      assertWritablePageContent([], [{ id: 'x', type, props: {} }]).then(
        () => '',
        error => (error as Error).message
      );
    expect(await refusal('exercise')).toContain("type: 'codeExercise', props: { exercise }");
    expect(await refusal('widget')).not.toContain('codeExercise');
  });

  it('names a code exercise that cannot be read, at any depth, and takes the others', async () => {
    state.fail = false;
    vi.resetModules();
    const { pageContentProblems } = await import('../pageContentRules.ts');
    const block = (id: string, exercise: string) => ({
      id,
      type: 'codeExercise',
      props: { exercise },
      children: [],
    });
    const { prepareCodeExercise } = await import('@classmoji/services/code-exercise-check');
    const good = prepareCodeExercise({ starter: 'javascript' });
    const exercise = JSON.parse(good);
    const blocks = [
      block('empty', ''),
      block('good', good),
      block('no-language', JSON.stringify({ ...exercise, language: undefined })),
      { id: 'p', type: 'paragraph', content: [], children: [block('bad', '{')] },
    ];
    await expect(pageContentProblems(blocks)).resolves.toEqual([
      {
        blockId: 'no-language',
        blockType: 'codeExercise',
        problem: '“/language” is missing',
      },
      expect.objectContaining({ blockId: 'bad', blockType: 'codeExercise' }),
    ]);
  });
});
