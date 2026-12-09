/**
 * The chip color system's bordered "configured state" shape (see
 * packages/ui-components/DESIGN.md) — bordered rounded-rect, 5px radius,
 * lowercase, 0.7rem/500 — for a form's own Access and Status badges
 * (`forms/admin/list.tsx` and `forms/admin/builder.tsx`).
 *
 * Reads the shared hue tokens directly via `style`, not the real `.chip`
 * class: this app can't load components.css (see the tokens note in
 * app/styles/tailwind.css), so `HUE_TOKENS` below is the one place that maps
 * a hue name to its `var(--<hue>-*)` triple — add a hue here, not at each
 * call site.
 */

export type ChipTokens = { bg: string; ink: string; bord: string };

export const HUE_TOKENS = {
  mint: { bg: 'var(--mint-bg)', ink: 'var(--mint-ink)', bord: 'var(--mint-bord)' },
  indigo: { bg: 'var(--indigo-bg)', ink: 'var(--indigo-ink)', bord: 'var(--indigo-bord)' },
  honey: { bg: 'var(--honey-bg)', ink: 'var(--honey-ink)', bord: 'var(--honey-bord)' },
  neutral: {
    bg: 'var(--chip-neutral-bg)',
    ink: 'var(--chip-neutral-ink)',
    bord: 'var(--chip-neutral-border)',
  },
} as const satisfies Record<string, ChipTokens>;

export type Hue = keyof typeof HUE_TOKENS;

export function BorderedChip({
  tokens,
  children,
  className = '',
  ...rest
}: {
  tokens: ChipTokens;
  children: React.ReactNode;
  className?: string;
} & React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      className={`rounded-[5px] border px-[7px] py-[5px] text-[0.7rem] font-medium leading-none lowercase ${className}`}
      style={{ backgroundColor: tokens.bg, color: tokens.ink, borderColor: tokens.bord }}
      {...rest}
    >
      {children}
    </span>
  );
}

export default BorderedChip;
