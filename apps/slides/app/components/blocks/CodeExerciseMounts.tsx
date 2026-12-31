import { useEffect, useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { CodeExercise, type CodeExerciseRunner } from '@classmoji/ui-components/code-exercise';

import {
  CODE_EXERCISE_MOUNT_CLASS,
  exerciseOf,
  exerciseSaveId,
} from '~/utils/codeExerciseBlocks.ts';

/** Slide themes with light text on dark; the same list a code playground goes by. */
const DARK_THEMES = ['black', 'league', 'night', 'moon', 'dracula', 'blood'];

interface Shown {
  mount: HTMLElement;
  key: string;
  exercise: string;
  saveId: string;
  slide: number;
}

interface View {
  shown: Shown[];
  current: number;
  overview: boolean;
  /** The theme the deck is wearing, where it says so (not when presenting). */
  theme: string | null;
}

const EMPTY: View = { shown: [], current: 0, overview: false, theme: null };

/** The mounts made here, each with the key React keeps it by. */
const mounts = new WeakMap<Element, string>();
let made = 0;

/** Where an embed's exercise is drawn, made beside its script the first time. */
function mountOf(embed: Element): HTMLElement {
  const there = embed.querySelector<HTMLElement>(`:scope > .${CODE_EXERCISE_MOUNT_CLASS}`);
  if (there && mounts.has(there)) return there;
  // A copied slide brings a copy of what was drawn, which nothing keeps up.
  there?.remove();
  const mount = document.createElement('div');
  mount.className = CODE_EXERCISE_MOUNT_CLASS;
  // Reveal turns the slide on a swipe that starts anywhere else.
  mount.setAttribute('data-prevent-swipe', '');
  mounts.set(mount, String((made += 1)));
  embed.append(mount);
  return mount;
}

/** The deck as it stands: its exercises, and which slide is on screen. */
function readDeck(deckId: string): View {
  // Before Reveal has started, its highlighter still rewrites every code block.
  const reveal = document.querySelector('.reveal.ready');
  if (!reveal) return EMPTY;
  const slides = [...reveal.querySelectorAll('.slides section')].filter(
    section => !section.querySelector('section')
  );
  const shown: Shown[] = [];
  for (const embed of reveal.querySelectorAll('.slides .mojishell-embed')) {
    const exercise = exerciseOf(embed);
    if (exercise === null) continue;
    const mount = mountOf(embed);
    shown.push({
      mount,
      key: mounts.get(mount) ?? '',
      exercise,
      saveId: exerciseSaveId(deckId, embed),
      slide: slides.indexOf(embed.closest('section') as Element),
    });
  }
  return {
    shown,
    current: slides.findIndex(
      slide => slide.classList.contains('present') && !slide.closest('section.past, section.future')
    ),
    overview: reveal.classList.contains('overview'),
    theme: reveal.getAttribute('data-theme'),
  };
}

const same = (a: View, b: View) =>
  a.current === b.current &&
  a.overview === b.overview &&
  a.theme === b.theme &&
  a.shown.length === b.shown.length &&
  a.shown.every((one, index) => {
    const other = b.shown[index];
    return (
      one.mount === other.mount &&
      one.exercise === other.exercise &&
      one.saveId === other.saveId &&
      one.slide === other.slide
    );
  });

interface CodeExerciseMountsProps {
  deckId: string;
  /** Null where exercises show their title and code only. */
  runner: CodeExerciseRunner | null;
  /** The slide theme, which decides light or dark where the deck does not say. */
  slideTheme?: string;
}

/**
 * Draws the deck's code exercises. Reveal's slides are set as markup, outside
 * React, so this watches them and draws into each `.mojishell-embed` it finds.
 */
export default function CodeExerciseMounts({
  deckId,
  runner,
  slideTheme,
}: CodeExerciseMountsProps) {
  const [view, setView] = useState<View>(EMPTY);

  useEffect(() => {
    let frame = 0;
    const read = () => {
      frame = 0;
      const next = readDeck(deckId);
      setView(last => (same(last, next) ? last : next));
    };
    const observer = new MutationObserver(() => {
      if (!frame) frame = requestAnimationFrame(read);
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'data-cm-id', 'data-theme'],
    });
    read();
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [deckId]);

  const theme = view.theme ?? slideTheme;
  const scheme = theme && DARK_THEMES.includes(theme) ? 'dark' : 'light';
  useLayoutEffect(() => {
    for (const { mount } of view.shown) mount.dataset.ceScheme = scheme;
  }, [view, scheme]);

  return view.shown.map(({ mount, key, exercise, saveId, slide }) =>
    createPortal(
      <CodeExercise
        exercise={exercise}
        runner={runner}
        saveId={saveId}
        surface="slides"
        deck={{ slide, current: view.current, overview: view.overview }}
      />,
      mount,
      key
    )
  );
}
