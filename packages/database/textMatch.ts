// Exact text matching that ignores letter case. Pure (no Prisma client), so
// tests that mock `@classmoji/database` can still import it from its subpath.

/**
 * A string filter matching `value` exactly, ignoring letter case: `Alice`
 * finds `alice`, and nothing else.
 *
 * Prisma runs `equals` with `mode: 'insensitive'` on Postgres as an ILIKE, so
 * `\`, `%` and `_` in the value are escaped here and match only themselves.
 * Use it for every case-insensitive `equals`; never pair an escaped value with
 * a plain `equals`, which would compare the backslashes too.
 */
export const equalsIgnoringCase = (value: string) => ({
  equals: value.replace(/[\\%_]/g, char => `\\${char}`),
  mode: 'insensitive' as const,
});
