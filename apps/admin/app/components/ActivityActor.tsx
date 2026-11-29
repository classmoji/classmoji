import { Link } from 'react-router';

/**
 * Who an activity line is by: a person (a link to their page), "System · <source>"
 * for a row a scheduled job or a webhook wrote (no user), or "Someone" when the
 * row names no one.
 */
export const ActivityActor = ({
  actor,
  system,
}: {
  actor: { id: string; name: string | null } | null;
  system: string | null;
}) =>
  system ? (
    <b className="font-medium text-ink-0">
      System <span className="font-normal text-ink-4">· {system}</span>
    </b>
  ) : actor ? (
    <Link to={`/people/${actor.id}`} className="font-medium text-ink-0 hover:underline">
      {actor.name ?? 'Someone'}
    </Link>
  ) : (
    <b className="font-medium text-ink-0">Someone</b>
  );
