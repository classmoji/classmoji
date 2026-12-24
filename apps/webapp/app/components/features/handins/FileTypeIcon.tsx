import {
  IconFile,
  IconFileCode,
  IconFileMusic,
  IconFileText,
  IconFileTypeCsv,
  IconFileTypeDoc,
  IconFileTypePdf,
  IconFileTypePpt,
  IconFileTypeXls,
  IconFileZip,
  IconMovie,
  IconNotebook,
  IconPhoto,
  type Icon,
} from '@tabler/icons-react';

import { extensionOf, languageFor, previewKind } from './filePreview';

const has = (list: string, ext: string) => list.split(' ').includes(ext);

/** The icon and colour a file name is drawn with: by its extension only. */
const iconFor = (name: string): [Icon, string] => {
  const ext = extensionOf(name);
  const kind = previewKind(name);
  if (kind === 'pdf') return [IconFileTypePdf, 'text-rose-ink'];
  if (kind === 'zip' || has('tar gz tgz bz2 xz 7z rar', ext))
    return [IconFileZip, 'text-honey-ink'];
  if (kind === 'image' || has('svg heic tiff tif ico psd', ext))
    return [IconPhoto, 'text-orchid-ink'];
  if (kind === 'notebook') return [IconNotebook, 'text-amber-ink'];
  if (has('doc docx odt rtf pages', ext)) return [IconFileTypeDoc, 'text-indigo-ink'];
  if (has('ppt pptx odp key', ext)) return [IconFileTypePpt, 'text-amber-ink'];
  if (has('xls xlsx ods numbers', ext)) return [IconFileTypeXls, 'text-mint-ink'];
  if (has('csv tsv', ext)) return [IconFileTypeCsv, 'text-mint-ink'];
  if (has('mp4 mov avi mkv webm wmv', ext)) return [IconMovie, 'text-orchid-ink'];
  if (has('mp3 wav ogg m4a flac aac', ext)) return [IconFileMusic, 'text-orchid-ink'];
  if (has('md markdown txt log', ext)) return [IconFileText, 'text-ink-3'];
  if (languageFor(name)) return [IconFileCode, 'text-indigo-ink'];
  return [IconFile, 'text-ink-3'];
};

/** A submitted file's icon, by its type: PDF, zip, code, image, notebook, Office, media. */
const FileTypeIcon = ({ name, size = 18 }: { name: string; size?: number }) => {
  const [Glyph, colour] = iconFor(name);
  return <Glyph size={size} className={`${colour} shrink-0`} aria-hidden />;
};

export default FileTypeIcon;
