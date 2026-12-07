/**
 * How a `PageLink`/`SlideLink` row's position is read, everywhere a reader
 * picks the "first" linked page or deck for an assignment: an explicit pin
 * (`order: -1`, see `assignment.service`'s `pinInstructionsPage`) sorts
 * first; everything else sits at the column default `0` and ties break on
 * `created_at` (several links from one save share a `createMany` statement's
 * `now()`). The final `id` tiebreak carries no meaning of its own — it only
 * keeps an unpinned tie from reordering between reads.
 *
 * One export so every reader agrees: `module.service`'s `ASSIGNMENT_INCLUDE`,
 * `page.service`'s `findFirstLinkedByAssignmentIds`, `resourceLink.service`'s
 * `maintainInstructionsPin`, and `studentCoursework.service`'s
 * `linkedMaterials` all import this instead of their own copy.
 */
export const LINKED_RESOURCE_ORDER_BY = [
  { order: 'asc' as const },
  { created_at: 'asc' as const },
  { id: 'asc' as const },
];
