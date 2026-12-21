/**
 * The small pages a launch inside the LMS page's frame is answered with,
 * instead of a redirect, where a frame needs one:
 *
 *  - `storagePutPage` (the login): stores the signed login state in the
 *    platform's storage (`lti.put_data`, the LTI platform storage messages),
 *    then goes on to the platform's auth URL. The state cookie is set as well,
 *    so a refused or unanswered message still leaves the cookie path.
 *  - `storageGetPage` (the launch, when no state cookie came back): reads the
 *    login state from the platform's storage (`lti.get_data`) and posts the
 *    launch again with it, from this page (`lti_storage_state`), which the
 *    launch takes only from a same-origin post.
 *  - `frameCheckPage`: a launch step that has just set a partitioned cookie
 *    posts a check of it to `/lti/frame-check`, which goes on, or answers
 *    `openTabPage` when the cookie did not come back (a browser that keeps
 *    no cookie of this site inside the LMS's frame).
 *  - `openTabPage`: a launch that needs a screen a frame may not show (a
 *    sign-in, bind, "Continue as", linking, deep linking) offers "Open in a
 *    new tab", a form post of a single-use handoff to `/lti/resume`, never a
 *    URL carrying it; for deep linking, also "Finish", which posts the picks
 *    back from inside the frame.
 *  - `deepLinkResponsePage`: the signed deep linking response, posted to the
 *    request's own return URL; `noticePage`: a refusal's notice.
 *  - `confirmPage`: "Continue as …?" for a launch whose login was taken
 *    unconfirmed, top level only (never framed).
 *
 * Every page here, and the LTI embed card, is built by `framedPage`.
 *
 * The storage messages go to the frame `lti_storage_target` names (or the
 * parent for `_parent`), addressed to the platform's OIDC auth origin, never
 * `*`. A reply counts only from that frame, from that origin, with the
 * request's subject + `.response`, its `message_id` and key, and no `error`
 * (`STORAGE_REPLY_JS`). The data a page carries sits in a JSON script block
 * (every `<` escaped); its scripts are fixed text, allowed by hash.
 */

import { createHash } from 'node:crypto';
import { frameAncestorsDirective } from '@classmoji/utils/lti-frame';
import { ltiNotice } from '@classmoji/utils/lti-notices';

/**
 * `lti_storage_target`: `_parent` or a plain frame name (no other `_` keyword).
 * Anything else uses cookies only.
 */
export const STORAGE_TARGET_RE = /^(?:_parent|[A-Za-z0-9-][A-Za-z0-9_-]{0,63})$/;

/** The platform storage key of a login state (one key per state, cleared once read). */
export const storageKey = (state: string) => `classmoji_state_${state}`;

/** The longest storage value a launch takes (the platform's own limit per tool). */
export const STORAGE_VALUE_MAX = 4096;

/**
 * Reads one storage reply: null when it is not the reply to this request
 * (another frame, another origin, subject or message id), `{ ok: false }`
 * for this request's refusal (an `error`, another key, no usable value), else
 * `{ ok: true, value }`. Plain JavaScript: the page runs it as it is.
 */
export const STORAGE_REPLY_JS = `function storageReply(data, origin, fromFrame, expected) {
  if (!fromFrame || origin !== expected.origin) return null;
  if (!data || typeof data !== 'object') return null;
  if (data.subject !== expected.subject || data.message_id !== expected.id) return null;
  if (data.error) return { ok: false };
  if (data.key !== expected.key) return { ok: false };
  if (typeof data.value !== 'string' || data.value.length === 0 || data.value.length > ${STORAGE_VALUE_MAX}) {
    return { ok: false };
  }
  return { ok: true, value: data.value };
}`;

/** The storage pages' script: one put or get, then on to the next step. */
export const STORAGE_SCRIPT = `${STORAGE_REPLY_JS}
(function () {
  var data = JSON.parse(document.getElementById('lti-data').textContent);
  function show(id) {
    var working = document.getElementById('working');
    if (working) working.hidden = true;
    var el = document.getElementById(id);
    if (el) el.hidden = false;
  }
  function newId() {
    var bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.prototype.map.call(bytes, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  var frame = null;
  try {
    var parentWindow = window.parent !== window ? window.parent : null;
    if (parentWindow) frame = data.target === '_parent' ? parentWindow : parentWindow.frames[data.target];
  } catch (e) {
    frame = null;
  }
  function finish(value) {
    if (data.op === 'put') {
      window.location.replace(data.next);
      return;
    }
    if (typeof value !== 'string') {
      show('failed');
      return;
    }
    try {
      frame.postMessage({ subject: 'lti.put_data', key: data.key, message_id: newId() }, data.origin);
    } catch (e) {}
    var form = document.getElementById('launch');
    form.elements.lti_storage_state.value = value;
    form.submit();
  }
  if (!frame) {
    finish(null);
    return;
  }
  var id = newId();
  var done = false;
  var expected = { origin: data.origin, subject: 'lti.' + data.op + '_data.response', id: id, key: data.key };
  window.addEventListener('message', function (event) {
    if (done) return;
    var reply = storageReply(event.data, event.origin, event.source === frame, expected);
    if (!reply) return;
    done = true;
    finish(reply.ok ? reply.value : null);
  });
  var message = { subject: 'lti.' + data.op + '_data', key: data.key, message_id: id };
  if (data.op === 'put') message.value = data.value;
  try {
    frame.postMessage(message, data.origin);
  } catch (e) {
    done = true;
    finish(null);
    return;
  }
  setTimeout(function () {
    if (done) return;
    done = true;
    finish(null);
  }, 4000);
})();`;

const sha256 = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;

const STYLE = `
  :root { color-scheme: light dark; }
  html, body { margin: 0; }
  body {
    font: 15px/1.5 'Mona Sans', system-ui, -apple-system, sans-serif;
    color: #24292f; background: #fff;
    display: flex; justify-content: center; padding: 32px 16px;
  }
  main { max-width: 360px; text-align: center; }
  button {
    font: inherit; font-weight: 600; padding: 9px 22px; border: 0; border-radius: 8px;
    background: #1f6feb; color: #fff; cursor: pointer;
  }
  button:hover { background: #1a5fd0; }
  button:focus-visible { outline: 2px solid #1f6feb; outline-offset: 2px; }
  button.secondary { background: transparent; color: inherit; box-shadow: inset 0 0 0 1px #d0d7de; }
  button.secondary:hover { background: #f3f4f6; }
  .actions { display: flex; flex-direction: column; gap: 8px; margin-top: 20px; }
  .name {
    display: inline-block; max-width: 100%; box-sizing: border-box; overflow-wrap: anywhere;
    padding: 0 8px; border-radius: 6px; font-weight: 700;
    background: #eff1f3; box-shadow: inset 0 0 0 1px #d0d7de;
  }
  p { margin: 12px 0 0; font-size: 13px; color: #57606a; }
  p.title { margin: 0; font-size: 15px; font-weight: 600; color: inherit; }
  a { color: inherit; text-decoration: underline; }
  label { display: block; }
  input {
    font: inherit; box-sizing: border-box; width: 100%; margin-top: 6px; padding: 7px 10px;
    border: 1px solid #d0d7de; border-radius: 8px; background: #fff; color: #24292f;
  }
  input:focus-visible { outline: 2px solid #1f6feb; outline-offset: 1px; }
  code {
    font: 600 0.95em ui-monospace, SFMono-Regular, Menlo, monospace;
    padding: 1px 5px; border-radius: 4px; background: #eff1f3; color: #24292f;
  }
  @media (prefers-color-scheme: dark) {
    code { background: #262c36; color: #e6edf3; }
    input { background: #0d1117; border-color: #30363d; color: #e6edf3; }
    input:focus-visible { outline-color: #388bfd; }
    body { color: #e6edf3; background: #0d1117; }
    button:focus-visible { outline-color: #388bfd; }
    button.secondary { box-shadow: inset 0 0 0 1px #30363d; }
    button.secondary:hover { background: #161b22; }
    .name { background: #262c36; box-shadow: inset 0 0 0 1px #30363d; }
    p { color: #8b949e; }
  }
`;

export const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);

/** JSON for a `<script type="application/json">` block: no `<` can close it. */
const jsonBlock = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');

/**
 * A small page of fixed markup for the LMS's frame or a launch step: its
 * script and style allowed by hash and nothing else loaded, framed only where
 * `frameSources` allow (`'none'`, with `X-Frame-Options: DENY`, when there are
 * none), never cached or indexed. `head` adds fixed markup to the head (a
 * refresh), `referrerPolicy` replaces `same-origin`.
 */
export function framedPage(
  body: string,
  {
    frameSources,
    script,
    formAction = "'self'",
    head = '',
    referrerPolicy = 'same-origin',
  }: {
    frameSources: readonly string[];
    script?: string;
    formAction?: string;
    head?: string;
    referrerPolicy?: string;
  }
): Response {
  const csp = [
    "default-src 'none'",
    `script-src ${script ? sha256(script) : "'none'"}`,
    `style-src ${sha256(STYLE)}`,
    `form-action ${formAction}`,
    "base-uri 'none'",
    frameAncestorsDirective(frameSources),
  ].join('; ');
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">${head}
<title>Classmoji</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>${script ? `\n<script>${script}</script>` : ''}
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': csp,
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex',
      // `same-origin`, not `no-referrer`: the page's own posts keep their Origin.
      'Referrer-Policy': referrerPolicy,
      ...(frameSources.length === 0 ? { 'X-Frame-Options': 'DENY' } : {}),
    },
  });
}

/**
 * The referrer policy of a page that opens a new tab. Safari gives a tab the
 * policy of the page that opened it, for every page later loaded there that
 * sends none of its own (Coursera's pages; Canvas's send their own), and
 * under `no-referrer` or `same-origin` Coursera's launch form there posts
 * with `Origin: null`. This one sends another site our host alone, never a
 * path or query.
 */
export const TAB_OPENER_REFERRER_POLICY = 'strict-origin-when-cross-origin';

/** The platform storage's address: its OIDC auth URL's origin (https only), or null. */
export function storageOrigin(authUrl: string): string | null {
  try {
    const url = new URL(authUrl);
    return url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

/** The login, framed: store the signed state in the platform's storage, then go to `next`. */
export function storagePutPage(input: {
  target: string;
  origin: string;
  state: string;
  value: string;
  next: string;
  frameSources: readonly string[];
}): Response {
  const data = {
    op: 'put',
    target: input.target,
    origin: input.origin,
    key: storageKey(input.state),
    value: input.value,
    next: input.next,
  };
  return framedPage(
    `<p id="working">Opening Classmoji…</p>
<script type="application/json" id="lti-data">${jsonBlock(data)}</script>`,
    { frameSources: input.frameSources, script: STORAGE_SCRIPT }
  );
}

/** The launch, framed, with no state cookie: read the state from the platform's storage, then post again. */
export function storageGetPage(input: {
  target: string;
  origin: string;
  state: string;
  idToken: string;
  frameSources: readonly string[];
}): Response {
  const data = {
    op: 'get',
    target: input.target,
    origin: input.origin,
    key: storageKey(input.state),
  };
  return framedPage(
    `<p id="working">Opening Classmoji…</p>
<div id="failed" hidden><p>Your LMS didn't confirm this launch. Open it again from your LMS.</p></div>
<form id="launch" method="post" action="/lti/launch" hidden>
<input type="hidden" name="id_token" value="${escapeHtml(input.idToken)}">
<input type="hidden" name="state" value="${escapeHtml(input.state)}">
<input type="hidden" name="lti_storage_target" value="${escapeHtml(input.target)}">
<input type="hidden" name="lti_storage_state" value="">
</form>
<script type="application/json" id="lti-data">${jsonBlock(data)}</script>`,
    { frameSources: input.frameSources, script: STORAGE_SCRIPT }
  );
}

/** Where a launch inside the LMS page's frame checks its cookie came back (the webapp's `/lti/frame-check`). */
export const LTI_FRAME_CHECK_PATH = '/lti/frame-check';

/** The frame check page's script: it posts itself. */
export const FRAME_CHECK_SCRIPT = `document.getElementById('frame-check').submit();`;

/**
 * A launch's step inside the LMS page's frame that has just set a
 * partitioned cookie (the ticket, or the frame session): a form of the single-use
 * check (`<id>.<binding>`, in the body only) posted to `/lti/frame-check` by
 * itself, the next request of the frame, which reads whether the cookie came
 * back (`handleLtiFrameCheck`). A button only where scripts do not run.
 * `formAction` is the page's `form-action` (`frameCheckFormAction`).
 */
export function frameCheckPage({
  check,
  frame,
  frameSources,
  formAction = "'self'",
}: {
  check: string;
  /** The launch's signed frame claims (`signFrameClaims`). */
  frame: string;
  frameSources: readonly string[];
  formAction?: string;
}): Response {
  return framedPage(
    `<form id="frame-check" method="post" action="${LTI_FRAME_CHECK_PATH}">
<input type="hidden" name="check" value="${escapeHtml(check)}">
<input type="hidden" name="frame" value="${escapeHtml(frame)}">
<p>Opening Classmoji…</p>
<noscript><p><button type="submit">Continue</button></p></noscript>
</form>`,
    { frameSources, script: FRAME_CHECK_SCRIPT, formAction }
  );
}

/** The path the new-tab handoff is posted to (the webapp's `/lti/resume`). */
export const LTI_RESUME_PATH = '/lti/resume';

/** Where the frame posts a deep linking request's finish (the webapp's `/lti/deep-link-finish`). */
export const LTI_DEEP_LINK_FINISH_PATH = '/lti/deep-link-finish';

/**
 * "Open in a new tab": a form post of the handoff (`<id>.<binding>`) to
 * `/lti/resume` in a new top-level tab, where the launch's cookies are first
 * party. The handoff is in the page body only, never in a URL.
 *
 * A deep linking request (`finish`, the frame's own state id) also gets
 * "Finish": once the items are picked in the tab, the frame posts its state
 * (bound to the frame's own ticket cookie) to `/lti/deep-link-finish`, which
 * answers the response form inside the frame, where the LMS reads it. The
 * form also carries the request's signed frame claims (`finishFrame`), so a
 * Finish whose state is gone is answered inside that frame too.
 */
export function openTabPage({
  handoff,
  frameSources,
  finish,
  finishFrame,
}: {
  handoff: string;
  frameSources: readonly string[];
  finish?: string;
  /** The request's signed frame claims (`signFrameClaims`), for Finish. */
  finishFrame?: string;
}): Response {
  const finishForm = finish
    ? `
<p>Pick what to add in the new tab, then come back here.</p>
<form method="post" action="${LTI_DEEP_LINK_FINISH_PATH}">
<input type="hidden" name="state" value="${escapeHtml(finish)}">${
        finishFrame
          ? `
<input type="hidden" name="frame" value="${escapeHtml(finishFrame)}">`
          : ''
      }
<p><button type="submit">Finish</button></p>
</form>`
    : `
<p>This step of Classmoji can't open inside your LMS. It opens in a new tab.</p>`;
  return framedPage(
    `<form method="post" action="${LTI_RESUME_PATH}" target="_blank" rel="noopener">
<input type="hidden" name="handoff" value="${escapeHtml(handoff)}">
<button type="submit">Open in a new tab</button>
</form>${finishForm}`,
    { frameSources, referrerPolicy: TAB_OPENER_REFERRER_POLICY }
  );
}

/**
 * A notice, framed where `frameSources` allow (a refusal inside the LMS's
 * frame): the notice screen's own words for `reason` (`ltiNotice`), or one
 * line of `text`.
 */
export function noticePage(
  notice: ({ reason: string } | { text: string }) & {
    frameSources: readonly string[];
  }
): Response {
  let body = `<p>${escapeHtml('text' in notice ? notice.text : '')}</p>`;
  if ('reason' in notice) {
    const { title, body: line } = ltiNotice(notice.reason);
    body = `<p class="title">${escapeHtml(title)}</p>\n<p>${escapeHtml(line)}</p>`;
  }
  return framedPage(body, { frameSources: notice.frameSources });
}

/** Where "Continue as …?" posts its answer (the webapp's `/lti/confirm`). */
export const LTI_CONFIRM_PATH = '/lti/confirm';

/**
 * "Continue as <name>?" for a launch whose login was taken unconfirmed
 * (`initiationOriginAsks`): the name the verified token gives
 * (`launchDisplayName`; null: no name), set apart from the page's own words in
 * a box of its own that isolates its direction (`<bdi>`), and the class it
 * opens (null: none named). One form posts `confirm` (the launch's state id,
 * in the body only) to `/lti/confirm` with the answer the button names. Never
 * framed; no script.
 */
export function confirmPage({
  confirm,
  name,
  className,
}: {
  confirm: string;
  name: string | null;
  className: string | null;
}): Response {
  const title = name
    ? `Continue as <bdi class="name">${escapeHtml(name)}</bdi>?`
    : 'Continue to Classmoji?';
  const opens = className
    ? `<p>This opens <strong>${escapeHtml(className)}</strong> from Coursera.</p>`
    : '<p>This opens Classmoji from Coursera.</p>';
  return framedPage(
    `<p class="title">${title}</p>
${opens}
<p>Continue only if you just opened it from Coursera yourself.</p>
<form method="post" action="${LTI_CONFIRM_PATH}">
<input type="hidden" name="confirm" value="${escapeHtml(confirm)}">
<div class="actions">
<button type="submit" name="answer" value="continue">Continue</button>
<button type="submit" name="answer" value="not_me" class="secondary">Not me</button>
</div>
</form>`,
    { frameSources: [] }
  );
}

/** The deep linking response form's script: it posts itself. */
export const DEEP_LINK_SUBMIT_SCRIPT = `document.getElementById('deep-link-response').submit();`;

/**
 * The referrer policy of the deep linking response page. Its form posts to
 * the LMS, another site, which `same-origin` would make a post with
 * `Origin: null`; this one sends the LMS our origin alone, never a path.
 */
export const LMS_POST_REFERRER_POLICY = 'strict-origin-when-cross-origin';

/**
 * The deep linking response: a form of the signed `JWT` posted to the
 * request's own return URL (the only place `form-action` allows), by itself,
 * with a button where scripts do not run. Both a top-level picker's answer
 * and the frame's Finish answer with it.
 */
export function deepLinkResponsePage({
  jwt,
  returnUrl,
  frameSources,
}: {
  jwt: string;
  returnUrl: string;
  frameSources: readonly string[];
}): Response {
  const target = new URL(returnUrl);
  return framedPage(
    `<form id="deep-link-response" method="post" action="${escapeHtml(target.toString())}">
<input type="hidden" name="JWT" value="${escapeHtml(jwt)}">
<button type="submit">Continue to your LMS</button>
</form>`,
    {
      frameSources,
      script: DEEP_LINK_SUBMIT_SCRIPT,
      formAction: target.origin,
      referrerPolicy: LMS_POST_REFERRER_POLICY,
    }
  );
}
