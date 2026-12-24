# @classmoji/content

A re-export shim. The implementation moved into
[`@classmoji/services`](../services/README.md) (`packages/services/src/content/`);
`src/index.ts` re-exports these names from it and contains nothing else:

- `ContentService` (writes to a classroom's content repository)
- `getContentUrl`, `getRawContentUrl`
- `validateFile`, `sanitizeFilename`, `MAX_FILE_SIZE`, `ALLOWED_EXTENSIONS`
- `getMimeType`, `isBinaryFile`, `isImageFile`

New code imports from `@classmoji/services`. The only remaining importer is
`apps/slides`; once it imports from services, this package can be deleted.

It has no tests of its own (`npm run test` finds none); the code is tested in
`packages/services`.
