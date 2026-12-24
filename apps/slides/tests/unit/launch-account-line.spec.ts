/**
 * A deck an LMS launch opened shows whose account the launch opened, and for
 * a regular account "This isn't my account": the webapp's page that asks
 * first, its link made for this launch (`t`) and coming back to the deck.
 *
 * `deckLaunchAccount` (what the deck's loader hands its viewer) runs with the
 * pairing service stubbed and the real report token; the account line is
 * rendered as it ships. The deck viewer's loader runs for real with its
 * imports stubbed (`importRouteWithStubs`): it hands `deckLaunchAccount` the
 * launch the slide access check read, and answers what it made.
 */
import { test, expect } from '@playwright/test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { reportTokenValid } from '@classmoji/auth/lti-report';
import LaunchAccountLine from '../../app/components/LaunchAccountLine.ts';
import { importWithStubs, stubModule } from '../helpers/dataRequest.helpers.ts';
import { callsTo, importRouteWithStubs, resetRouteStubs } from '../helpers/routeStubs.helpers.ts';

type Account = { name: string | null; masked: string | null; reportUrl: string | null };
type Load = (input: {
  launchId: string | null;
  userId: string | null;
  deckAddress: URL;
  webappUrl: string;
  slidesUrl: string | undefined;
}) => Promise<Account | null>;

type DeckLoader = (args: {
  request: Request;
  params: Record<string, string | undefined>;
}) => Promise<{ launchAccount: unknown }>;

const DECK = {
  id: '11111111-1111-4111-8111-111111111111',
  title: 'Deck',
  kind: 'DECK',
  classroom_id: 'class-1',
  content_path: 'slides/deck-x',
  is_draft: false,
  is_public: false,
  classroom: {
    id: 'class-1',
    slug: 'class-x',
    status: 'ACTIVE',
    content_repo: 'content',
    git_organization: { login: 'org', provider: 'GITHUB' },
  },
};

(globalThis as unknown as { __launchOnly: boolean }).__launchOnly = false;

const load = async () =>
  (
    await importWithStubs<{ deckLaunchAccount: Load }>(
      new URL('../../app/utils/launchAccount.server.ts?line', import.meta.url),
      {
        '@classmoji/services/lti-pairing': stubModule(`
export const launchAccountView = async () =>
  globalThis.__launchOnly
    ? { name: 'Tia Launch', launchOnly: true, masked: null }
    : { name: 'Tia Learner', launchOnly: false, masked: 'ti…@example.edu' };
`),
      }
    )
  ).deckLaunchAccount;

const INPUT = {
  launchId: 'launch-1',
  userId: 'user-1',
  deckAddress: new URL('http://10.0.0.5:6500/deck-1?lti_item=1'),
  webappUrl: 'https://app.example.test',
  slidesUrl: 'https://slides.example.test',
};

const render = (account: Account | null) =>
  renderToStaticMarkup(createElement(LaunchAccountLine, { account }));

test('a launch session: its name, the masked account and a report link made for this launch', async () => {
  const deckLaunchAccount = await load();
  const account = await deckLaunchAccount(INPUT);
  expect(account?.name).toBe('Tia Learner');
  expect(account?.masked).toBe('ti…@example.edu');
  const report = new URL(account!.reportUrl!);
  expect(report.origin + report.pathname).toBe('https://app.example.test/lti/report');
  // Back to the deck at its public address, its query kept.
  expect(report.searchParams.get('return')).toBe('https://slides.example.test/deck-1?lti_item=1');
  expect(reportTokenValid('launch-1', report.searchParams.get('t'))).toBe(true);
  expect(reportTokenValid('launch-2', report.searchParams.get('t'))).toBe(false);
  // Without a public address configured, the request's own origin.
  const local = await deckLaunchAccount({ ...INPUT, slidesUrl: undefined });
  expect(new URL(local!.reportUrl!).searchParams.get('return')).toBe(
    'http://10.0.0.5:6500/deck-1?lti_item=1'
  );
});

test('an account an LMS launch made gets its name and no report', async () => {
  (globalThis as unknown as { __launchOnly: boolean }).__launchOnly = true;
  try {
    const deckLaunchAccount = await load();
    expect(await deckLaunchAccount(INPUT)).toEqual({
      name: 'Tia Launch',
      masked: null,
      reportUrl: null,
    });
  } finally {
    (globalThis as unknown as { __launchOnly: boolean }).__launchOnly = false;
  }
});

test('any other viewer gets no account line', async () => {
  const deckLaunchAccount = await load();
  expect(await deckLaunchAccount({ ...INPUT, launchId: null })).toBeNull();
  expect(await deckLaunchAccount({ ...INPUT, userId: null })).toBeNull();
  expect(render(null)).toBe('');
});

test('the line names the account, and its report opens where the deck is, only for a regular account', () => {
  const regular = render({
    name: 'Tia Learner',
    masked: 'ti…@example.edu',
    reportUrl: 'https://app.example.test/lti/report?t=abc&return=x',
  });
  expect(regular).toContain('Tia Learner');
  expect(regular).toContain(' · ti…@example.edu');
  expect(regular).toContain(
    '<a data-lti-report="" href="https://app.example.test/lti/report?t=abc&amp;return=x"'
  );
  // The LMS frame's own navigation, never a new tab or the top window.
  expect(regular).not.toContain('target=');

  const launchOnly = render({ name: 'Tia Launch', masked: null, reportUrl: null });
  expect(launchOnly).toContain('Tia Launch');
  expect(launchOnly).not.toContain('data-lti-report');
  expect(launchOnly).not.toContain(' · ');
});

// MUTATION: hand `deckLaunchAccount` the session id, or drop `launchAccount`
// from the loader's answer → the report link stops working; this fails.
test('the deck viewer’s loader makes the line from the launch the slide check read', async () => {
  const route = await importRouteWithStubs<{ loader: DeckLoader }>(
    new URL('../../app/routes/$slideId/route.tsx?launch-account', import.meta.url),
    ['react-router', '@classmoji/utils/deck-back', '@classmoji/utils/return-path']
  );
  const made = { name: 'Tia Learner', masked: 'ti…@example.edu', reportUrl: 'https://r/x' };
  for (const launchId of ['launch-1', null]) {
    resetRouteStubs({
      'getPrisma().slide.findUnique': async () => DECK,
      assertSlideAccess: async () => ({
        canEdit: false,
        canPresent: false,
        canViewSpeakerNotes: false,
        membership: { role: 'STUDENT' },
        userId: 'student-1',
        accessGrantedVia: 'membership',
        frameResizeOrigins: null,
        launchId,
      }),
      deckLaunchAccount: async () => (launchId ? made : null),
    });
    const answer = await route.loader({
      request: new Request(`http://localhost/${DECK.id}?lti_item=deck`),
      params: { slideId: DECK.id },
    });
    expect(answer.launchAccount).toEqual(launchId ? made : null);
    const [call] = callsTo('deckLaunchAccount');
    expect(call.args[0]).toMatchObject({ launchId, userId: 'student-1' });
    const { deckAddress } = call.args[0] as { deckAddress: URL };
    expect(deckAddress.toString()).toBe(`http://localhost/${DECK.id}?lti_item=deck`);
  }
});
