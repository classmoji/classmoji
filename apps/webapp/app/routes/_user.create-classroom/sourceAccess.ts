/**
 * Who may import FROM a classroom, and what they may carry out of it: the rule
 * lives in `@classmoji/services/import-source-access` (owners and teachers may
 * import; only owners may copy the API keys).
 */
export {
  API_KEYS_STRIPPED_WARNING,
  resolveSourceAccess,
  SOURCE_ROLES,
  type SourceAccess,
  type SourceRole,
} from '@classmoji/services/import-source-access';
