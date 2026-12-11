import { Pill } from '@classmoji/ui-components';
import type { FeedbackStatus } from '@classmoji/database/client';
import { STATUS_META } from './feedback';

/** A status as a pill with its emoji: ◌ Planned, ✓ Fixed… */
export function StatusLabel({ status }: { status: FeedbackStatus }) {
  const meta = STATUS_META[status];
  return (
    <Pill hue={meta.hue}>
      <span aria-hidden>{meta.glyph}</span>
      {meta.label}
    </Pill>
  );
}
