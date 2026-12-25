// @vitest-environment jsdom
/**
 * The LTI "Classmoji accounts" screens: the link screen (routes/lti.link),
 * the Join screen (routes/lti.join), the bind screen's mode choice
 * (routes/lti.bind) and the new notices (routes/lti.notice).
 *
 * Link screen:
 *   - the step it shows, from the loader's view and what the page did since;
 *   - the loader: no live state for this browser → the expired notice; it
 *     returns what the screen shows (never the state, claims or user id), the
 *     refusal as its message, and a failed provider sign-in without its code;
 *   - send → code → verify → confirm, following only a path on this site;
 *   - every refusal ends the screen with its message, a fresh-start line
 *     where opening the class again helps, and no controls;
 *   - View as gets its notice; the create form is filled with the LMS
 *     address the loader gives, and is not offered in a closed class;
 *   - sign-in and sign-up name this screen as `callbackURL`;
 *   - the create path: sign-up → send → one verify that answers where to go;
 *     "Use a different address" shows the sign-up form again, and "I already
 *     have an account" the sign-in options;
 *   - whose LMS login it is, when the server says to ask: both accounts and
 *     the email to type on "Link these accounts?", posted with the confirm on
 *     the sign-in path and before the sign-up on the create path; nothing of
 *     it when there is nothing to ask.
 * Join screen: each choice posts once and follows the answer's path.
 * Bind screen: a class offering both modes asks, and posts the one picked.
 * The endpoints' own checks are tested in packages/auth.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  linkScreen: vi.fn(),
  linkView: vi.fn(),
  readState: vi.fn(),
  joinView: vi.fn(),
  viewingAs: vi.fn(async () => false),
  getAuthSession: vi.fn(),
  bindableClassrooms: vi.fn(),
  findUser: vi.fn(async (..._a: unknown[]): Promise<unknown> => ({
    email: 'prof@school.edu',
    emailVerified: true,
    name: 'Prof',
  })),
  revalidate: vi.fn(),
  navigate: vi.fn(),
  loaderData: {} as Record<string, unknown>,
  search: new URLSearchParams(),
}));

vi.mock('@classmoji/auth/lti', () => ({
  linkScreen: (...a: unknown[]) => mocks.linkScreen(...a),
  linkCallbackMessage: (code: string | null) =>
    code === 'lti_no_sign_up' ? 'No Classmoji account uses this sign-in.' : null,
  ticketBinding: () => 'binding',
  browserViewingAs: () => mocks.viewingAs(),
}));
vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: (...a: unknown[]) => mocks.getAuthSession(...a),
}));
vi.mock('@classmoji/database', () => ({
  default: () => ({
    classroom: { findMany: async () => [] },
    user: { findUnique: (...a: unknown[]) => mocks.findUser(...a) },
  }),
}));
vi.mock('@classmoji/services/lti-launch', () => ({
  readState: (...a: unknown[]) => mocks.readState(...a),
  bindableClassrooms: (...a: unknown[]) => mocks.bindableClassrooms(...a),
  waitingClassrooms: async () => new Map([['c1', true]]),
}));
vi.mock('@classmoji/services/gitlab-instance', () => ({ defaultConfigured: () => true }));
vi.mock('@classmoji/services/lti-link', () => ({
  linkView: (...a: unknown[]) => mocks.linkView(...a),
  joinView: (...a: unknown[]) => mocks.joinView(...a),
  LINK_REFUSAL_MESSAGES: {
    launch_only: "This account can't be linked. Sign in to your own Classmoji account.",
  },
}));
vi.mock('~/components/ui/display/gitlab.svg', () => ({ default: '/gitlab.svg' }));
vi.mock('react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useLoaderData: () => mocks.loaderData,
  useRevalidator: () => ({ revalidate: mocks.revalidate, state: 'idle' }),
  useNavigate: () => mocks.navigate,
  useSearchParams: () => [mocks.search],
}));

import LinkScreen, {
  chooseLinkStep,
  isSitePath,
  loader as linkLoader,
  NO_PROGRESS,
} from '../lti.link/route';
import JoinScreen, { loader as joinLoader } from '../lti.join/route';
import ContinueAsScreen, { loader as continueAsLoader } from '../lti.continue-as/route';
import BindScreen, { loader as bindLoader, offeredModes } from '../lti.bind/route';
import Notice, { headers as noticeHeaders } from '../lti.notice/route';

const STATE = 'S'.repeat(32);

const linkData = (over: Record<string, unknown> = {}) => ({
  stateId: STATE,
  classroomName: 'Web Dev',
  lmsName: 'Ada Lovelace',
  lmsEmail: 'ada@school.edu',
  ask: null,
  signedIn: true,
  account: {
    masked: 'ada-gh',
    maskedAddress: 'a***@example.com',
    staffSee: 'your name, your Classmoji address and your git username',
    name: null,
  },
  refusalMessage: null,
  member: false,
  codeSent: false,
  verified: false,
  create: null,
  createOffered: true,
  prefillEmail: null,
  gitlab: true,
  signInError: null,
  ...over,
});

let container: HTMLDivElement;
let root: Root;
let assign: ReturnType<typeof vi.fn>;
let fetchMock: ReturnType<typeof vi.fn>;

const answer = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));

const render = async (Component: () => React.ReactNode) => {
  await act(async () => {
    root.render(<Component />);
  });
};

const button = (name: string | RegExp) => {
  const found = [...container.querySelectorAll('button')].find(b =>
    typeof name === 'string' ? b.textContent?.trim() === name : name.test(b.textContent ?? '')
  );
  if (!found) throw new Error(`no button ${name}`);
  return found;
};

const click = async (el: HTMLElement) => {
  await act(async () => {
    el.click();
  });
};

const type = async (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

const posted = (call: number) => {
  const [path, init] = fetchMock.mock.calls[call] as [string, RequestInit];
  return { path, body: JSON.parse(String(init.body)) as Record<string, unknown> };
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  assign = vi.fn();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...window.location, assign },
  });
  mocks.search = new URLSearchParams();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('chooseLinkStep', () => {
  const view = {
    signedIn: true,
    refused: false,
    codeSent: false,
    verified: false,
    create: null as { codeSent: boolean } | null,
  };

  it('signed out, or "use another account": sign in', () => {
    expect(chooseLinkStep({ ...view, signedIn: false }, NO_PROGRESS)).toBe('sign_in');
    expect(chooseLinkStep(view, { ...NO_PROGRESS, otherAccount: true })).toBe('sign_in');
  });

  it('signed out after a sign-up: the create path, until "use a different address"', () => {
    const out = { ...view, signedIn: false };
    expect(chooseLinkStep({ ...out, create: { codeSent: false } }, NO_PROGRESS)).toBe(
      'create_send'
    );
    expect(chooseLinkStep({ ...out, create: { codeSent: true } }, NO_PROGRESS)).toBe('create_code');
    expect(
      chooseLinkStep({ ...out, create: { codeSent: false } }, { ...NO_PROGRESS, codeSent: true })
    ).toBe('create_code');
    expect(
      chooseLinkStep({ ...out, create: { codeSent: true } }, { ...NO_PROGRESS, newAddress: true })
    ).toBe('sign_in');
  });

  it('a refused account shows the refusal before anything else', () => {
    expect(chooseLinkStep({ ...view, refused: true, verified: true }, NO_PROGRESS)).toBe('refused');
  });

  it('send, then code, then confirm, from the loader or from this page', () => {
    expect(chooseLinkStep(view, NO_PROGRESS)).toBe('send');
    expect(chooseLinkStep({ ...view, codeSent: true }, NO_PROGRESS)).toBe('code');
    expect(chooseLinkStep(view, { ...NO_PROGRESS, codeSent: true })).toBe('code');
    expect(chooseLinkStep({ ...view, codeSent: true, verified: true }, NO_PROGRESS)).toBe(
      'confirm'
    );
    expect(chooseLinkStep(view, { ...NO_PROGRESS, verified: true })).toBe('confirm');
  });
});

describe('isSitePath', () => {
  it('takes a path on this site only', () => {
    expect(isSitePath('/student/web-dev')).toBe(true);
    for (const bad of ['//evil.test', '/\\evil.test', 'https://evil.test', 'javascript:x', 7]) {
      expect(isSitePath(bad)).toBe(false);
    }
  });
});

describe('link loader', () => {
  const args = (search: string) => {
    const url = new URL(`https://app.test/lti/link${search}`);
    return { request: new Request(url), url } as unknown as Parameters<typeof linkLoader>[0];
  };

  it('a browser viewing as someone: the View as notice', async () => {
    mocks.linkScreen.mockResolvedValue('viewing_as');
    const thrown = await linkLoader(args(`?state=${STATE}`)).catch(e => e);
    expect((thrown as Response).headers.get('Location')).toBe('/lti/notice?reason=viewing_as');
    expect(mocks.linkView).not.toHaveBeenCalled();
  });

  it('no live state for this browser: the expired notice', async () => {
    mocks.linkScreen.mockResolvedValue(null);
    const thrown = await linkLoader(args(`?state=${STATE}`)).catch(e => e);
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).headers.get('Location')).toBe('/lti/notice?reason=expired');
    expect(mocks.linkScreen.mock.calls[0]![1]).toBe(STATE);
    expect(mocks.linkView).not.toHaveBeenCalled();
  });

  it('returns what the screen shows, never the state or user id', async () => {
    const state = { claims: { sub: 'lms-sub', email: 'ada@school.edu' }, userKey: 'k' };
    mocks.linkScreen.mockResolvedValue({
      stateId: STATE,
      state,
      userId: 'user-1',
      prefillEmail: null,
    });
    mocks.linkView.mockResolvedValue({
      classroomName: 'Web Dev',
      lmsName: 'Ada',
      lmsEmail: 'ada@school.edu',
      account: null,
      refusal: 'launch_only',
      member: false,
      codeSent: false,
      verified: false,
    });
    const data = await linkLoader(args(`?state=${STATE}&error=whatever`));
    expect(mocks.linkView).toHaveBeenCalledWith(state, 'user-1');
    expect(data).toMatchObject({
      stateId: STATE,
      signedIn: true,
      refusalMessage: "This account can't be linked. Sign in to your own Classmoji account.",
      // Signed in: a provider error left in the address no longer counts.
      signInError: null,
      gitlab: true,
    });
    const text = JSON.stringify(data);
    expect(text).not.toContain('user-1');
    expect(text).not.toContain('lms-sub');
    expect(text).not.toContain('whatever');
  });

  it('a failed provider sign-in is flagged, its code not passed on', async () => {
    mocks.linkScreen.mockResolvedValue({ stateId: STATE, state: {}, userId: null });
    mocks.linkView.mockResolvedValue({ account: null, refusal: null });
    const data = await linkLoader(args(`?state=${STATE}&error=<b>x</b>`));
    expect(data.signInError).toBe("That sign-in didn't work. Try again.");
    expect(JSON.stringify(data)).not.toContain('<b>');
  });

  it("a refused provider callback's code shows that refusal's message", async () => {
    mocks.linkScreen.mockResolvedValue({ stateId: STATE, state: {}, userId: null });
    mocks.linkView.mockResolvedValue({ account: null, refusal: null });
    const data = await linkLoader(args(`?state=${STATE}&error=lti_no_sign_up`));
    expect(data.signInError).toBe('No Classmoji account uses this sign-in.');
  });
});

describe('a link screen in a browser holding a full sign-in', () => {
  const says =
    'Continuing opens this class from your LMS and ends your other Classmoji sign-in in this browser.';
  const load = () => {
    const url = new URL(`https://app.test/lti/link?state=${STATE}`);
    return linkLoader({ request: new Request(url), url } as never);
  };

  it('the loader reports the full session only', async () => {
    mocks.linkScreen.mockResolvedValue({ stateId: STATE, state: {}, userId: null });
    mocks.linkView.mockResolvedValue({ account: null, refusal: null });
    mocks.getAuthSession.mockResolvedValueOnce({ userId: 'user-9' });
    const data = await load();
    expect(data.otherSignIn).toBe(true);
    expect(JSON.stringify(data)).not.toContain('user-9');
    // Default deny: a launch or link session reads as signed out.
    expect(mocks.getAuthSession.mock.calls[0]).toHaveLength(1);
    mocks.getAuthSession.mockResolvedValueOnce(null);
    expect((await load()).otherSignIn).toBe(false);
  });

  it('says that continuing ends it, and nothing when there is none', async () => {
    mocks.loaderData = linkData({ signedIn: false, account: null, otherSignIn: true });
    await render(LinkScreen);
    expect(container.textContent).toContain(says);
    await click(button('Create a Classmoji account'));
    expect(container.textContent).toContain(says);
    mocks.loaderData = linkData({ signedIn: false, account: null, otherSignIn: false });
    await render(LinkScreen);
    expect(container.textContent).not.toContain(says);
  });
});

describe('link screen', () => {
  it('signed out: sign-in options naming this screen, and a create option', async () => {
    mocks.loaderData = linkData({ signedIn: false, account: null });
    await render(LinkScreen);
    expect(container.textContent).toContain(
      'Sign in to your Classmoji account to link it to Ada Lovelace (ada@school.edu) for Web Dev.'
    );
    expect(container.textContent).not.toContain('No Classmoji account yet?');
    expect(button('Create a Classmoji account')).toBeTruthy();

    fetchMock.mockReturnValueOnce(
      answer({ url: 'https://github.com/login/oauth', redirect: true })
    );
    await click(button('Continue with Github'));
    expect(posted(0)).toEqual({
      path: '/api/auth/sign-in/social',
      body: {
        provider: 'github',
        callbackURL: `/lti/link?state=${STATE}`,
        errorCallbackURL: `/lti/link?state=${STATE}`,
      },
    });
    expect(assign).toHaveBeenCalledWith('https://github.com/login/oauth');
  });

  it('email sign-in: shows the server message on failure, reloads this screen on success', async () => {
    mocks.loaderData = linkData({ signedIn: false, account: null });
    await render(LinkScreen);
    await type(container.querySelector<HTMLInputElement>('#link-email')!, 'ada@example.com');
    await type(container.querySelector<HTMLInputElement>('#link-password')!, 'pw');

    fetchMock.mockReturnValueOnce(answer({ message: 'Invalid email or password' }, 401));
    await click(button('Sign in'));
    expect(posted(0).body).toEqual({
      email: 'ada@example.com',
      password: 'pw',
      callbackURL: `/lti/link?state=${STATE}`,
    });
    expect(container.querySelector('[role=alert]')?.textContent).toBe('Invalid email or password');
    expect(assign).not.toHaveBeenCalled();

    fetchMock.mockReturnValueOnce(answer({ redirect: true, url: `/lti/link?state=${STATE}` }));
    await click(button('Sign in'));
    expect(assign).toHaveBeenCalledWith(`/lti/link?state=${STATE}`);
  });

  it('a sign-in and a sign-up over a rate limit: the message, and the form stays', async () => {
    const TOO_MANY = 'Too many requests. Please try again later.';
    mocks.loaderData = linkData({ signedIn: false, account: null });
    await render(LinkScreen);
    await type(container.querySelector<HTMLInputElement>('#link-email')!, 'ada@example.com');
    await type(container.querySelector<HTMLInputElement>('#link-password')!, 'pw');
    fetchMock.mockReturnValueOnce(answer({ message: TOO_MANY }, 429));
    await click(button('Sign in'));
    expect(container.querySelector('[role=alert]')?.textContent).toBe(TOO_MANY);
    expect(button('Sign in')).toBeTruthy();

    await click(button('Create a Classmoji account'));
    await type(container.querySelector<HTMLInputElement>('#link-name')!, 'Ada');
    await type(container.querySelector<HTMLInputElement>('#link-new-email')!, 'ada@example.com');
    await type(container.querySelector<HTMLInputElement>('#link-new-password')!, 'pw-12345678');
    fetchMock.mockReturnValueOnce(answer({ confirmed: true }));
    fetchMock.mockReturnValueOnce(answer({ message: TOO_MANY }, 429));
    await click(button('Create account'));
    expect(posted(2).path).toBe('/api/auth/sign-up/email');
    expect(container.querySelector('[role=alert]')?.textContent).toBe(TOO_MANY);
    expect(button('Create account')).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
  });

  it('a refused account: its message, and the sign-in options again', async () => {
    mocks.loaderData = linkData({
      account: null,
      refusalMessage: "This account can't be linked. Sign in to your own Classmoji account.",
    });
    await render(LinkScreen);
    expect(container.querySelector('[role=alert]')?.textContent).toContain(
      "This account can't be linked."
    );
    expect(button('Continue with Github')).toBeTruthy();
    // Signed in (a link session): no create option.
    expect(() => button('Create a Classmoji account')).toThrow();
  });

  it('create: the email box starts with the address the loader gave', async () => {
    mocks.loaderData = linkData({ signedIn: false, account: null, prefillEmail: 'ada@school.edu' });
    await render(LinkScreen);
    await click(button('Create a Classmoji account'));
    expect(container.querySelector<HTMLInputElement>('#link-new-email')!.value).toBe(
      'ada@school.edu'
    );
    // The sign-in form's box is its own.
    await click(button('I already have an account'));
    expect(container.querySelector<HTMLInputElement>('#link-email')!.value).toBe('');
  });

  it('a class that takes no new account offers sign-in only', async () => {
    mocks.loaderData = linkData({ signedIn: false, account: null, createOffered: false });
    await render(LinkScreen);
    expect(button('Continue with Github')).toBeTruthy();
    expect(() => button('Create a Classmoji account')).toThrow();
  });

  it('create: the sign-up names this screen; its message on error; a reload on success', async () => {
    mocks.loaderData = linkData({ signedIn: false, account: null });
    await render(LinkScreen);
    await click(button('Create a Classmoji account'));
    expect(container.querySelector('h1')?.textContent).toBe('Create a Classmoji account');
    await type(container.querySelector<HTMLInputElement>('#link-name')!, 'Ada');
    await type(container.querySelector<HTMLInputElement>('#link-new-email')!, 'ada@example.com');
    await type(container.querySelector<HTMLInputElement>('#link-new-password')!, 'pw-12345678');

    fetchMock.mockReturnValueOnce(answer({ confirmed: true }));
    fetchMock.mockReturnValueOnce(answer({ message: 'Password too short' }, 400));
    await click(button('Create account'));
    expect(posted(0).path).toBe('/api/auth/lti/link/name');
    expect(posted(1)).toEqual({
      path: '/api/auth/sign-up/email',
      body: {
        name: 'Ada',
        email: 'ada@example.com',
        password: 'pw-12345678',
        callbackURL: `/lti/link?state=${STATE}`,
      },
    });
    expect(container.querySelector('[role=alert]')?.textContent).toBe('Password too short');
    expect(mocks.revalidate).not.toHaveBeenCalled();

    fetchMock.mockReturnValueOnce(answer({ confirmed: true }));
    fetchMock.mockReturnValueOnce(answer({ token: null }));
    await click(button('Create account'));
    expect(mocks.revalidate).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
  });

  it('create: send, then one verify that follows the answer', async () => {
    mocks.loaderData = linkData({
      signedIn: false,
      account: null,
      create: { maskedAddress: 'a***@example.com', codeSent: false },
    });
    await render(LinkScreen);
    expect(container.textContent).toContain('We’ll send a code to a***@example.com.');

    fetchMock.mockReturnValueOnce(answer({ sent: true, maskedAddress: 'a***@example.com' }));
    await click(button('Send the code'));
    expect(posted(0)).toEqual({ path: '/api/auth/lti/link/code/send', body: { state: STATE } });
    expect(container.textContent).toContain('We sent a code to a***@example.com.');
    expect(container.textContent).toContain(
      'Linking a***@example.com to Ada Lovelace (ada@school.edu) for Web Dev. Its staff will see your name and your Classmoji address.'
    );

    await type(container.querySelector<HTMLInputElement>('#link-code')!, '12345678');
    fetchMock.mockReturnValueOnce(answer({ redirect: '/student/web-dev' }));
    await click(button('Link and open the class'));
    expect(posted(1)).toEqual({
      path: '/api/auth/lti/link/code/verify',
      body: { state: STATE, code: '12345678' },
    });
    expect(assign).toHaveBeenCalledWith('/student/web-dev');
  });

  it('create: a wrong code asks again, with its message and the controls kept', async () => {
    mocks.loaderData = linkData({
      signedIn: false,
      account: null,
      create: { maskedAddress: 'a***@example.com', codeSent: true },
    });
    await render(LinkScreen);
    await type(container.querySelector<HTMLInputElement>('#link-code')!, '12345678');
    fetchMock.mockReturnValueOnce(
      answer({ refused: 'wrong_code', message: "That code didn't work.", final: false })
    );
    await click(button('Link and open the class'));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("That code didn't work.");
    expect(container.textContent).not.toContain('Not linked');
    expect(container.querySelector<HTMLInputElement>('#link-code')!.value).toBe('');
    await type(container.querySelector<HTMLInputElement>('#link-code')!, '87654321');
    fetchMock.mockReturnValueOnce(answer({ redirect: '/student/web-dev' }));
    await click(button('Link and open the class'));
    expect(posted(1)).toEqual({
      path: '/api/auth/lti/link/code/verify',
      body: { state: STATE, code: '87654321' },
    });
    expect(assign).toHaveBeenCalledWith('/student/web-dev');
  });

  it('create: a final refusal ends the screen with its message', async () => {
    mocks.loaderData = linkData({
      signedIn: false,
      account: null,
      create: { maskedAddress: 'a***@example.com', codeSent: true },
    });
    await render(LinkScreen);
    await type(container.querySelector<HTMLInputElement>('#link-code')!, '12345678');
    fetchMock.mockReturnValueOnce(
      answer({ refused: 'too_many_tries', message: 'Too many tries.', final: true })
    );
    await click(button('Link and open the class'));
    expect(container.textContent).toContain('Too many tries.');
    expect(container.textContent).toContain('To start again, open the class from Canvas.');
    expect(container.querySelectorAll('button, input')).toHaveLength(0);
  });

  it('a wrong code asks again: its message, the code box empty, and Continue still there', async () => {
    mocks.loaderData = linkData({ codeSent: true });
    await render(LinkScreen);
    await type(container.querySelector<HTMLInputElement>('#link-code')!, '12345678');
    fetchMock.mockReturnValueOnce(
      answer({ refused: 'wrong_code', message: "That code didn't work.", final: false })
    );
    await click(button('Continue'));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("That code didn't work.");
    expect(container.querySelector<HTMLInputElement>('#link-code')!.value).toBe('');
    await type(container.querySelector<HTMLInputElement>('#link-code')!, '87654321');
    fetchMock.mockReturnValueOnce(answer({ verified: true }));
    await click(button('Continue'));
    expect(container.textContent).toContain('Link and open the class');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('create: "Use a different address" shows the sign-up form again', async () => {
    mocks.loaderData = linkData({
      signedIn: false,
      account: null,
      create: { maskedAddress: 'a***@example.com', codeSent: true },
    });
    await render(LinkScreen);
    await click(button('Use a different address'));
    expect(container.querySelector('h1')?.textContent).toBe('Create a Classmoji account');
    expect(container.querySelector('#link-new-email')).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('create: "I already have an account" goes straight back to the sign-in options', async () => {
    mocks.loaderData = linkData({
      signedIn: false,
      account: null,
      create: { maskedAddress: 'a***@example.com', codeSent: true },
    });
    await render(LinkScreen);
    expect(container.querySelector('h1')?.textContent).toBe('Check your email');
    await click(button('I already have an account'));
    expect(container.querySelector('h1')?.textContent).toBe('Link your Classmoji account');
    expect(container.querySelector('#link-new-email')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('send, verify and confirm, following the answer', async () => {
    mocks.loaderData = linkData();
    await render(LinkScreen);
    expect(container.textContent).toContain('Signed in as ada-gh.');

    fetchMock.mockReturnValueOnce(answer({ sent: true, maskedAddress: 'a***@example.com' }));
    await click(button('Send a code to a***@example.com'));
    expect(posted(0)).toEqual({ path: '/api/auth/lti/link/code/send', body: { state: STATE } });
    expect(container.textContent).toContain('We sent a code to a***@example.com.');

    const input = container.querySelector<HTMLInputElement>('#link-code')!;
    expect(input.getAttribute('inputmode')).toBe('numeric');
    expect(input.getAttribute('autocomplete')).toBe('one-time-code');
    await type(input, '1234-5678');
    expect(input.value).toBe('12345678');

    fetchMock.mockReturnValueOnce(answer({ verified: true }));
    await click(button('Continue'));
    expect(posted(1)).toEqual({
      path: '/api/auth/lti/link/code/verify',
      body: { state: STATE, code: '12345678' },
    });
    expect(container.textContent).toContain('Ada Lovelace, ada@school.edu');
    expect(container.textContent).toContain('ada-gh');
    expect(container.textContent).toContain(
      'Its staff will see your name, your Classmoji address and your git username.'
    );

    fetchMock.mockReturnValueOnce(answer({ redirect: '/student/web-dev' }));
    await click(button('Link and open the class'));
    expect(posted(2)).toEqual({ path: '/api/auth/lti/link/confirm', body: { state: STATE } });
    expect(assign).toHaveBeenCalledWith('/student/web-dev');
  });

  describe('when the link asks whose LMS login it is', () => {
    const asks = {
      ask: { email: 'mal@school.edu', name: null },
      lmsName: 'Mallory Reed',
      lmsEmail: 'mal@school.edu',
    };
    const typed = () => container.querySelector<HTMLInputElement>('#link-lms-email');
    const typedName = () => container.querySelector<HTMLInputElement>('#link-lms-name');

    it('sign-in path: the confirm shows both accounts, and posts the name typed', async () => {
      // What is asked is known only once the code was checked.
      mocks.loaderData = linkData({ ...asks, ask: null, codeSent: true });
      await render(LinkScreen);
      expect(typed()).toBeNull();
      await type(container.querySelector<HTMLInputElement>('#link-code')!, '12345678');
      fetchMock.mockReturnValueOnce(answer({ verified: true }));
      // The loader gives the account's name once the code was checked.
      mocks.revalidate.mockImplementationOnce(async () => {
        mocks.loaderData = linkData({
          ...asks,
          verified: true,
          account: { ...linkData().account, name: 'Sara Lee' },
        });
      });
      await click(button('Continue'));
      expect(mocks.revalidate).toHaveBeenCalledTimes(1);

      expect(container.querySelector('h1')?.textContent).toBe('Link these accounts?');
      expect(container.querySelector('[role=note]')?.textContent).toBe(
        'This Canvas login belongs to Mallory Reed (mal@school.edu). If that isn’t you, stop here and open the class from your own Canvas.'
      );
      expect([...container.querySelectorAll('dl > div')].map(row => row.textContent)).toEqual([
        'CanvasMallory Reed, mal@school.edu',
        'Your Classmoji accountSara Lee, a***@example.com',
      ]);
      expect(container.querySelector('label[for=link-lms-email]')?.textContent).toBe(
        "Type this Canvas login's email address:"
      );
      expect(container.querySelector('#link-lms-email-shown')?.textContent).toBe('mal@school.edu');
      expect(typed()!.getAttribute('aria-describedby')).toContain('link-lms-email-shown');
      expect(typedName()).toBeNull();
      // The step's heading has the focus.
      expect(document.activeElement).toBe(container.querySelector('h1'));
      expect(button('Link and open the class').disabled).toBe(true);

      await type(typed()!, 'Sara Lee');
      fetchMock.mockReturnValueOnce(
        answer({ refused: 'wrong_name', message: "That doesn't match.", final: false })
      );
      await click(button('Link and open the class'));
      expect(posted(1)).toEqual({
        path: '/api/auth/lti/link/confirm',
        body: { state: STATE, typed: { email: 'Sara Lee' } },
      });
      expect(container.querySelector('[role=alert]')?.textContent).toBe("That doesn't match.");
      expect(typed()!.value).toBe('Sara Lee');

      expect(typed()!.inputMode).toBe('email');
      await type(typed()!, 'mal@school.edu');
      fetchMock.mockReturnValueOnce(answer({ redirect: '/student/web-dev' }));
      await click(button('Link and open the class'));
      expect(posted(2).body).toEqual({ state: STATE, typed: { email: 'mal@school.edu' } });
      expect(assign).toHaveBeenCalledWith('/student/web-dev');
    });

    it('create path: the name first, then the sign-up; a refused name signs up no one', async () => {
      mocks.loaderData = linkData({ ...asks, ask: null, signedIn: false, account: null });
      await render(LinkScreen);
      await click(button('Create a Classmoji account'));
      await type(container.querySelector<HTMLInputElement>('#link-name')!, 'Sara Lee');
      await type(container.querySelector<HTMLInputElement>('#link-new-email')!, 'sara@example.com');
      await type(container.querySelector<HTMLInputElement>('#link-new-password')!, 'pw-12345678');
      fetchMock.mockReturnValueOnce(answer({ ask: asks.ask }));
      await click(button('Create account'));
      expect(posted(0)).toEqual({
        path: '/api/auth/lti/link/name',
        body: { state: STATE, email: 'sara@example.com' },
      });
      // Nothing signed up yet: both accounts, as just entered.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect([...container.querySelectorAll('dl > div')].map(row => row.textContent)).toEqual([
        'CanvasMallory Reed, mal@school.edu',
        'Your Classmoji accountSara Lee, sara@example.com',
      ]);

      await type(typed()!, 'Sara Lee');
      fetchMock.mockReturnValueOnce(
        answer({ refused: 'wrong_name', message: "That doesn't match.", final: false })
      );
      await click(button('Create account'));
      expect(posted(1)).toEqual({
        path: '/api/auth/lti/link/name',
        body: { state: STATE, email: 'sara@example.com', typed: { email: 'Sara Lee' } },
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await type(typed()!, 'mal@school.edu');
      fetchMock.mockReturnValueOnce(answer({ confirmed: true }));
      fetchMock.mockReturnValueOnce(answer({ token: null }));
      await click(button('Create account'));
      expect(posted(2).path).toBe('/api/auth/lti/link/name');
      expect(posted(3).path).toBe('/api/auth/sign-up/email');
      expect(mocks.revalidate).toHaveBeenCalled();
    });

    it('asked for both, each has its own instruction, and both are posted', async () => {
      mocks.loaderData = linkData({
        ...asks,
        ask: { email: 'mal@school.edu', name: 'Mallory Reed' },
        codeSent: true,
        verified: true,
      });
      await render(LinkScreen);
      expect(container.querySelector('label[for=link-lms-name]')?.textContent).toBe(
        'Type the name on this Canvas login:'
      );
      expect(container.querySelector('#link-lms-name-shown')?.textContent).toBe('Mallory Reed');
      await type(typed()!, 'mal@school.edu');
      expect(button('Link and open the class').disabled).toBe(true);
      await type(typedName()!, 'Mallory Reed');
      fetchMock.mockReturnValueOnce(answer({ redirect: '/student/web-dev' }));
      await click(button('Link and open the class'));
      expect(posted(0).body).toEqual({
        state: STATE,
        typed: { email: 'mal@school.edu', name: 'Mallory Reed' },
      });
    });

    it('“This isn’t me” ends the link, and says to open the class from your own Canvas', async () => {
      mocks.loaderData = linkData({ ...asks, codeSent: true, verified: true });
      await render(LinkScreen);
      // The first step shown leaves the focus where the page load put it.
      expect(document.activeElement).not.toBe(container.querySelector('h1'));
      fetchMock.mockReturnValueOnce(answer({ cancelled: true }));
      await click(button('This isn’t me'));
      expect(posted(0)).toEqual({ path: '/api/auth/lti/link/cancel', body: { state: STATE } });
      expect(container.querySelector('h1')?.textContent).toBe('Not linked');
      expect(document.activeElement).toBe(container.querySelector('h1'));
      expect(container.textContent).toContain('open the class from your own Canvas');
      expect(container.querySelectorAll('button, input')).toHaveLength(0);
    });

    it('“This isn’t me” that did not reach the server says so and stays', async () => {
      mocks.loaderData = linkData({ ...asks, codeSent: true, verified: true });
      await render(LinkScreen);
      fetchMock.mockReturnValueOnce(Promise.reject(new Error('offline')));
      await click(button('This isn’t me'));
      expect(container.querySelector('[role=alert]')?.textContent).toContain("didn't work");
      expect(button('This isn’t me').disabled).toBe(false);
    });

    it('says beside the name that Canvas gave no email', async () => {
      mocks.loaderData = linkData({
        ...asks,
        ask: { email: null, name: 'Mallory Reed' },
        lmsEmail: null,
        codeSent: true,
        verified: true,
      });
      await render(LinkScreen);
      expect(container.querySelector('[role=note]')?.textContent).toBe(
        'This Canvas login belongs to Mallory Reed. Canvas gave no email address for this login. If that isn’t you, stop here and open the class from your own Canvas.'
      );
    });

    it('nothing to ask: the confirm as it is, with no name to type', async () => {
      mocks.loaderData = linkData({ codeSent: true, verified: true });
      await render(LinkScreen);
      expect(typed()).toBeNull();
      expect(container.querySelector('[role=note]')).toBeNull();
      expect([...container.querySelectorAll('dl > div')].map(row => row.textContent)).toEqual([
        'CanvasAda Lovelace, ada@school.edu',
        'Your Classmoji accountada-gh',
      ]);
      expect(container.textContent).not.toContain('LMS');
      expect(button('This isn’t me')).toBeTruthy();
    });
  });

  it('a member is not told what staff will see', async () => {
    mocks.loaderData = linkData({ codeSent: true, verified: true, member: true });
    await render(LinkScreen);
    expect(container.textContent).not.toContain('Its staff will see');
  });

  it('never follows a redirect off this site', async () => {
    mocks.loaderData = linkData({ codeSent: true, verified: true });
    await render(LinkScreen);
    fetchMock.mockReturnValueOnce(answer({ redirect: '//evil.test/x' }));
    await click(button('Link and open the class'));
    expect(assign).not.toHaveBeenCalled();
  });

  it('a final refusal ends the screen with its message and no controls', async () => {
    mocks.loaderData = linkData({ codeSent: true });
    await render(LinkScreen);
    await type(container.querySelector<HTMLInputElement>('#link-code')!, '12345678');
    fetchMock.mockReturnValueOnce(
      answer({ refused: 'expired', message: 'This link has expired.', final: true })
    );
    await click(button('Continue'));
    expect(container.textContent).toContain('This link has expired.');
    expect(container.querySelectorAll('button, input')).toHaveLength(0);
  });

  it.each([
    ['the wrong-code limit', 'too_many_tries', 'Continue', { codeSent: true }],
    [
      'a confirm with no checked code',
      'not_verified',
      'Link and open the class',
      { codeSent: true, verified: true },
    ],
    ['a lost link session', 'not_signed_in', /^Send a code to/, {}],
  ] as const)('%s ends the screen too', async (_label, refusal, control, over) => {
    mocks.loaderData = linkData(over);
    await render(LinkScreen);
    const input = container.querySelector<HTMLInputElement>('#link-code');
    if (input) await type(input, '12345678');
    fetchMock.mockReturnValueOnce(answer({ refused: refusal, message: 'Refused.', final: true }));
    await click(button(control));
    expect(container.textContent).toContain('Not linked');
    expect(container.textContent).toContain('To start again, open the class from Canvas.');
    expect(container.querySelectorAll('button, input')).toHaveLength(0);
    expect(mocks.revalidate).not.toHaveBeenCalled();
  });

  it('a refusal that opening the class again does not change says no more', async () => {
    mocks.loaderData = linkData();
    await render(LinkScreen);
    fetchMock.mockReturnValueOnce(
      answer({ refused: 'ask_instructor', message: 'Ask your instructor.', final: true })
    );
    await click(button(/^Send a code to/));
    expect(container.textContent).toContain('Ask your instructor.');
    expect(container.textContent).not.toContain('To start again');
  });

  it('says once where the classes of the address’s other account are, then opens the class', async () => {
    mocks.loaderData = linkData({
      signedIn: false,
      account: null,
      create: { maskedAddress: 'sa…@example.com', codeSent: true },
    });
    await render(LinkScreen);
    await type(container.querySelector<HTMLInputElement>('#link-code')!, '12345678');
    fetchMock.mockReturnValueOnce(answer({ redirect: '/student/web-dev', classesWith: 'gitlab' }));
    await click(button('Link and open the class'));
    expect(assign).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      'Your other classes are on the Classmoji account you open with Gitlab. To see them, sign in to Classmoji with Gitlab.'
    );
    expect(document.activeElement).toBe(container.querySelector('h1'));
    await click(button('Open the class'));
    expect(assign).toHaveBeenCalledWith('/student/web-dev');
  });

  it('“This isn’t me” with nothing to type ends the link too', async () => {
    mocks.loaderData = linkData({ codeSent: true, verified: true });
    await render(LinkScreen);
    fetchMock.mockReturnValueOnce(answer({ cancelled: true }));
    await click(button('This isn’t me'));
    expect(container.textContent).toContain('You can close this tab.');
    expect(posted(0).path).toBe('/api/auth/lti/link/cancel');
  });
});

describe('join screen', () => {
  it('no state for this browser: the expired notice', async () => {
    mocks.readState.mockResolvedValue(null);
    const url = new URL(`https://app.test/lti/join?state=${STATE}`);
    const thrown = await joinLoader({ request: new Request(url), url } as never).catch(e => e);
    expect((thrown as Response).headers.get('Location')).toBe('/lti/notice?reason=expired');
    expect(mocks.readState).toHaveBeenCalledWith('join', STATE, 'binding', { consume: false });
  });

  it.each([
    ['Join', 'join'],
    ['Don’t join', 'decline'],
    ['This isn’t my account', 'not_mine'],
  ])('%s posts %s and follows the answer', async (label, choice) => {
    mocks.loaderData = {
      stateId: STATE,
      classroomName: 'Web Dev',
      account: 'ada-gh',
      staffSee: 'your name and your Classmoji address',
      canDisown: true,
    };
    await render(JoinScreen);
    expect(container.textContent).toContain('Join Web Dev as ada-gh?');
    expect(container.textContent).toContain(
      'Its staff will see your name and your Classmoji address.'
    );
    fetchMock.mockReturnValueOnce(answer({ redirect: '/lti/notice?reason=not_joined' }));
    await click(button(label));
    expect(posted(0)).toEqual({ path: '/api/auth/lti/join', body: { state: STATE, choice } });
    expect(assign).toHaveBeenCalledWith('/lti/notice?reason=not_joined');
  });
});

describe('join screen: View as and a staff-powered account', () => {
  const load = () => {
    const url = new URL(`https://app.test/lti/join?state=${STATE}`);
    return joinLoader({ request: new Request(url), url } as never);
  };
  const view = {
    classroomName: 'Web Dev',
    account: 'ada-gh',
    staffSee: 'your name and your Classmoji address',
  };

  it('a browser viewing as someone gets the View as notice, and nothing is read', async () => {
    mocks.readState.mockResolvedValue({ claims: {}, linkId: 'l', userId: 'u' });
    mocks.viewingAs.mockResolvedValueOnce(true);
    const thrown = await load().catch(e => e);
    expect((thrown as Response).headers.get('Location')).toBe('/lti/notice?reason=viewing_as');
    expect(mocks.joinView).not.toHaveBeenCalled();
  });

  it('a staff-powered account the key pairs with here has no “This isn’t my account”', async () => {
    mocks.joinView.mockResolvedValue(view);
    mocks.readState.mockResolvedValue({
      claims: {},
      linkId: 'l',
      userId: 'u',
      staff: { paired: true },
    });
    expect((await load()).canDisown).toBe(false);
    mocks.readState.mockResolvedValue({
      claims: {},
      linkId: 'l',
      userId: 'u',
      staff: { paired: false },
    });
    expect((await load()).canDisown).toBe(true);
    mocks.readState.mockResolvedValue({ claims: {}, linkId: 'l', userId: 'u' });
    expect((await load()).canDisown).toBe(true);

    mocks.loaderData = { stateId: STATE, ...view, canDisown: false };
    await render(JoinScreen);
    expect(container.textContent).not.toContain('This isn’t my account');
  });

  it('continue-as: a browser viewing as someone gets the View as notice', async () => {
    mocks.readState.mockResolvedValue({ claims: { roles: { testUser: false } } });
    mocks.viewingAs.mockResolvedValueOnce(true);
    const url = new URL(`https://app.test/lti/continue-as?state=${STATE}`);
    const thrown = await continueAsLoader({ request: new Request(url), url } as never).catch(
      e => e
    );
    expect((thrown as Response).headers.get('Location')).toBe('/lti/notice?reason=viewing_as');
  });
});

describe('bind screen: its issuer’s only', () => {
  const load = () => {
    const url = new URL(`https://app.test/lti/bind?state=${STATE}`);
    return bindLoader({ request: new Request(url), url } as never);
  };
  const state = {
    issuedTo: 'owner-1',
    claims: { name: 'Prof', email: 'prof@school.edu', contextTitle: 'CS 1' },
    installId: 'i',
    tenant: '',
    offered: { c1: ['lms_only'] },
  };

  // MUTATION: drop the issuer check from the bind loader → another user sees the launch.
  it('another user signed in here gets it as expired and sees none of the launch', async () => {
    mocks.readState.mockResolvedValue(state);
    mocks.getAuthSession.mockResolvedValue({ userId: 'someone-else' });
    const thrown = await load().catch(e => e);
    expect((thrown as Response).headers.get('Location')).toBe('/lti/notice?reason=expired');
    expect(mocks.bindableClassrooms).not.toHaveBeenCalled();
  });

  it('its issuer gets the screen', async () => {
    mocks.readState.mockResolvedValue(state);
    mocks.getAuthSession.mockResolvedValue({ userId: 'owner-1' });
    mocks.bindableClassrooms.mockResolvedValue([{ id: 'c1', name: 'Web Dev', slug: 'wd' }]);
    const data = (await load()) as { signedIn: boolean; classrooms: unknown[] };
    expect(data.signedIn).toBe(true);
    expect(data.classrooms).toMatchObject([{ id: 'c1', waiting: true }]);
  });

  it('its issuer with registration left to do finishes it and comes back', async () => {
    mocks.readState.mockResolvedValue(state);
    mocks.getAuthSession.mockResolvedValue({ userId: 'owner-1' });
    for (const user of [
      { email: 'prof@school.edu', emailVerified: false, name: 'Prof' },
      { email: 'prof@school.edu', emailVerified: true, name: null },
    ]) {
      mocks.findUser.mockResolvedValueOnce(user);
      const thrown = (await load().catch(e => e)) as Response;
      const to = new URL(thrown.headers.get('Location')!, 'https://app.test');
      expect(to.pathname).toBe('/registration');
      expect(to.searchParams.get('next')).toBe(`/lti/bind?state=${STATE}`);
    }
  });
});

describe('continue-as screen', () => {
  const claims = { name: 'Ada Lovelace', roles: { testUser: false } };
  const load = () => {
    const url = new URL(`https://app.test/lti/continue-as?state=${STATE}`);
    return continueAsLoader({ request: new Request(url), url } as never);
  };

  it('from the Join screen: names the Classmoji account it opens, masked', async () => {
    mocks.readState.mockResolvedValue({ claims, join: { linkId: 'link-1', userId: 'user-1' } });
    mocks.joinView.mockResolvedValue({
      classroomName: 'Web Dev',
      account: 'ad…@example.com',
      staffSee: 'your name and your Classmoji address',
    });
    const data = await load();
    expect(data.targetName).toBe('ad…@example.com');
    expect(mocks.joinView).toHaveBeenCalledWith({ claims, linkId: 'link-1', userId: 'user-1' });
  });

  it('from a launch: names the LMS learner', async () => {
    mocks.readState.mockResolvedValue({ claims });
    const data = await load();
    expect(data.targetName).toBe('Ada Lovelace');
    expect(data.own).toBe(false);
    expect(mocks.joinView).not.toHaveBeenCalled();
  });

  it('for the learner’s own sign-in: says what the class needs and that continuing signs out', async () => {
    mocks.readState.mockResolvedValue({ claims, own: true });
    expect((await load()).own).toBe(true);
    mocks.loaderData = {
      state: STATE,
      currentName: 'Ada',
      targetName: 'Ada Lovelace',
      own: true,
    };
    await render(ContinueAsScreen);
    expect(container.textContent).toContain('needs a Github or Gitlab account');
    expect(container.textContent).toContain('Continuing signs you out of Classmoji');
    expect(button('Continue')).toBeTruthy();
  });

  it('with no name on the sign-in: someone else only when it is not the learner’s own', async () => {
    const data = { state: STATE, currentName: null, targetName: 'Ada Lovelace' };
    mocks.loaderData = { ...data, own: true };
    await render(ContinueAsScreen);
    expect(container.textContent).toContain('You’re signed in to Classmoji.');
    expect(container.textContent).not.toContain('someone else');
    mocks.loaderData = { ...data, own: false };
    await render(ContinueAsScreen);
    expect(container.textContent).toContain('You’re signed in as someone else.');
  });
});

describe('bind screen modes', () => {
  const bindData = (modes: string[]) => ({
    signedIn: true,
    stateId: STATE,
    lms: { name: 'Prof', email: null, course: 'CS 1' },
    classrooms: [{ id: 'c1', name: 'Web Dev', modes, modeSet: false }],
  });

  it('offeredModes: LMS only first, and LMS only when none is named', () => {
    expect(offeredModes(['classmoji', 'lms_only'])).toEqual(['lms_only', 'classmoji']);
    expect(offeredModes(['classmoji'])).toEqual(['classmoji']);
    expect(offeredModes(undefined)).toEqual(['lms_only']);
    expect(offeredModes(['other'])).toEqual(['lms_only']);
  });

  it('both offered: asks, and posts the mode picked', async () => {
    mocks.loaderData = bindData(['lms_only', 'classmoji']);
    await render(BindScreen);
    expect(container.textContent).toContain('How will learners use Classmoji in Web Dev?');
    expect(container.textContent).toContain('(Github, Gitlab or email)');
    expect(container.textContent).toContain(
      "This can't be changed later; a course that wants the other needs a new Classmoji class."
    );
    expect(button('Link course').disabled).toBe(true);
    await click(container.querySelector<HTMLInputElement>('input[value=classmoji]')!);
    fetchMock.mockReturnValueOnce(answer({ ok: true }));
    await click(button('Link course'));
    expect(posted(0)).toEqual({
      path: '/api/auth/lti/bind',
      body: { state: STATE, classroomId: 'c1', mode: 'classmoji' },
    });
    expect(container.textContent).toContain('Waiting for approval');
  });

  it('names the class whose link waits, picked first, and posts another chosen', async () => {
    const data = bindData(['lms_only']);
    mocks.loaderData = {
      ...data,
      classrooms: [
        { ...data.classrooms[0], id: 'c0', name: 'Algorithms', waiting: false },
        { ...data.classrooms[0], waiting: true, waitingMine: true },
      ],
    };
    await render(BindScreen);
    expect(container.textContent).toContain(
      'The link to Web Dev is waiting for approval. You can choose another class.'
    );
    const radio = (id: string) => container.querySelector<HTMLInputElement>(`input[value=${id}]`)!;
    expect(radio('c1').checked).toBe(true);
    await click(radio('c0'));
    fetchMock.mockReturnValueOnce(answer({ ok: true }));
    await click(button('Link course'));
    expect(posted(0).body.classroomId).toBe('c0');
    expect(container.textContent).toContain('linked to Algorithms');
  });

  it('offers another class only for a request of one’s own, with another to choose', async () => {
    const data = bindData(['lms_only']);
    const web = { ...data.classrooms[0], waiting: true };
    const other = { ...data.classrooms[0], id: 'c0', name: 'Algorithms', waiting: false };
    for (const classrooms of [[{ ...web, waitingMine: true }], [other, web]]) {
      mocks.loaderData = { ...data, classrooms };
      await render(BindScreen);
      expect(container.textContent).toContain('The link to Web Dev is waiting for approval.');
      expect(container.textContent).not.toContain('You can choose another class.');
    }
  });

  it('one offered: shown fixed, and posted', async () => {
    mocks.loaderData = bindData(['classmoji']);
    await render(BindScreen);
    expect(container.querySelector('input[name=mode]')).toBeNull();
    expect(container.textContent).toContain('Classmoji accounts:');
    fetchMock.mockReturnValueOnce(answer({ ok: true }));
    await click(button('Link course'));
    expect(posted(0).body.mode).toBe('classmoji');
  });

  it('mode_changed: the screen loads again from the new state', async () => {
    mocks.loaderData = bindData(['lms_only']);
    await render(BindScreen);
    fetchMock.mockReturnValueOnce(answer({ refused: 'mode_changed', state: 'N'.repeat(32) }));
    await click(button('Link course'));
    expect(mocks.navigate).toHaveBeenCalledWith(`/lti/bind?state=${'N'.repeat(32)}`, {
      replace: true,
    });
    expect(container.querySelector('[role=alert]')?.textContent).toContain(
      'different learner-account mode'
    );
  });
});

describe('notices', () => {
  it.each([
    ['not_joined', "You didn't join"],
    ['signed_in_as_other', 'You signed in as someone else'],
    ['reported', 'Account unlinked'],
    ['staff_account', "This account can't open the class here"],
    ['act_as', "You're acting as another user in Canvas"],
    ['not_me', 'Nothing was opened'],
  ])('%s', async (reason, title) => {
    mocks.search = new URLSearchParams({ reason });
    await render(Notice);
    expect(container.querySelector('h1')?.textContent).toBe(title);
  });

  // Not `no-referrer`: the policy the pages that open a tab send, so no page
  // of a launch hands on one under which Coursera's launch form posts with
  // `Origin: null`.
  it('sends another site its host alone, never no-referrer', () => {
    expect(noticeHeaders()['Referrer-Policy']).toBe('strict-origin-when-cross-origin');
  });
});
