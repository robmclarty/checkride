/**
 * Findings module — one parser per tool output format, each returning the
 * findings it read with their baseline keys and declaring the stream it reads
 * (D28, D49). The baseline derives its fingerprints from these parsers, so the
 * two never drift apart. This barrel is the module's only public surface:
 * siblings import from `../findings/index.js`, never from a file inside it.
 */

export { contextOf } from './context.js';
export { placeless } from './key.js';
export { asFallow3 } from './parsers/fallow-4.js';
export type { FallowReport } from './parsers/fallow.js';
export { countedArrays, currentKey, deadLabel, parseFallowReport } from './parsers/fallow.js';
export { codeSpan } from './read.js';
export { baselineParserFor, parserFor } from './registry.js';
export { streamText } from './stream.js';
export type { CheckOutput, KeyedFinding, RunContext } from './types.js';
