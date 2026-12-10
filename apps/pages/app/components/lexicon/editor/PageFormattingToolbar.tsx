import {
  FormattingToolbar,
  getFormattingToolbarItems,
  useBlockNoteEditor,
  useComponentsContext,
  useEditorState,
  type FormattingToolbarProps,
} from '@blocknote/react';
import { formatKeyboardShortcut } from '@blocknote/core';

import { BookIcon } from '../TermCard.tsx';
import { useLexiconEditor } from './lexiconEditorContext.ts';
import { DEFINE_SHORTCUT, selectionForDefine } from './termMarks.ts';

/**
 * Define: marks the selected text as one of the class's terms (the panel is
 * `DefinePanel`). Shown to an editor who may define terms, for text selected
 * in one block that is not a code block.
 */
export function DefineButton() {
  const lexicon = useLexiconEditor();
  const editor = useBlockNoteEditor();
  const Components = useComponentsContext();
  const show = useEditorState({
    editor,
    selector: ({ editor: current }) =>
      current.isEditable && selectionForDefine(current.prosemirrorState) !== null,
  });
  if (!Components || !lexicon?.canDefine || !show) return null;
  return (
    <Components.FormattingToolbar.Button
      className="bn-button lx-define-button"
      label="Define"
      mainTooltip="Define this as a class term"
      secondaryTooltip={formatKeyboardShortcut(DEFINE_SHORTCUT)}
      icon={<BookIcon size={15} />}
      onClick={() => lexicon.open({ kind: 'define' })}
    >
      Define
    </Components.FormattingToolbar.Button>
  );
}

/**
 * BlockNote's formatting toolbar with Define at the end. A component of its
 * own, handed to the controller by reference: one written inline in the
 * editor's render is a new type on every render, and the live editor
 * re-renders as a click on the toolbar blurs it (see `PageEditor`).
 */
export function PageFormattingToolbar(props: FormattingToolbarProps) {
  return (
    <FormattingToolbar {...props}>
      {getFormattingToolbarItems(props.blockTypeSelectItems)}
      <DefineButton key="lexiconDefineButton" />
    </FormattingToolbar>
  );
}
