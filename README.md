# ContextLock

ContextLock flags a Jira implementation when the Confluence section it depends on changes after a human last checked it. It is a Forge app (Jira required, Confluence optional). This repo holds the app code: engine, contract service, Forge adapters, resolvers, triggers, the UI Kit issue panel and the Custom UI dependency graph (Home, Dashboard, Dependency graph and Context Blast Radius).

**Status (2026-12-22):** version 2.0.0 is deployed to the Forge production environment. The installation link and testing instructions are in the Codegeist 2026 entry. ContextLock is not listed on the Atlassian Marketplace.

Context Blast Radius lists, for one authorized Confluence section, the issues you can already see that depend on it, with the stored change evidence and a link to review in Jira. It is a bounded, read-only preview. It can omit issues you are allowed to see, never says it is complete, and never invalidates, approves or scores anything.

This repository is a clean copy of the app code and its tests. Internal reports and earlier prototypes are not included, so a few code comments mention files that are not here.

**Unchanged context does not mean the code is correct.** It only means the pinned sources have not changed since the last human check.

## Run the tests

Requires Node.js 24 or later. Node runs the TypeScript files directly (type stripping) with its built-in test runner. Dependencies are pinned: the Forge runtime packages (`@forge/api`, `@forge/kvs`, `@forge/resolver`, `@forge/events`, `@forge/react`, `@forge/bridge`, React 18) plus `typescript`, `@types/node` and `@types/react` for type-checking.

```sh
npm ci            # install the pinned dependencies
npm test          # all test suites
npm run typecheck # tsc --noEmit, strict
```

The Custom UI has its own package. Install it once, then check and build it from `static/graph`:

```sh
cd static/graph
npm ci
npm run typecheck   # tsc --noEmit for the Custom UI
npm run build       # production bundle, written to static/graph/build (ignored by git)
npm run build:demo  # synthetic demo bundle, written to static/graph/build-demo; never deployed
```

Run `npm run build` before `forge deploy`, because the manifest serves `static/graph/build`.

## Layout

```
manifest.yml              Forge manifest: issue panel, global page, page-event trigger, hourly reconcile, read-only Rovo action and agent, entities, scopes
static/icons/             issue panel icon
src/index.ts              Forge handler exports (resolver, page events, reconcile)
src/anchoring/anchor.ts   section anchoring and comparison engine (pure, no Forge imports)
src/contract/             contract model, record validation, word diff, pure lifecycle,
                          storage interface + in-memory adapter, service orchestration
src/integration/          Confluence/permission ports and pure Confluence event/response mappers
src/forge/                Forge adapters: Custom Entity Store, product APIs + authorize(), resolvers, triggers
src/contract/graph.ts, dashboard.ts, blast.ts
                          read-only resolvers for the graph, Home/Dashboard and Context Blast Radius
src/ui/                   UI Kit issue panel (index.tsx) and its tested presentation logic (view-model.ts)
static/graph/             Custom UI (Vite, React, @xyflow/react): Home, Dashboard, Dependency graph, Blast Radius
test/                     node:test suites mirroring src/, against in-memory fakes
```

All tests run against in-memory fakes. They check ContextLock's own logic; they do not verify Forge storage, events, permissions, OAuth scopes or UI rendering.

## Context Blast Radius: what it does and does not claim

- Read-only. It writes no storage, adds no audit event and calls no write API. Rovo still exposes only the read-only status action.
- Every page and issue is authorized as the caller on each request. Hidden issues and hidden pages do not change any count, row or flag, and a restricted source shows a placeholder with no Blast Radius action.
- Bounded: 300 page-index rows, 25 issues, 40 searches, an 18 s budget and a 4 MB reply. Every successful result says some issues you can see may not be listed. "No dependants found" is a statement about this preview only.
- A follow-up issue key is shown only when Jira lets the caller browse that issue.
- Unchanged context does not mean the work is correct.

## Install and deploy (needs approval and an Atlassian developer account)

Requires Node.js 24 or later, the Forge CLI, and a Jira and Confluence development site. `manifest.yml` carries this project's `app.id`; to run your own copy, run `forge register` first, which replaces it.

```sh
forge login                        # in your own terminal; never paste tokens into chat
npm ci
cd static/graph && npm ci && npm run build && cd ../..
forge lint
forge deploy -e development
forge storage entities indexes list -e development   # wait until every index is ACTIVE
forge install -e development       # choose Jira first (required product), then run again for Confluence
```

After a later change to scopes or modules, run `forge install --upgrade -e development`.

## Engine API (`src/anchoring/anchor.ts`)

| Function | Purpose |
|---|---|
| `sections(body)` | Split storage-format XHTML into heading sections: path, occurrence, normalized text, SHA-256 |
| `capture(body, key, occurrence?)` | Anchor one section |
| `capturePage(body)` | Whole-page anchor, the fallback for pages without headings |
| `check(anchor, body)` | `unchanged` / `changed` / `relocated` / `ambiguous` / `anchor-lost` (with an optional suggestion), plus `lossy: true` when only the strict form differs |
