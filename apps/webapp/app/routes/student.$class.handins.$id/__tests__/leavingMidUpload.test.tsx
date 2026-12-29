// @vitest-environment jsdom
/**
 * Leaving a file upload assignment while its files upload: the upload and the
 * submission go on, posted to the assignment's own route and never to the page
 * the student is on by then, and that page says how it went. A reload or a
 * closed tab asks first, only while a submit is under way.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  createMemoryRouter,
  RouterProvider,
  useLoaderData,
  type ActionFunctionArgs,
} from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const show = vi.hoisted(() => vi.fn());
vi.mock('@classmoji/services', () => ({ ClassmojiService: {} }));
vi.mock('@classmoji/auth/refusal-audit', () => ({}));
vi.mock('@classmoji/ui-components', () => ({
  Pill: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
  useCallout: () => ({ show }),
}));
vi.mock('~/utils/helpers', () => ({}));
vi.mock('~/utils/auditActor.server', () => ({}));
vi.mock('~/utils/viewAudit.server', () => ({}));
vi.mock('~/utils/mutationRefusal.server', () => ({}));
vi.mock('~/utils/courseworkMaterials.server', () => ({}));
vi.mock('~/components/features/assignments/CourseworkMaterials', () => ({ default: () => null }));
vi.mock('~/components/features/handins/HandInFileViewer', () => ({ default: () => null }));
vi.mock('~/components/features/handins/SubmissionComments', () => ({ default: () => null }));
vi.mock('~/components/ui/display/Emoji', () => ({ default: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: HandInRoute, clientAction } = await import('../route');

const loaderData = (id: string) => ({
  classSlug: 'x',
  backLabel: 'Assignments',
  backTo: '/student/x/assignments',
  own: {
    assignment: {
      id,
      title: `Essay ${id}`,
      description: '',
      studentDeadline: null,
      gradesReleased: false,
    },
    extensionHours: 0,
    team: null,
    noTeam: false,
    submission: null,
  },
  materials: [],
  canSubmit: true,
  viewerId: 'stu-1',
  canComment: true,
  whyNot: null,
  acceptLink: null,
  filesAvailable: true,
});

let container: HTMLDivElement;
let root: Root;
/** What the assignment's own route answers, and every post made to any route. */
const serverAnswer = vi.fn();
const posts: { path: string; uploads: FormDataEntryValue[] }[] = [];
let finishUpload: (ok: boolean) => void;
/** Every loader fails while set, as with no connection. */
let offline = false;

const settle = () => act(async () => new Promise(resolve => setTimeout(resolve, 20)));

const start = async () => {
  const record = async ({ request }: ActionFunctionArgs) => {
    const form = await request.formData();
    posts.push({ path: new URL(request.url).pathname, uploads: form.getAll('upload') });
  };
  const router = createMemoryRouter(
    [
      {
        path: '/student/:class/handins/:id',
        loader: ({ params }) => loaderData(params.id!),
        action: args =>
          clientAction({
            ...args,
            serverAction: async () => {
              await record(args);
              return serverAnswer();
            },
          } as never),
        Component: () => {
          const data = useLoaderData();
          return (
            <HandInRoute
              {...({ loaderData: data } as never as Parameters<typeof HandInRoute>[0])}
            />
          );
        },
      },
      {
        path: '/student/:class/modules',
        loader: () => {
          if (offline) throw new TypeError('Failed to fetch');
          return null;
        },
        action: async args => {
          await record(args);
          return null;
        },
        Component: () => <p>Modules</p>,
      },
    ],
    { initialEntries: ['/student/x/handins/a-1'] }
  );
  await act(async () => root.render(<RouterProvider router={router} />));
  await settle();
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', { value: [new File(['hi'], 'essay.pdf')] });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const submit = [...container.querySelectorAll('button')].find(b => b.textContent === 'Submit')!;
  await act(async () => submit.click());
  await settle();
  return router;
};

/** Whether the browser would ask before a reload now. */
const asks = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

beforeEach(() => {
  show.mockReset();
  serverAnswer.mockReset().mockReturnValue({ ok: true, message: 'Submitted' });
  posts.length = 0;
  offline = false;
  const upload = new Promise<Response>(resolve => {
    finishUpload = ok => resolve(new Response(null, { status: ok ? 200 : 500 }));
  });
  vi.stubGlobal('fetch', (url: string) =>
    url.startsWith('/api/handin-upload/')
      ? Promise.resolve(
          Response.json({ ok: true, uploadId: 'up-1', uploadUrl: 'https://bucket.test/put' })
        )
      : upload
  );
  Element.prototype.scrollIntoView = () => {};
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('leaving a file upload assignment mid-upload', () => {
  it('still submits to the assignment, not to the page the student is on, and says so', async () => {
    const router = await start();
    expect(container.textContent).toContain('Uploading 1 of 1');
    await act(async () => router.navigate('/student/x/modules'));
    expect(container.textContent).toBe('Modules');

    finishUpload(true);
    await settle();

    expect(posts).toEqual([{ path: '/student/x/handins/a-1', uploads: ['up-1'] }]);
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({ variant: 'success', title: 'Essay a-1 submitted' })
    );
  });

  it('tells a failed upload on the page the student is on', async () => {
    const router = await start();
    await act(async () => router.navigate('/student/x/modules'));
    finishUpload(false);
    await settle();
    expect(posts).toEqual([]);
    expect(show).toHaveBeenLastCalledWith(
      expect.objectContaining({
        variant: 'error',
        title: 'Essay a-1 was not submitted',
        message: expect.stringContaining('Could not upload essay.pdf'),
      })
    );
  });

  it('tells a refused submission too', async () => {
    serverAnswer.mockReturnValue({ ok: false, error: 'It is graded.' });
    const router = await start();
    await act(async () => router.navigate('/student/x/modules'));
    finishUpload(true);
    await settle();
    expect(posts).toHaveLength(1);
    expect(show).toHaveBeenLastCalledWith(
      expect.objectContaining({
        variant: 'error',
        message: expect.stringContaining('It is graded.'),
      })
    );
  });

  it('shows nothing of one assignment on the next one opened', async () => {
    const router = await start();
    await act(async () => router.navigate('/student/x/handins/a-2'));
    await settle();
    expect(container.textContent).toContain('Essay a-2');
    expect(container.textContent).not.toContain('essay.pdf');
    finishUpload(true);
    await settle();
    expect(posts).toEqual([{ path: '/student/x/handins/a-1', uploads: ['up-1'] }]);
  });

  it('takes no second submit from the same assignment opened again until the first is done', async () => {
    const router = await start();
    await act(async () => router.navigate('/student/x/modules'));
    await act(async () => router.navigate('/student/x/handins/a-1'));
    await settle();
    expect(container.textContent).toContain('Your last submit is still going through');
    expect(container.querySelector('textarea')!.disabled).toBe(true);
    finishUpload(true);
    await settle();
    expect(posts).toHaveLength(1);
    expect(container.textContent).not.toContain('still going through');
    expect(container.querySelector('textarea')!.disabled).toBe(false);
  });

  it('keeps the page the student is on when they are offline, and says so there', async () => {
    serverAnswer.mockImplementation(() => {
      offline = true;
      throw new TypeError('Failed to fetch');
    });
    const router = await start();
    await act(async () => router.navigate('/student/x/modules'));
    finishUpload(true);
    await settle();
    expect(router.state.errors).toBeNull();
    expect(container.textContent).toBe('Modules');
    expect(show).toHaveBeenLastCalledWith(
      expect.objectContaining({
        variant: 'error',
        message: expect.stringContaining('could not be saved'),
      })
    );
    // The assignment takes a submit again.
    offline = false;
    await act(async () => router.navigate('/student/x/handins/a-1'));
    await settle();
    expect(container.querySelector('textarea')!.disabled).toBe(false);
  });

  it('asks before a reload while a submit is under way, wherever the student is', async () => {
    expect(asks()).toBe(false);
    const router = await start();
    expect(asks()).toBe(true);
    await act(async () => router.navigate('/student/x/modules'));
    expect(asks()).toBe(true);
    finishUpload(true);
    await settle();
    expect(asks()).toBe(false);
  });

  it('stays quiet for a student who stayed: the page shows its own receipt once', async () => {
    await start();
    finishUpload(true);
    await settle();
    expect(posts).toHaveLength(1);
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ title: 'Submission received' }));
  });
});
