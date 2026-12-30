# @classmoji/ui-components

Shared React components and the shared design system (CSS tokens, Tailwind
theme, fonts, `.btn` / `.pill` classes). Source-only: apps compile the
TypeScript and CSS themselves; there is no build step.

[`DESIGN.md`](DESIGN.md) is the reference for tokens, components and known
drift. Read it before changing anything visible. The rules for light and dark
mode are in [AGENTS.md](../../AGENTS.md), Coding Style.

## Exports

| Import | What it is |
|---|---|
| `@classmoji/ui-components` (`src/index.ts`) | `Panel`, `Pill`, `RolePill`, `LetterGradePill`, `Button`, `Avatar`, the callout system (`CalloutProvider`, `CalloutSlot`, `useCallout`), the icon set (`Icon`, `Icon*`), the categorical palette helpers, `Logo`, the Sandpack components and `uploadMultipart`. |
| `/logo` | `Logo` alone. |
| `/sandpack` | Sandpack embed, renderer and block (`src/Sandpack/`). |
| `/upload` | The multipart media upload client (`src/upload/`); browser bundles import this path. |
| `/media-options` | Video options UI and rules shared by pages and slides (`src/mediaOptions/`). |
| `/click-burst` | The click-burst effect (`src/clickBurst/`). |
| `/mojishell` | Runnable code exercises from the `vendor/mojishell` submodule (`src/mojishell/`). The path itself is a stand-in without exercises; `mojishellPlugin()` from `/mojishell/vite`, in the app's Vite config, swaps in the real entry for browser code when the submodule is populated. |
| `/styles/*` | The CSS files in `styles/`. |

`react`, `react-dom` and `framer-motion` are peer dependencies.

## Styles and which app loads them

| File | Contents |
|---|---|
| `styles/theme.css` | Tailwind `@theme`: the token-backed utility classes (`bg-panel`, `text-ink-0`, …). |
| `styles/tokens.css` | The raw CSS variables, light and dark. |
| `styles/fonts.css` | Font faces. |
| `styles/components.css` | `.btn` and `.pill`. |
| `styles/antd.css` | Ant Design overrides. |
| `styles/media-options.css` | Styles for `/media-options`. |

| App | Imports |
|---|---|
| `apps/webapp` | `theme.css` (`app/styles/tailwind.css`); `tokens.css`, `fonts.css`, `components.css`, `antd.css` (`app/styles/global.css`) |
| `apps/admin` | `theme.css`, `tokens.css`, `fonts.css`, `components.css` (`app/styles/tailwind.css`) |
| `apps/slides` | `tokens.css`, `components.css`, `media-options.css`, `antd.css` (`app/styles/tailwind.css`) |
| `apps/pages` | `media-options.css` only (`app/styles/tailwind.css`) |

So the token utility classes exist only in the webapp and admin; pages and
slides use `dark:` variants on stock Tailwind colours. `html { font-size: 17px }`
and the `@fontsource-variable/mona-sans` import are per-app (webapp and admin
each repeat them). Never copy these files into an app.

## Tests

`npm run test -- --filter=@classmoji/ui-components` from the root (Vitest, node
environment). The suite covers logic (upload client, Sandpack helpers, media
options, callouts); components are exercised in each app's own suite.
