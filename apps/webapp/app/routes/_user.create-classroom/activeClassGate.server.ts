/**
 * The Free plan's one-active-class rule at classroom creation lives in
 * `@classmoji/services/classroom-create-gate`; the create action answers its
 * limit refusal with `limitPayload`.
 */
export {
  limitPayload,
  type ActiveClassLimitPayload,
  type CreateGate,
} from '@classmoji/services/classroom-create-gate';
