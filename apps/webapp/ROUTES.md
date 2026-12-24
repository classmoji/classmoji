# Route naming

Routes are file-system flat routes (`@react-router/fs-routes`, wired in
`app/routes.ts`). Each route is a folder named for its URL, with `route.tsx`
(or `route.ts` for a resource route with no component) inside it; loaders,
actions, components and `__tests__/` for that route are co-located in the
folder. `api.auth.$.ts` is the one route registered by hand, ahead of the rest.

In a folder name a `.` is a `/`, `$name` is a URL param, a leading `_` makes a
pathless layout, and a trailing `_` on a segment (`$class_`, `assignments_`)
keeps the URL but opts the route out of that segment's layout.

| Prefix | URL | Who it is for |
| --- | --- | --- |
| `admin.$class.*` | `/admin/:class/...` | the classroom owner; `admin.$class/route.tsx` is the layout |
| `teacher.$class_.*` | `/teacher/:class/...` | teachers; most re-export an existing route |
| `assistant.$class_.*` | `/assistant/:class/...` | assistants; most re-export an existing route |
| `student.$class.*` | `/student/:class/...` | students |
| `_user.*` | `/settings/...`, `/create-classroom`, `/select-organization` | a signed-in user outside any classroom |
| `api.*` | `/api/...` | resource routes called by fetchers and other services |
| `feedback.*` | `/feedback/...` | the platform feedback board |

A role-prefix route that serves an existing screen re-exports it instead of
copying it, for example `assistant.$class_.quizzes/route.tsx`:

```ts
export { loader, action, default } from '../admin.$class.quizzes/route';
```

The rules behind this (which gate each prefix needs, when to re-export
`action`, why a layout loader is not a mutation boundary) are in
[`AGENTS.md`](../../AGENTS.md): Cross-Role Route Patterns and
Authorization Patterns. Check the other role prefixes before adding a route;
the screen may already exist.
