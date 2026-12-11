/**
 * A form's screen lives in the separate pages app (a different origin), which
 * can't read this app's `~/constants/routes.ts` the way `navFrom` does — so
 * rather than a `from=<section>` code it has to look up, hand it the two
 * plain values it needs to render its own back-link directly: a label and an
 * absolute URL (this app's origin, since the pages app is cross-origin) to
 * send the visitor back to.
 */
export const withPagesBackLink = (formUrl: string, label: string, backTo: string): string =>
  `${formUrl}${formUrl.includes('?') ? '&' : '?'}fromLabel=${encodeURIComponent(label)}&fromUrl=${encodeURIComponent(backTo)}`;

/**
 * `formUrl` with its `fromLabel`/`fromUrl` replaced by `label`/`backTo` —
 * for a form link a shared service already baked with one entry point's back
 * link (the Assignments tab's own rows, reused on the dashboard) and shown
 * from a different one, where simply appending a second pair would leave the
 * old one in front (`URLSearchParams.get` reads the first match).
 */
export const retagPagesBackLink = (formUrl: string, label: string, backTo: string): string => {
  const url = new URL(formUrl);
  url.searchParams.set('fromLabel', label);
  url.searchParams.set('fromUrl', backTo);
  return url.toString();
};
