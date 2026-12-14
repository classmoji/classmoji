import {
  IconFlask,
  IconPresentation,
  IconUsers,
} from '@tabler/icons-react';
import type { PillHue } from '@classmoji/ui-components';

/**
 * Lecture reads Indigo like every other informational/scheduled badge; Lab
 * and Section are Teal's one real use outside `EventChip`'s month view (same
 * meaning, same hue). Shared by `DaybookSpine`'s meeting cards and
 * `WeeklyCalendarCard`'s week-strip icon so a Lab day looks the same in both
 * places.
 */
export const MEETING_META: Record<string, { hue: PillHue; icon: typeof IconPresentation }> = {
  LECTURE: { hue: 'indigo', icon: IconPresentation },
  LAB: { hue: 'teal', icon: IconFlask },
  SECTION: { hue: 'teal', icon: IconUsers },
};
