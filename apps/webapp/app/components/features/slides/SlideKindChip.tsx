import { Chip, type ChipHue } from '@classmoji/ui-components';

/**
 * The little chip a slide list draws in front of a title.
 *
 * A `Slide` is no longer always a reveal.js deck: it can be an uploaded
 * document students download (`kind: 'FILE'`) or an external URL they are
 * redirected to (`'LINK'`). Every row in a list of them therefore has to say
 * WHICH, because the actions beside it differ and so does what clicking the
 * title does — download a PDF, or leave for another site.
 *
 * `label` is whatever `slideKindLabel()` in `@classmoji/services` returned for
 * the row: `deck`, the file's extension (`pdf`/`pptx`/`ppt`/`key`), `file` for
 * anything else, or `link`. It is computed in the LOADER and passed down as a
 * plain string — importing the services barrel into component code would drag
 * Prisma and the deck parser into the client bundle.
 *
 * ## The colours
 *
 * This renders through the shared `Chip` component (`packages/ui-components`)
 * directly — a fixed, categorical label (content kind), bordered, Title Case,
 * reading the same 7-hue token set every other chip/pill in the app does. No
 * raw Tailwind tone map and no `!border-*` workaround like some other raw-chip
 * call site might need: `Chip` renders `.chip-<hue>` classes, which are
 * themselves unlayered rules in the same stylesheet as `.chip`
 * (`packages/ui-components/styles/components.css`), so there's no Tailwind-
 * utility-vs-unlayered-CSS specificity fight to work around here.
 */

/** deck → mint, pdf and the PowerPoint/Keynote family → amber, link → indigo. */
const KIND_HUES: Record<string, ChipHue> = {
  deck: 'mint',
  pdf: 'amber',
  pptx: 'amber',
  ppt: 'amber',
  key: 'amber',
  link: 'indigo',
};

// The chip's displayed text: Title Case for real words, the file extension's
// own conventional capitalization (not Title Case) for an acronym-like one.
const KIND_DISPLAY: Record<string, string> = {
  deck: 'Deck',
  pdf: 'PDF',
  pptx: 'PPTX',
  ppt: 'PPT',
  key: 'Key',
  file: 'File',
  link: 'Link',
};

interface SlideKindChipProps {
  /** `slideKindLabel(slide)` — deck | pdf | pptx | ppt | key | file | link. */
  label: string;
}

const SlideKindChip = ({ label }: SlideKindChipProps) => (
  // `neutral` is the fallback: an allowed extension we have no tone for reads
  // as a plain file rather than borrowing a colour that means something else.
  <Chip hue={KIND_HUES[label] ?? 'neutral'} className="shrink-0">
    {KIND_DISPLAY[label] ?? label}
  </Chip>
);

export default SlideKindChip;
