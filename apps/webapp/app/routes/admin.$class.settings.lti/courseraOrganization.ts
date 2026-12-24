interface OnPlatform {
  platform: { kind: string };
}

/**
 * Whether Coursera is in play on the setup screen: a Coursera platform picked
 * in the form, an install of the owner's on one, or a course link of this
 * class. Only then does its rule (an organization per course) concern them.
 */
export const courseraInPlay = ({
  pickedKind,
  installs,
  courseLinks,
}: {
  pickedKind?: string;
  installs: readonly OnPlatform[];
  courseLinks: readonly OnPlatform[];
}): boolean =>
  pickedKind === 'coursera' ||
  [...installs, ...courseLinks].some(row => row.platform.kind === 'coursera');
