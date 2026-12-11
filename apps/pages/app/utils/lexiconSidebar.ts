/**
 * The pinned "Lexicon" row at the top of the pages sidebar: shown to the
 * accepted teaching team always (they add the terms), and to any other
 * member once the class has a term. Never to a non-member.
 */
export interface LexiconSidebarRow {
  termCount: number;
}

export function lexiconSidebarRow({
  viewer,
  termCount,
}: {
  viewer: { canRead: boolean; canWrite: boolean };
  termCount: number;
}): LexiconSidebarRow | null {
  if (!viewer.canRead) return null;
  if (!viewer.canWrite && termCount === 0) return null;
  return { termCount };
}
