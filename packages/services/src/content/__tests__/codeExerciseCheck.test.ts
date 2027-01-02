import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  CODE_EXERCISE_WORDS,
  pageCodeExercises,
  readCodeExercise,
} from '@classmoji/utils/code-exercise';
import {
  CODE_EXERCISE_STARTERS,
  CodeExerciseError,
  codeExerciseFault,
  codeExerciseForRender,
  codeExerciseWarnings,
  newCodeExerciseFault,
  pageCodeExercisesForRender,
  prepareCodeExercise,
  prepareSlideCodeExercises,
  slideCodeExercises,
  slideCodeExercisesForRender,
} from '../codeExerciseCheck.ts';

interface Stored {
  format: string;
  formatVersion: number;
  id: string;
  revision: number;
  title: string;
  language: string;
  runtime: string;
  files: Array<{ path: string; content: string; role: string }>;
  entry?: string;
  seed?: string;
  tabOrder?: string[];
  [field: string]: unknown;
}

const make = (input: unknown, current?: string) =>
  JSON.parse(prepareCodeExercise(input, current)) as Stored;

const file = (name: string, content = 'x') => ({ path: name, content });

/** An otherwise valid exercise, stored without a check. */
const stored = (change: Record<string, unknown> = {}) =>
  JSON.stringify({ ...make({ starter: 'javascript' }), ...change });

describe('a starter plus files', () => {
  /** Files a client would name for each starter, none of them the starter's own. */
  const FILES: Record<string, string[]> = {
    web: ['index.html', 'look.css', 'app.js'],
    'web-ts': ['index.html', 'app.ts'],
    react: ['Main.jsx', 'Button.jsx'],
    'react-ts': ['Main.tsx'],
    javascript: ['squares.js', 'helper.js'],
    python: ['squares.py', 'helper.py'],
    sql: ['report.sql'],
  };

  it('covers every starter Mojishell has', () => {
    expect(Object.keys(FILES)).toEqual([...CODE_EXERCISE_STARTERS]);
  });

  it.each(CODE_EXERCISE_STARTERS)('%s: the starter alone is a whole exercise', starter => {
    const made = make({ starter });
    expect(made).toMatchObject({ format: 'mojishell.exercise', formatVersion: 1, revision: 1 });
    expect(made.id).toMatch(/^ex-/);
    expect(codeExerciseFault(JSON.stringify(made))).toBeNull();
  });

  it.each(CODE_EXERCISE_STARTERS)('%s: holds exactly the files given, and runs one', starter => {
    const made = make({ starter, title: 'Mine', files: FILES[starter].map(name => file(name)) });
    expect(made.title).toBe('Mine');
    expect(made.revision).toBe(1);
    expect(made.files.map(f => f.path)).toEqual(FILES[starter]);
    if (!starter.startsWith('web')) expect(made.entry).toBe(FILES[starter][0]);
    if (FILES[starter].length > 1) expect(made.tabOrder).toEqual(FILES[starter]);
  });

  it('runs the entry named', () => {
    const files = [file('helper.py'), file('main.py')];
    expect(make({ starter: 'python', files, entry: 'main.py' }).entry).toBe('main.py');
    // The starter's own entry, wherever it is in the list.
    expect(make({ starter: 'python', files }).entry).toBe('main.py');
  });

  it("keeps a SQL exercise's tables in data.sql", () => {
    const made = make({
      starter: 'sql',
      files: [file('query.sql'), file('data.sql', 'SELECT 1;')],
    });
    expect(made.seed).toBe('data.sql');
    expect(made.files[1]).toEqual({ path: 'data.sql', content: 'SELECT 1;', role: 'read-only' });
    expect(() => make({ starter: 'sql', files: [file('query.sql'), file('tables.sql')] })).toThrow(
      /tables go in a file named “data.sql”/
    );
  });

  it("never picks a SQL exercise's tables as the file that runs", () => {
    const files = [file('data.sql'), file('report.sql')];
    expect(make({ starter: 'sql', files }).entry).toBe('report.sql');
    const broken = { ...make({ starter: 'sql', files }), entry: 'nope.sql' };
    expect(make({ title: 'New' }, JSON.stringify(broken)).entry).toBe('report.sql');
  });

  it('starts another file only when its language can', () => {
    const notes = file('notes.txt');
    expect(make({ starter: 'python', files: [notes, file('a.py')] }).entry).toBe('a.py');
    expect(make({ starter: 'javascript', files: [notes, file('a.mjs')] }).entry).toBe('a.mjs');
    // A page is enough for React, too.
    const page = make({ starter: 'react', files: [file('index.html')] });
    expect(page).not.toHaveProperty('entry');
    // An exercise whose file went missing is mended by an edit that brings one.
    const gone = { files: [{ ...notes, role: 'starter' }], entry: 'gone.py' };
    const broken = JSON.stringify({ ...make({ starter: 'python' }), ...gone });
    expect(() => make({ title: 'New' }, broken)).toThrow(/needs a \.py file/);
    expect(make({ files: [notes, file('a.py')] }, broken).entry).toBe('a.py');
  });

  it('sets instructions, packages and the layout', () => {
    expect(
      make({ starter: 'python', instructions: 'Print them.', packages: ['numpy'] })
    ).toMatchObject({ instructions: 'Print them.', packages: ['numpy'] });
    expect(make({ starter: 'web', layout: 'preview-only' }).display).toEqual({
      layout: 'preview-only',
    });
  });

  it.each([
    ['an unknown starter', { starter: 'cobol' }, /no starter named “cobol”.*python/],
    [
      'an entry that is no file',
      { starter: 'python', entry: 'nope.py' },
      /No file is named “nope.py”/,
    ],
    [
      'a path outside the exercise',
      { starter: 'python', files: [file('../../etc/passwd')] },
      /cannot be a file name/,
    ],
    [
      'files as an object',
      { starter: 'python', files: { 'main.py': 'print(1)' } },
      /files must be a list of \{ path, content \}, not an object keyed by file name/,
    ],
    ['no files', { starter: 'python', files: [] }, /at least one file/],
    ['a file that is not one', { starter: 'python', files: [42] }, /files\[0\] must be/],
    [
      'a file twice',
      { starter: 'python', files: [file('main.py'), file('main.py')] },
      /already a file named “main.py”/,
    ],
    [
      'a misspelled file field',
      { starter: 'python', files: [{ ...file('main.py'), hidden: true }] },
      /files\[0\] has “hidden”/,
    ],
    ['an unknown field', { starter: 'python', code: 'print(1)' }, /“code” is not something/],
    ['a blank title', { starter: 'python', title: ' ' }, /Give the exercise a title/],
    ['a page with no page', { starter: 'web', files: [file('style.css')] }, /index\.html/],
    ['nothing at all', {}, /Give an exercise as \{ starter/],
    ['a list', [], /Give an exercise as \{ starter/],
    ['text that is no JSON', 'print(1)', /not a JSON object/],
  ])('refuses %s', (_name, input, message) => {
    expect(() => prepareCodeExercise(input)).toThrow(CodeExerciseError);
    expect(() => prepareCodeExercise(input)).toThrow(message);
  });
});

describe('a whole exercise', () => {
  const whole = {
    title: 'Squares',
    language: 'python',
    files: [file('main.py', 'print(1)')],
    entry: 'main.py',
  };

  it('fills in what a client may leave out', () => {
    expect(make(whole)).toMatchObject({
      format: 'mojishell.exercise',
      formatVersion: 1,
      revision: 1,
      runtime: expect.stringMatching(/^pyodide@/),
      files: [{ path: 'main.py', content: 'print(1)', role: 'starter' }],
    });
    expect(make(whole).id).not.toBe(make(whole).id);
    expect(make(JSON.stringify(whole)).title).toBe('Squares');
  });

  it('keeps every field of a stored one', () => {
    const before = stored({ title: 'Kept', extra: { by: 'a later version' } });
    expect(JSON.parse(prepareCodeExercise(before))).toEqual(JSON.parse(before));
  });

  it.each([
    ['a missing entry', { entry: 'nope.js' }, /No file is named “nope.js”/],
    ['an unknown language', { language: 'cobol', runtime: 'cobol@9.9.9' }, /“cobol” cannot be run/],
    ['no language', { language: undefined, format: 'mojishell.exercise' }, /no language/],
    ['a newer format', { formatVersion: 99 }, /newer version/],
    ['another format', { format: 'other' }, /format must be “mojishell.exercise”/],
    ['files as an object', { files: { 'main.py': 'x' } }, /files must be a list/],
    ['no files', { files: undefined }, /files must be a list/],
    ['no title', { title: undefined }, /title/],
  ])('refuses %s', (_name, change, message) => {
    expect(() => prepareCodeExercise({ ...whole, ...change })).toThrow(message);
  });
});

describe('an edit of the exercise in a block', () => {
  const current = prepareCodeExercise({
    starter: 'python',
    title: 'Before',
    files: [file('main.py', 'print(1)'), file('helper.py', 'pass')],
  });
  const before = JSON.parse(current) as Stored;

  it('changes the fields given and keeps the rest', () => {
    const after = make({ title: 'After' }, current);
    expect(after).toEqual({ ...before, title: 'After', revision: 2 });
  });

  it('takes files as the whole set', () => {
    const after = make({ files: [file('main.py', 'print(2)')] }, current);
    expect(after.files).toEqual([{ path: 'main.py', content: 'print(2)', role: 'starter' }]);
    expect(after.tabOrder).toBeUndefined();
  });

  it('keeps the id and raises the revision over whatever is sent', () => {
    expect(make({ starter: 'javascript' }, current)).toMatchObject({ id: before.id, revision: 2 });
    expect(make({ ...before, title: 'Raw' }, current)).toMatchObject({
      id: before.id,
      revision: 2,
    });
    // The same exercise sent back is no change.
    expect(make(before, current)).toEqual(before);
    // One with an id of its own, too: readers' saved code is found by the block's.
    const other = make({ starter: 'web' });
    expect(other.id).not.toBe(before.id);
    expect(make(other, current)).toEqual({ ...other, id: before.id, revision: 2 });
    // An id that is no valid one is not kept.
    const noId = JSON.stringify({ ...before, id: '' });
    expect(make(other, noId).id).toBe(other.id);
    expect(make({ starter: 'web' }, noId).id).toMatch(/^ex-/);
  });

  it('mends an entry that names no file', () => {
    const broken = stored({ entry: 'nope.js' });
    expect(make({ entry: 'index.js' }, broken).entry).toBe('index.js');
    expect(make({ title: 'New' }, broken).entry).toBe('index.js');
    expect(make({ files: [file('a.js')] }, broken).entry).toBe('a.js');
    expect(() => make({ entry: 'still.js' }, broken)).toThrow(/No file is named “still.js”/);
    // A web page starts from its index.html, with no entry.
    const page = JSON.stringify({ ...make({ starter: 'web' }), entry: 'nope.js' });
    expect(make({ title: 'New' }, page)).not.toHaveProperty('entry');
  });

  it('says so when the exercise there cannot be edited', () => {
    expect(() => make({ title: 'New' }, '{not json')).toThrow(/cannot be read: replace it/);
    expect(() => make({ title: 'New' }, stored({ files: 3 }))).toThrow(/not valid: replace it/);
  });
});

describe('codeExerciseFault', () => {
  it.each([
    ['a missing entry', stored({ entry: 'nope.js' }), CODE_EXERCISE_WORDS.invalid, false],
    ['a newer format', stored({ formatVersion: 99 }), CODE_EXERCISE_WORDS.newer, true],
    [
      'an unknown language',
      stored({ language: 'cobol' }),
      'Running cobol is not available in this build of the runner.',
      true,
    ],
    ['broken JSON', '{', 'This exercise can’t be shown.', false],
    ['no exercise', '', 'This exercise can’t be shown.', false],
    ['an object', { files: [] }, 'This exercise can’t be shown.', false],
  ])('%s', (_name, value, shown, codeShown) => {
    expect(codeExerciseFault(value)).toMatchObject({
      shown,
      codeShown,
      problem: expect.stringMatching(/\S\.$/),
    });
  });

  // Every case of the shape check (codeExerciseProblem in @classmoji/utils),
  // here by Mojishell's rules, for a stored exercise and for one a client sends.
  const many = Array.from({ length: 201 }, (_, i) => file(`f${i}.js`, ''));
  it.each([
    ['not JSON', '{', /not a JSON object/],
    ['another format', stored({ format: 'other' }), /format/],
    ['no language', stored({ language: undefined }), /language/],
    ['a blank language', stored({ language: ' ' }), /language/],
    ['no files', stored({ files: [] }), /at least one file/],
    ['a file with no text', stored({ files: [{ path: 'a' }] }), /content/],
    ['too many files', stored({ files: many, entry: 'f0.js' }), /at most 200 files/],
    ['too much text', stored({ files: [file('index.js', 'a'.repeat(1024 * 1024))] }), /1 M/],
  ])('refuses %s, as stored and as sent', (_name, json, message) => {
    expect(codeExerciseFault(json)?.problem).toMatch(message);
    expect(() => prepareCodeExercise(json)).toThrow(message);
  });

  const notes = [{ path: 'notes.txt', content: 'hi', role: 'starter' }];
  const tables = [{ path: 'data.sql', content: 'CREATE TABLE t(a);', role: 'read-only' }];
  it.each<[string, object, RegExp]>([
    ['web', { files: notes }, /web page needs a file named “index.html”, or a script/],
    ['web-ts', { files: notes }, /web page needs/],
    ['react', { files: notes }, /web page needs/],
    ['react-ts', { files: notes }, /web page needs/],
    ['javascript', { files: notes }, /JavaScript exercise needs a script/],
    ['python', { files: notes }, /Python exercise needs a \.py file/],
    ['sql', { files: notes }, /SQL exercise needs a \.sql file/],
    ['sql', { files: tables }, /SQL exercise needs a \.sql file/],
    ['sql', { entry: 'data.sql' }, /SQL exercise needs a \.sql file/],
    ['python', { files: [...notes, file('a.py')], entry: 'notes.txt' }, /needs a \.py file/],
  ])('refuses a %s exercise with nothing to run, sent or stored', (starter, change, message) => {
    expect(() => make({ starter, ...change })).toThrow(message);

    const whole: Partial<Stored> = { ...make({ starter }), ...change, tabOrder: undefined };
    if (!('entry' in change)) delete whole.entry;
    if (!whole.files?.some(({ path }) => path === whole.seed)) delete whole.seed;
    whole.files = whole.files?.map(one => ({ ...one, role: one.role ?? 'starter' }));
    expect(() => make(whole)).toThrow(message);
    const fault = codeExerciseFault(JSON.stringify(whole));
    expect(fault).toMatchObject({
      problem: expect.stringMatching(message),
      shown: 'This exercise has no file to run.',
      codeShown: true,
    });
  });

  it("starts the file Mojishell's runner would when none is named", () => {
    const runs = (language: string, ...names: string[]) =>
      make({ language, title: 'x', files: names.map(name => file(name)) });
    expect(runs('python', 'notes.txt', 'main.py').files).toHaveLength(2);
    expect(runs('sql', 'notes.txt', 'query.sql').files).toHaveLength(2);
    expect(runs('javascript', 'notes.txt', 'any.ts').files).toHaveLength(2);
    // It takes the first file there is, which is not Python here.
    expect(() => runs('python', 'notes.txt', 'other.py')).toThrow(/as the file that runs/);
  });

  it.each([
    [99, /^formatVersion must be 1; 99 is from a newer version of Mojishell\.$/],
    [0, /^formatVersion must be 1\.$/],
    ['1', /^formatVersion must be 1\.$/],
  ])('names formatVersion %s and the one to use', (formatVersion, message) => {
    expect(codeExerciseFault(stored({ formatVersion }))?.problem).toMatch(message);
    expect(() => make(stored({ formatVersion }))).toThrow(message);
  });

  it('fills in a missing format version when sent, and refuses it when stored', () => {
    const json = stored({ formatVersion: undefined });
    expect(codeExerciseFault(json)?.problem).toMatch(/formatVersion/);
    expect(make(json).formatVersion).toBe(1);
  });

  it('refuses an object when stored, and takes one when sent', () => {
    const exercise = JSON.parse(stored()) as Stored;
    expect(codeExerciseFault(exercise)?.problem).toMatch(/JSON text/);
    expect(make(exercise)).toEqual(exercise);
  });

  it("says what readers see in Mojishell's own words", () => {
    const vendor = path.resolve(import.meta.dirname, '../../../../../vendor/mojishell/packages');
    const messages = readFileSync(path.join(vendor, 'react/src/messages.ts'), 'utf8');
    expect(messages).toContain(CODE_EXERCISE_WORDS.invalid);
    expect(messages).toContain(CODE_EXERCISE_WORDS.newer);
    const runner = readFileSync(
      path.join(vendor, 'runner-host/src/bootstrap/runner-core.ts'),
      'utf8'
    );
    expect(runner).toContain(CODE_EXERCISE_WORDS.language('${environment.language}'));
  });
});

describe('codeExerciseForRender', () => {
  it('leaves an exercise that runs, and one that cannot be read, as they are', () => {
    for (const json of [stored(), '{', '']) expect(codeExerciseForRender(json)).toBe(json);
  });

  it('draws a broken one as readers see it', () => {
    const invalid = readCodeExercise(codeExerciseForRender(stored({ entry: 'nope.js' })));
    expect(invalid).toMatchObject({
      title: 'JavaScript program',
      notice: CODE_EXERCISE_WORDS.invalid,
      files: [],
    });
    const newer = readCodeExercise(codeExerciseForRender(stored({ formatVersion: 99 })));
    expect(newer?.notice).toBe(CODE_EXERCISE_WORDS.newer);
    expect(newer?.files).toHaveLength(1);
    // files that are no list: still the title and the notice.
    expect(readCodeExercise(codeExerciseForRender(stored({ files: {} })))?.notice).toBe(
      CODE_EXERCISE_WORDS.invalid
    );
  });

  it('is applied to the exercises of a page, nested ones too, and nothing else', () => {
    const block = (exercise: string) => ({ id: 'e', type: 'codeExercise', props: { exercise } });
    const other = { id: 'p', type: 'paragraph', props: { exercise: stored({ entry: 'no' }) } };
    const nested = (exercise: string) => [other, { type: 'column', children: [block(exercise)] }];
    const broken = stored({ entry: 'nope.js' });
    expect(pageCodeExercisesForRender(nested(broken))).toEqual(
      nested(codeExerciseForRender(broken))
    );
    const fine = nested(stored());
    expect(pageCodeExercisesForRender(fine)).toEqual(fine);
  });
});

describe('codeExerciseWarnings', () => {
  it('names hidden files and fields that do nothing', () => {
    const json = prepareCodeExercise({
      ...make({ starter: 'python', title: 'T', files: [file('main.py')] }),
      files: [file('main.py'), { ...file('answers.py'), role: 'hidden' }],
      hiddenTests: ['secret'],
    });
    const warnings = codeExerciseWarnings(json);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/“T”: answers\.py .*every reader/);
    expect(warnings[1]).toMatch(/hiddenTests is not used here, so it does nothing/);
  });

  // In the format, for runs on a server: here every exercise runs in the browser.
  it('names a need for a server run', () => {
    const json = prepareCodeExercise({
      ...make({ starter: 'javascript', title: 'T' }),
      requires: ['server'],
    });
    expect(codeExerciseWarnings(json)).toEqual([
      expect.stringMatching(/requires is not used here, so it does nothing/),
    ]);
  });

  it.each(CODE_EXERCISE_STARTERS)('says nothing of the %s starter', starter => {
    expect(codeExerciseWarnings(prepareCodeExercise({ starter }))).toEqual([]);
  });
});

describe('pageCodeExercises', () => {
  it('finds nested blocks and ones with no exercise', () => {
    expect(
      pageCodeExercises([
        { id: 'a', type: 'codeExercise', props: { exercise: '{}' } },
        { id: 'b', type: 'column', children: [{ type: 'codeExercise' }] },
        { id: 'c', type: 'paragraph' },
      ])
    ).toEqual([
      { blockId: 'a', exercise: '{}' },
      { blockId: null, exercise: '' },
    ]);
  });
});

const block = (text: string, attrs = '') =>
  `<div class="sl-block" data-block-type="mojishell"${attrs} style="left: 1px;">` +
  '<div class="sl-block-content"><div class="mojishell-embed">' +
  `<script type="application/json" data-mojishell-exercise="">${text}</script>` +
  '</div></div></div>';
const none = new Set<string>();

describe('exercises in slide html', () => {
  it('are filled in, and written so that code cannot end the script', () => {
    const { html, exercises } = prepareSlideCodeExercises(
      `<h2>Hi</h2>${block('{"starter":"javascript","files":[{"path":"a.js","content":"\\u003c/script>"}]}')}`,
      none
    );
    expect(exercises).toHaveLength(1);
    expect(html).toContain('<h2>Hi</h2>');
    expect(html.match(/<\/script>/g)).toHaveLength(1);
    const [read] = slideCodeExercises(html);
    expect(JSON.parse(read)).toEqual(JSON.parse(exercises[0]));
    expect(JSON.parse(read).files[0].content).toBe('</script>');
  });

  it('are refused when the JSON was cut, with the way to write it', () => {
    const cut = block('{"starter":"javascript","files":[{"path":"a.js","content":"</script>"}]}');
    expect(() => prepareSlideCodeExercises(cut, none)).toThrow(/\\u003c.*block_add/);
    expect(() => prepareSlideCodeExercises(block('{not json'), none)).toThrow(/could not be read/);
  });

  it('are refused outside a block of their own', () => {
    const script = block(prepareCodeExercise({ starter: 'web' })).match(/<script.*script>/)![0];
    for (const html of [
      script,
      `<div class="mojishell-embed">${script}</div>`,
      block('{}').replace(/<script.*script>/, ''),
      `<div class="sl-block">${block(prepareCodeExercise({ starter: 'web' }))}</div>`,
    ]) {
      expect(() => prepareSlideCodeExercises(html, none), html.slice(0, 80)).toThrow(/block_add/);
    }
  });

  it('that the deck holds already are left alone, broken ones too', () => {
    const broken = stored({ entry: 'nope.js' });
    const html = `<p>Changed</p>${block(broken)}`;
    expect(prepareSlideCodeExercises(html, new Set([broken]))).toEqual({ html, exercises: [] });
    expect(() => prepareSlideCodeExercises(html, none)).toThrow(/nope\.js/);
  });

  it('are found however the markup is written', () => {
    const respelled = (text: string) =>
      block(text)
        .replace('"mojishell"', '"&#109;ojishell"')
        .replace('"mojishell-embed"', '"&#x6d;ojishell-embed"')
        .replace('data-mojishell-exercise', 'DATA-MOJISHELL-EXERCISE');
    const raw = respelled(
      '{"title":"Raw","language":"python","files":[{"path":"a.py","content":"1"}]}'
    );
    expect(slideCodeExercises(raw)).toHaveLength(1);
    const { html, exercises } = prepareSlideCodeExercises(raw, none);
    expect(exercises).toHaveLength(1);
    expect(slideCodeExercises(html)).toEqual(exercises);
    expect(() => prepareSlideCodeExercises(respelled('nope'), none)).toThrow(/could not be read/);
    expect(() => prepareSlideCodeExercises(respelled('{"language":"python"}'), none)).toThrow();
    const empty = '<div class="sl-block" data-block-type="&#109;ojishell"></div>';
    expect(slideCodeExercises(empty)).toEqual(['']);
  });

  it('leave a slide without one byte for byte', () => {
    expect(prepareSlideCodeExercises('<p>a &lt; b', none).html).toBe('<p>a &lt; b');
  });

  it('are drawn broken in a render', () => {
    const html = block(stored({ entry: 'nope.js' }).replace(/</g, '\\u003c'));
    expect(slideCodeExercisesForRender(html)).toContain(CODE_EXERCISE_WORDS.invalid);
    const fine = block(stored().replace(/</g, '\\u003c'));
    expect(slideCodeExercisesForRender(fine)).toBe(fine);
  });
});

describe('newCodeExerciseFault', () => {
  const broken = stored({ entry: 'nope.js' });

  it('is only about what the document did not hold', async () => {
    expect(await newCodeExerciseFault([broken], async () => [])).toMatch(/nope\.js/);
    expect(await newCodeExerciseFault([broken], async () => [broken])).toBeNull();
  });

  it('names the exercise by its place and title', async () => {
    const titled = stored({ entry: 'nope.js', title: 'Loops' });
    expect(await newCodeExerciseFault([stored(), titled], async () => [])).toMatch(
      /^Code exercise 2 in this save, “Loops”, is not valid, so nothing was saved\. .*nope\.js/
    );
    for (const nameless of ['{not json', stored({ entry: 'nope.js', title: ' ' })]) {
      expect(await newCodeExerciseFault([nameless], async () => [])).toMatch(
        /^Code exercise 1 in this save is not valid/
      );
    }
  });

  it('does not ask what is stored when nothing is wrong', async () => {
    const held = vi.fn(async () => []);
    expect(await newCodeExerciseFault([stored(), ''], held)).toBeNull();
    expect(held).not.toHaveBeenCalled();
  });
});
