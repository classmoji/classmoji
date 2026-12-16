import { forwardRef } from 'react';
import type { HTMLAttributes } from 'react';
import { Pill, type PillHue } from '../Pill/Pill.tsx';

const LETTER_HUE: Record<string, PillHue> = {
  A: 'mint',
  B: 'indigo',
  C: 'honey',
  D: 'amber',
  E: 'rose',
  F: 'rose',
};

/** The hue for a letter grade, by its base letter (so "A-"/"A+" match "A"). */
export function letterGradeHue(letter: string): PillHue {
  return LETTER_HUE[letter.charAt(0).toUpperCase()] ?? 'neutral';
}

export interface LetterGradePillProps extends HTMLAttributes<HTMLSpanElement> {
  letter: string;
}

/** A letter grade as a Pill, in the letter grade mapping table's colors. */
export const LetterGradePill = forwardRef<HTMLSpanElement, LetterGradePillProps>(
  function LetterGradePill({ letter, ...rest }, ref) {
    return (
      <Pill ref={ref} hue={letterGradeHue(letter)} {...rest}>
        {letter}
      </Pill>
    );
  }
);

LetterGradePill.displayName = 'LetterGradePill';
