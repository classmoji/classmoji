/**
 * classmoji error relay (the browsers' Sentry tunnel): see `relay.ts` and
 * README.md.
 *
 * The entry module exports the handler and nothing else. workerd reads every
 * named export of it as an entrypoint, so a constant exported here fails at
 * startup ("not of type 'function or ExportedHandler'").
 */
import { relay } from './relay.ts';

export default relay;
