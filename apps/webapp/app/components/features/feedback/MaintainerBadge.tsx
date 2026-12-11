import { Pill } from '@classmoji/ui-components';

/** Marks a post or comment written by a Classmoji maintainer. Orchid — the
 * same "Pro"/"Maintainer" marker as ProPill and the admin "Pro" chip. */
export function MaintainerBadge() {
  return <Pill hue="orchid">Maintainer</Pill>;
}
