/**
 * A carried Prisma fix, for Workers builds only: decode the generated
 * client's parameter schema once per isolate instead of once per client.
 *
 * On Workers every request that uses the database builds its own Prisma
 * client, and each construction decodes the schema's ~730 KB parameter graph
 * (`ParamGraph.deserialize`): about 12 ms of CPU and 7 MB of heap per request.
 * prisma/prisma#30687 ("perf(param-graph): reuse decoded schemas across client
 * instances") caches the decoded graph in a WeakMap keyed by the serialized
 * schema object, which the generated client passes unchanged to every
 * construction. Prisma 7.10.1 does not have it, so `classmojiWorkerSwaps`
 * (./vite.ts) rewrites that one function in the runtime the Workers client
 * imports, as the Worker bundle is built. Fly/Node builds, tests and the
 * installed package are untouched.
 *
 * The rewrite refuses to guess: a Workers build fails if the installed
 * @prisma/client is not PATCHED_PRISMA_VERSION, if the function is not found
 * exactly once, or if no runtime file was patched at all. When Prisma is
 * bumped to 7.11.0 or later (the first release line with prisma/prisma#30687),
 * delete this file, its test and its hooks in ./vite.ts; for any other
 * version, re-derive the pattern below against the new runtime and move the
 * version.
 */

/** The @prisma/client release the rewrite below was written against. */
export const PATCHED_PRISMA_VERSION = '7.10.1';

/** The runtime the `workerd` generated client imports (`@prisma/client/runtime/wasm-compiler-edge`). */
export const PRISMA_RUNTIME_FILE =
  /[\\/]node_modules[\\/]@prisma[\\/]client[\\/]runtime[\\/]wasm-compiler-edge\.m?js$/;

/** Private name of the cache the rewrite adds to the class (findable in a built bundle). */
export const DECODED_GRAPHS_FIELD = '#classmojiDecodedGraphs';

const ID = '[A-Za-z_$][\\w$]*';

/**
 * `static deserialize(e,r){let n=xu(e);return new t(n,r)}` in 7.10.1's
 * minified runtime, whatever the minifier named things: the serialized
 * schema (1), the enum lookup (2), the decoded data (3), the decoder (4) and
 * the class's own name (5).
 */
const DESERIALIZE = new RegExp(
  `static deserialize\\((${ID}),(${ID})\\)\\{let (${ID})=(${ID})\\(\\1\\);return new (${ID})\\(\\3,\\2\\)\\}`,
  'g'
);

const RERUN =
  'If the installed @prisma/client is 7.11.0 or later, it has the fix (prisma/prisma#30687): ' +
  'delete packages/workers/src/prismaDecodeOnce.ts, its test and its hooks in ' +
  'packages/workers/src/vite.ts. Otherwise re-derive the rewrite there for the installed version.';

/**
 * The runtime source with `ParamGraph.deserialize` caching what it decodes,
 * as upstream does. Throws unless the function appears exactly once.
 */
export function patchParamGraphDeserialize(code: string, file = 'the Prisma runtime'): string {
  const matches = [...code.matchAll(DESERIALIZE)];
  if (matches.length !== 1) {
    throw new Error(
      `[workers] Prisma decode-once patch: expected ParamGraph.deserialize exactly once in ${file}, ` +
        `found ${matches.length}. ${RERUN}`
    );
  }
  const [found, serialized, enumLookup, data, decode, self] = matches[0];
  const cache = `${self}.${DECODED_GRAPHS_FIELD}`;
  // A failed decode stores nothing, so the next construction tries again.
  const replacement =
    `static ${DECODED_GRAPHS_FIELD}=new WeakMap;` +
    `static deserialize(${serialized},${enumLookup}){let ${data}=${cache}.get(${serialized});` +
    `if(${data}===void 0){${data}=${decode}(${serialized});${cache}.set(${serialized},${data})}` +
    `return new ${self}(${data},${enumLookup})}`;
  return code.replace(found, () => replacement);
}

/** Throws unless `version` is the release the rewrite was written for. */
export function assertPatchedPrismaVersion(version: unknown, file = 'the Prisma runtime'): void {
  if (version !== PATCHED_PRISMA_VERSION) {
    throw new Error(
      `[workers] Prisma decode-once patch: written for @prisma/client ${PATCHED_PRISMA_VERSION}, ` +
        `but ${file} belongs to ${String(version)}. ${RERUN}`
    );
  }
}

/** The message a Workers build fails with when no runtime file was rewritten. */
export const NOT_APPLIED_MESSAGE =
  '[workers] Prisma decode-once patch: the Worker bundle never loaded ' +
  '@prisma/client/runtime/wasm-compiler-edge, so nothing was patched (did the generated ' +
  `Workers client change runtime?). ${RERUN}`;
