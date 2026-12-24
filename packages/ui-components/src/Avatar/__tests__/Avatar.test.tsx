// @vitest-environment jsdom
/**
 * Ported from webapp's UserAvatar.test.tsx (#374): the example students (and
 * any user whose avatar URL 404s, e.g. a deleted GitHub account) showed the
 * browser's broken-image icon forever, because the bare <img> had no error
 * handling. Draws initials for a user without a real picture: no image, the
 * database's generic DEFAULT_AVATAR_URL, or a URL that fails to load.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_AVATAR_URL } from '@classmoji/utils';
import { Avatar, avatarSeed } from '../Avatar.tsx';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const render = async (el: React.ReactElement) => {
  await act(async () => root.render(el));
};

describe('Avatar', () => {
  it('shows the picture when there is a real image', async () => {
    await render(<Avatar image="https://example.test/a.png" name="Sam Rivera" />);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('https://example.test/a.png');
  });

  it('treats the default avatar URL as no image', async () => {
    await render(<Avatar image={DEFAULT_AVATAR_URL} name="Sam Rivera" />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('SR');
  });

  it('skips words that do not start with a letter or digit', async () => {
    await render(<Avatar image={null} name="Avery (TA)" />);
    expect(container.textContent).toBe('A');
  });

  it('falls back to the login when there is no name', async () => {
    await render(<Avatar image={null} login="example-ta" />);
    expect(container.textContent).toBe('E');
  });

  it('gives a new image its own chance after an earlier one failed', async () => {
    await render(<Avatar image="https://example.test/dead.png" name="Sam Rivera" />);
    await act(async () => {
      container.querySelector('img')!.dispatchEvent(new Event('error'));
    });
    expect(container.querySelector('img')).toBeNull();

    await render(<Avatar image="https://example.test/live.png" name="Sam Rivera" />);
    expect(container.querySelector('img')?.getAttribute('src')).toBe(
      'https://example.test/live.png'
    );
  });
});

describe('avatarSeed', () => {
  it('seeds by user id only for someone with no login or slug', () => {
    expect(avatarSeed({ id: 'u-1', login: null })).toBe('u-1');
    expect(avatarSeed({ id: 'u-1', login: 'ada' })).toBe(null);
    expect(avatarSeed({ id: 't-1', slug: 'team-a' })).toBe(null);
    expect(avatarSeed(null)).toBe(null);
  });

  it('gives two same-named learners their own colours', async () => {
    // Ids picked to land on different colours (the hash is the component's).
    const colour = async (id: string) => {
      await render(<Avatar image={null} name="Sam Lee" seed={avatarSeed({ id })} />);
      return container.firstElementChild!.className.match(/bg-cat-\w+/)?.[0];
    };
    const first = await colour('learner-a');
    const second = await colour('learner-b');
    expect(first).toBeDefined();
    expect(first).not.toBe(second);
  });
});
