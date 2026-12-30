// Every block type in the page editor's schema, plus the combinations that can
// break a stylesheet: nested lists, toggles, colored and checkable headings,
// and steps that hold each kind of block.
export const text = (t: string, styles: Record<string, unknown> = {}) => ({
  type: 'text',
  text: t,
  styles,
});
let n = 0;
export const resetIds = () => {
  n = 0;
};
const id = () => 'm' + ++n;
export const b = (
  type: string,
  props: Record<string, unknown> = {},
  content?: unknown,
  children: unknown[] = []
) => ({
  id: id(),
  type,
  props,
  ...(content === undefined ? {} : { content }),
  children,
});
export const p = (t: string, children: unknown[] = []) => b('paragraph', {}, [text(t)], children);
export const h = (
  level: number,
  t: string,
  extra: Record<string, unknown> = {},
  children: unknown[] = []
) => b('heading', { level, ...extra }, [text(t)], children);
export const li = (
  type: string,
  t: string,
  children: unknown[] = [],
  props: Record<string, unknown> = {}
) => b(type, props, [text(t)], children);
export const code = (src: string) => b('codeBlock', { language: 'javascript' }, [text(src)]);
export const terminal = (src: string) => b('terminal', { code: src, title: 'Terminal' });
export const codeExercise = (src: string) =>
  b('codeExercise', {
    exercise: JSON.stringify({
      format: 'mojishell.exercise',
      formatVersion: 1,
      id: 'sample',
      revision: 1,
      title: 'Greet a friend',
      language: 'javascript',
      files: [{ path: 'main.js', content: src, role: 'starter' }],
      entry: 'main.js',
    }),
  });
export const callout = (t: string) => b('callout', { emoji: '💡' }, [text(t)]);
export const quote = (t: string) => b('quote', {}, [text(t)]);
export const image = () =>
  b('image', {
    name: 'sample.png',
    url: 'https://cdn.example.com/sample.png',
    caption: 'A caption',
    showPreview: true,
    previewWidth: 360,
  });
/**
 * A 3×3 table. By default its first row is a header row; `headerRows: 0` is
 * the table the slash menu inserts, `headerCols: 1` makes the first cell of
 * every row a header cell (`th`), and `coloredCell` gives the middle cell an
 * author background colour. Each cell reads `<label> R<row> C<col>`.
 */
export const table = ({
  label = 'T',
  headerRows = 1,
  headerCols = 0,
  coloredCell,
}: {
  label?: string;
  headerRows?: number;
  headerCols?: number;
  coloredCell?: string;
} = {}) => ({
  id: id(),
  type: 'table',
  props: {},
  children: [],
  content: {
    type: 'tableContent',
    columnWidths: [null, null, null],
    ...(headerRows ? { headerRows } : {}),
    ...(headerCols ? { headerCols } : {}),
    rows: [0, 1, 2].map(row => ({
      cells: [0, 1, 2].map(col => ({
        type: 'tableCell',
        props: {
          colspan: 1,
          ...(coloredCell && row === 1 && col === 1 ? { backgroundColor: coloredCell } : {}),
        },
        content: [text(`${label} R${row} C${col}`)],
      })),
    })),
  },
});
export const columns = (...cols: unknown[][]) =>
  b(
    'columnList',
    {},
    undefined,
    cols.map(c => b('column', { width: 1 }, undefined, c))
  );
export const locked = (title: string, children: unknown[]) =>
  b('lockedSection', { title }, undefined, children);

/** Every custom and default block, once, with its own heading. */
export function everyBlock(): unknown[] {
  resetIds();
  return [
    h(1, 'Heading 1'),
    h(2, 'Heading 2'),
    h(3, 'Heading 3'),
    h(4, 'Heading 4'),
    h(5, 'Heading 5'),
    h(6, 'Heading 6'),
    b('paragraph', {}, [
      text('Paragraph with '),
      text('bold', { bold: true }),
      text(', '),
      text('italic', { italic: true }),
      text(', '),
      text('strike', { strike: true }),
      text(', '),
      text('inline code', { code: true }),
      text(' and a '),
      { type: 'link', href: 'https://example.com', content: [text('link')] },
      text('.'),
    ]),
    h(2, 'Lists'),
    li('bulletListItem', 'Bullet one', [
      li('bulletListItem', 'Nested bullet', [li('bulletListItem', 'Third level')]),
    ]),
    li('bulletListItem', 'Bullet two'),
    li('numberedListItem', 'Numbered one', [
      li('numberedListItem', 'Nested numbered'),
      li('bulletListItem', 'Nested bullet under a number'),
    ]),
    li('numberedListItem', 'Numbered two'),
    li('checkListItem', 'Check item', [], { checked: false }),
    li('checkListItem', 'Checked item', [], { checked: true }),
    li('toggleListItem', 'Toggle list item (open below)', [p('Hidden child paragraph')]),
    h(2, 'Quote, divider, callout'),
    quote('A quote block.'),
    b('divider'),
    callout('A callout block with an emoji.'),
    h(2, 'Tables'),
    table({ label: 'Head' }),
    table({ label: 'Plain', headerRows: 0 }),
    table({ label: 'Side', headerRows: 0, headerCols: 1, coloredCell: 'red' }),
    h(2, 'Code and terminal'),
    code('const a = 1;\nconsole.log(a);'),
    terminal('npm install\nnpm run dev'),
    codeExercise('console.log("a line of code that is a good deal longer than a phone is wide");'),
    h(2, 'Media'),
    image(),
    b('video', { url: 'https://example.com/video.mp4', caption: 'A video' }),
    b('audio', { url: 'https://cdn.example.com/a.mp3', name: 'clip.mp3', caption: 'Audio' }),
    b('file', { name: 'notes.pdf', url: 'https://cdn.example.com/notes.pdf', caption: 'A file' }),
    b('embed', { url: 'https://example.com/embed', type: 'generic' }),
    h(2, 'Profile, nav grid, page link'),
    b('profile', {
      name: 'Ada Lovelace',
      title: 'Instructor',
      imageUrl: 'https://cdn.example.com/sample.png',
      links: '',
    }),
    b('navGrid', {
      columns: 2,
      entries: JSON.stringify([
        { kind: 'external', url: 'https://example.com/a', label: 'Link A' },
        { kind: 'external', url: 'https://example.com/b', label: 'Link B' },
      ]),
    }),
    b('pageLink', { pageId: 'nope', pageTitle: 'A linked page' }),
    h(2, 'Locked section'),
    locked('Solution', [p('Locked body paragraph.')]),
    h(2, 'Columns'),
    columns(
      [h(3, 'Left column'), li('bulletListItem', 'A bullet'), code('x = 1')],
      [h(3, 'Right column'), p('Right paragraph.'), callout('A callout in a column')]
    ),
    h(2, 'Heading variants'),
    h(2, 'Toggle heading H2', { isToggleable: true }, [p('Toggle heading child.')]),
    h(3, 'Toggle heading H3', { isToggleable: true }, [p('Another child.')]),
    h(2, 'Colored heading', { backgroundColor: 'blue' }),
    h(3, 'Checkable heading', { checkable: true }),
    p('Checkable section body.'),
    h(
      2,
      'Checkable colored toggle',
      { checkable: true, backgroundColor: 'green', isToggleable: true },
      [p('Child.')]
    ),
  ];
}
