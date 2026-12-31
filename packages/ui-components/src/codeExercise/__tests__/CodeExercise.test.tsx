// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeExerciseRunner } from '../runner.ts';

const seam = vi.hoisted(() => ({
  available: true,
  release: null as { id: string; site: string; preview: string } | null,
  load: vi.fn(),
  client: vi.fn(),
  registries: vi.fn(),
  sandboxes: [] as Array<Record<string, unknown>>,
}));

vi.mock('@classmoji/ui-components/mojishell', () => ({
  get mojishellAvailable() {
    return seam.available;
  },
  get mojishellRelease() {
    return seam.release;
  },
  loadMojishell: seam.load,
}));

const EXERCISE = JSON.stringify({
  format: 'mojishell.exercise',
  formatVersion: 1,
  id: 'stored-id',
  revision: 3,
  title: 'Greet a friend',
  files: [
    { path: 'main.js', content: 'greet();', role: 'starter' },
    { path: 'check.js', content: 'SECRET', role: 'hidden' },
  ],
});

const runner: CodeExerciseRunner = {
  release: 'abc',
  site: 'https://runner.example',
  preview: 'https://preview.example',
  origins: ['https://app.example', 'https://pages.example', 'https://slides.example'],
  tokenUrl: '/token?page=1',
  user: 'user-1',
};

let host: HTMLElement;
let root: Root;
type Module = typeof import('../index.ts');
let ui: Module;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.resetModules();
  seam.available = true;
  seam.release = null;
  seam.sandboxes = [];
  seam.client.mockReset().mockReturnValue({});
  seam.registries.mockReset().mockImplementation((options: unknown) => ({ options }));
  seam.load.mockReset().mockResolvedValue({
    Sandbox: (props: Record<string, unknown>) => {
      seam.sandboxes.push(props);
      return <div data-testid="sandbox" />;
    },
    createSandboxRegistry: seam.registries,
    loadRunner: async () => ({ createFrameRunnerClient: seam.client }),
  });
  ui = await import('../index.ts');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Props = Parameters<Module['CodeExercise']>[0];
const show = (props: Partial<Props> = {}) =>
  act(async () =>
    root.render(
      <ui.CodeExercise exercise={EXERCISE} runner={runner} saveId="page:1:b" {...props} />
    )
  );
const sandbox = () => host.querySelector('[data-testid="sandbox"]');
const button = (name: string) =>
  [...host.querySelectorAll('button')].find(element => element.textContent === name);

describe('CodeExercise', () => {
  it('renders the title and shown code on a server, whatever the runner', () => {
    const html = renderToString(
      <ui.CodeExercise exercise={EXERCISE} runner={runner} saveId="page:1:b" />
    );
    expect(html).toContain('Greet a friend');
    expect(html).toContain('greet();');
    expect(html).not.toContain('SECRET');
    expect(seam.load).not.toHaveBeenCalled();
  });

  it('runs where there is a runner, kept under the block, not the stored id', async () => {
    await show();
    expect(sandbox()).not.toBeNull();
    const [props] = seam.sandboxes;
    expect(props.exercise).toMatchObject({ id: 'page:1:b', revision: 3 });
    expect(props.options).toEqual({ user: 'user-1' });
  });

  it('on a deck, is as awake as its slide is near', async () => {
    const deckLevel = vi.fn().mockReturnValue('active');
    seam.load.mockResolvedValue({ ...(await seam.load()), deckLevel });
    await show({ deck: { slide: 2, current: 1, overview: false } });
    expect(deckLevel).toHaveBeenLastCalledWith(2, expect.objectContaining({ current: 1 }));
    expect(seam.sandboxes.at(-1)?.live).toBe('active');
  });

  it('shows the code and loads nothing without a runner', async () => {
    await show({ runner: null });
    expect(sandbox()).toBeNull();
    expect(host.textContent).toContain('greet();');
    expect(seam.load).not.toHaveBeenCalled();
  });

  it('shows the code where this build has no Mojishell', async () => {
    seam.available = false;
    await show();
    expect(seam.load).not.toHaveBeenCalled();
    expect(ui.canRun(runner)).toBe(false);
  });

  it('shows the code when no release is known to ask for', async () => {
    await show({ runner: { ...runner, release: null } });
    expect(seam.load).not.toHaveBeenCalled();
  });

  it('asks for this build’s release at the sites in its record, and at no others', async () => {
    const { site, preview } = runner;
    const deployed = { ...runner, release: null };
    seam.release = { id: 'built', site: 'https://other.example', preview };
    expect(ui.canRun(deployed)).toBe(false);
    seam.release = { id: 'built', site, preview: 'https://other.example' };
    expect(ui.canRun(deployed)).toBe(false);
    await show({ runner: deployed });
    expect(seam.load).not.toHaveBeenCalled();

    seam.release = { id: 'built', site, preview };
    expect(ui.canRun(null)).toBe(false);
    await show({ runner: { ...deployed } });
    await seam.registries.mock.calls[0][0].runner();
    expect(seam.client.mock.calls[0][0].release).toEqual({ id: 'built', site, preview });
  });

  describe('in a frame', () => {
    const framedBy = (...origins: string[]) =>
      Object.defineProperty(window.location, 'ancestorOrigins', {
        value: origins,
        configurable: true,
      });
    afterEach(() => {
      delete (window.location as { ancestorOrigins?: unknown }).ancestorOrigins;
    });

    it('runs in this deployment’s own apps, one in another', async () => {
      framedBy('https://pages.example', 'https://app.example');
      expect(ui.canRun(runner)).toBe(true);
      await show();
      expect(sandbox()).not.toBeNull();
    });

    it('shows the code when any other site holds the frame', async () => {
      framedBy('https://app.example', 'https://lms.example');
      expect(ui.canRun(runner)).toBe(false);
      await show();
      expect(sandbox()).toBeNull();
      expect(host.textContent).toContain('greet();');
      expect(seam.load).not.toHaveBeenCalled();
    });
  });

  it('contains an exercise it cannot read', async () => {
    await show({ exercise: 'nonsense' });
    expect(sandbox()).toBeNull();
    expect(host.textContent).toContain('can’t be shown');
  });

  it('keeps the code up when the editor cannot be loaded, and tries again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    seam.load.mockRejectedValueOnce(new Error('offline'));
    await show();
    expect(host.textContent).toContain('greet();');
    expect(host.textContent).toContain('could not be loaded');
    await act(async () => button('Try again')?.click());
    expect(sandbox()).not.toBeNull();
    expect(host.textContent).not.toContain('could not be loaded');
  });

  it('gives the reader changed code a sandbox of its own, renumbered or not', async () => {
    let made = 0;
    seam.load.mockResolvedValue({
      ...(await seam.load()),
      Sandbox: function Sandbox({ exercise }: { exercise: { files: { content: string }[] } }) {
        const [start] = useState(() => `${(made += 1)} ${exercise.files[0].content}`);
        return <div data-testid="sandbox">{start}</div>;
      },
    });
    await show();
    await show();
    expect(sandbox()?.textContent).toBe('1 greet();');
    await show({ exercise: EXERCISE.replace('greet();', 'wave();') });
    expect(sandbox()?.textContent).toBe('2 wave();');
  });

  it('shows an author the code and an Edit button, and loads nothing', async () => {
    const onEdit = vi.fn();
    await act(async () =>
      root.render(<ui.CodeExerciseForAuthor exercise={EXERCISE} onEdit={onEdit} />)
    );
    expect(host.textContent).toContain('Greet a friend');
    expect(host.textContent).toContain('greet();');
    expect(seam.load).not.toHaveBeenCalled();
    await act(async () => button('Edit')?.click());
    expect(onEdit).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(button('Edit'));

    await act(async () =>
      root.render(<ui.CodeExerciseForAuthor exercise={EXERCISE} onEdit={null} />)
    );
    expect(button('Edit')).toBeUndefined();
  });

  it('keeps typing from whatever is around it', async () => {
    const outside = vi.fn();
    document.addEventListener('keydown', outside);
    await show();
    sandbox()?.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }));
    document.removeEventListener('keydown', outside);
    expect(outside).not.toHaveBeenCalled();
  });

  it('on a slide, lets the keys that turn slides go on, unless someone is typing', async () => {
    seam.load.mockResolvedValue({
      ...(await seam.load()),
      Sandbox: () => (
        <>
          <button data-testid="run" />
          <div className="cm-editor">
            <div data-testid="typing" />
          </div>
        </>
      ),
    });
    await show({ surface: 'slides' });
    const heard: string[] = [];
    const outside = (event: KeyboardEvent) => heard.push(event.key);
    document.addEventListener('keydown', outside);
    const press = (on: string, key: string, more = {}) =>
      host
        .querySelector(`[data-testid="${on}"]`)
        ?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...more }));
    for (const key of ['ArrowRight', 'PageDown', 's', 'Escape', ' ']) press('run', key);
    press('run', 'ArrowLeft', { metaKey: true });
    for (const key of ['ArrowRight', 'PageDown']) press('typing', key);
    document.removeEventListener('keydown', outside);
    expect(heard).toEqual(['ArrowRight', 'PageDown']);
  });
});

describe('the runner connection', () => {
  it('is made once for a document, and asks the latest page for its tokens', async () => {
    const fetched = vi.fn(async () => Response.json({ token: 'a.b.c' }));
    vi.stubGlobal('fetch', fetched);
    await show();
    await show({ runner: { ...runner, tokenUrl: '/token?page=2' }, saveId: 'page:2:b' });
    expect(seam.registries).toHaveBeenCalledTimes(1);

    await seam.registries.mock.calls[0][0].runner();
    const { release, tokens } = seam.client.mock.calls[0][0];
    expect(release).toEqual({ id: 'abc', site: runner.site, preview: runner.preview });
    await expect(tokens()).resolves.toBe('a.b.c');
    expect(fetched).toHaveBeenCalledWith('/token?page=2', expect.anything());
  });

  it('fails when the page refuses a token', async () => {
    vi.stubGlobal('fetch', async () => new Response('no', { status: 403 }));
    await show();
    await seam.registries.mock.calls[0][0].runner();
    await expect(seam.client.mock.calls[0][0].tokens()).rejects.toThrow('403');
  });
});
