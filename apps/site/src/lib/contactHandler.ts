// The contact form's server side, behind src/pages/api/contact.ts, which only
// passes in what differs by build (runtime, bindings, environment). No Astro or
// Cloudflare imports, so the tests run the whole route.
import {
  clientIp,
  limiterKey,
  overLimit,
  parseForm,
  readCappedBody,
  TURNSTILE_FIELD,
  turnstileKeys,
  verifyTurnstile,
  type ContactBindings,
  type MemoryLimiter,
  type Runtime,
} from './contactGuard';

const TO = 'hello@classmoji.io';
const FROM = 'Classmoji <hello@classmoji.io>';

const LIMITS = { name: 120, email: 254, school: 160, message: 5000 };
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface ContactContext {
  runtime: Runtime;
  /** RESEND_API_KEY, TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY. */
  env: Record<string, string | undefined>;
  memory: MemoryLimiter;
  bindings?: ContactBindings;
  clientAddress: () => string | undefined;
  fetch?: typeof fetch;
  log?: (...args: unknown[]) => void;
}

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!
  );

const field = (form: FormData, key: string) => String(form.get(key) ?? '').trim();

/**
 * JSON for the page's script; a redirect back for a plain form post without
 * JavaScript, where `code` picks the sentence the page shows.
 */
function reply(
  request: Request,
  status: number,
  body: { ok: boolean; error?: string },
  code = '1'
) {
  const wantsJson = request.headers.get('accept')?.includes('application/json');
  if (wantsJson) return Response.json(body, { status });
  const target = body.ok ? '/contact?sent=1#form' : `/contact?error=${code}#form`;
  return new Response(null, { status: 303, headers: { Location: target } });
}

/**
 * GET: what the (prebuilt) contact page needs to know at run time: the
 * Turnstile site key when the check is on, null when it is off. The site key
 * is public; the secret never leaves the server. Nothing is logged here (the
 * POST reports a half-set pair): this answers anyone, without a limit.
 */
export function contactConfig({ env }: Pick<ContactContext, 'env'>): Response {
  return Response.json(
    { turnstileSiteKey: turnstileKeys(env, () => {})?.siteKey ?? null },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}

/** POST: one message from the form. */
export async function handleContact(request: Request, context: ContactContext): Promise<Response> {
  const { runtime, env, memory, bindings, log = console.error } = context;
  const send = context.fetch ?? fetch;

  // Capped before parsing, on both runtimes (the Node adapter's bodySizeLimit
  // is the same size; Workers has no such limit of its own).
  const body = await readCappedBody(request).catch(() => null);
  if (body === 'too-large') {
    return reply(request, 413, { ok: false, error: 'That message is too long.' });
  }
  let form: FormData;
  try {
    if (!body) throw new Error('unreadable body');
    form = await parseForm(body, request.headers.get('content-type'));
  } catch {
    return reply(request, 400, { ok: false, error: 'Could not read the form.' });
  }

  // Honeypot: people never see this field, bots fill it in. Pretend it worked.
  if (field(form, 'website')) return reply(request, 200, { ok: true });

  const name = field(form, 'name');
  const email = field(form, 'email');
  const school = field(form, 'school');
  const message = field(form, 'message');

  if (!name || !email || !message) {
    return reply(request, 400, { ok: false, error: 'Fill in your name, email, and message.' });
  }
  if (!EMAIL.test(email)) {
    return reply(request, 400, { ok: false, error: 'Enter a valid email, like you@school.edu.' });
  }
  if (
    name.length > LIMITS.name ||
    email.length > LIMITS.email ||
    school.length > LIMITS.school ||
    message.length > LIMITS.message
  ) {
    return reply(request, 400, { ok: false, error: 'That message is too long.' });
  }

  // Turnstile (when its keys are set: turnstileKeys). A form with no token is
  // refused here, before it counts against anyone's limit.
  const turnstile = turnstileKeys(env, log);
  const token = field(form, TURNSTILE_FIELD);
  const refuseUnverified = () =>
    reply(
      request,
      400,
      {
        ok: false,
        error: `We could not confirm you are a person. Reload the page and try again, or email ${TO}.`,
      },
      'verify'
    );
  if (turnstile && !token) return refuseUnverified();

  const ip = clientIp(runtime, request.headers, context.clientAddress);
  const limited = await overLimit({ runtime, key: limiterKey(ip), memory, bindings, log });
  if (limited) {
    return reply(request, 429, {
      ok: false,
      error: `Too many messages. Try again later, or email ${TO}.`,
    });
  }

  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) {
    log('[contact] RESEND_API_KEY is not set; the message was not sent.');
    return reply(request, 503, {
      ok: false,
      error: `The form is not available right now. Email ${TO} instead.`,
    });
  }

  // After the limits, so a flood cannot make us call Cloudflare without end,
  // and before anything is sent. A token is good once: the page asks for a
  // new one after every attempt.
  if (turnstile) {
    const verdict = await verifyTurnstile({
      secretKey: turnstile.secretKey,
      token,
      ip,
      fetch: send,
      log,
    });
    if (verdict === 'unavailable') {
      return reply(
        request,
        503,
        { ok: false, error: `The form is not available right now. Email ${TO} instead.` },
        'unavailable'
      );
    }
    if (verdict !== 'ok') return refuseUnverified();
  }

  // The `contact-message` template in Resend (Contact — Message) carries the
  // layout and subject. Its variables are inserted as raw HTML, so everything a
  // visitor typed is escaped first; the message keeps its line breaks.
  const response = await send('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: FROM,
      to: [TO],
      reply_to: email,
      template: {
        id: 'contact-message',
        variables: {
          SENDER_NAME: escapeHtml(name),
          SENDER_EMAIL: escapeHtml(email),
          ...(school ? { SCHOOL: escapeHtml(school) } : {}),
          MESSAGE: escapeHtml(message).replace(/\r?\n/g, '<br />'),
        },
      },
    }),
  }).catch(() => null);

  if (!response?.ok) {
    log('[contact] Resend rejected the message:', response?.status, await response?.text());
    return reply(request, 502, {
      ok: false,
      error: `Could not send your message. Email ${TO} instead.`,
    });
  }

  return reply(request, 200, { ok: true });
}
