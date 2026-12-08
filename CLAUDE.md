# shipshape — working notes for agents

A Docker image update bot for a single-operator compose homelab: it polls registries,
has a model find and read the upstream changelog, ships what no hold stops (a merge commit
on the published branch, `GIT_BRANCH`, built in its own work clone -- there are no pull
requests), and deploys with a true `docker compose up -d`, verifying and rolling back. Server-rendered Hono JSX + htmx, SQLite, no client framework.

The manual is the documentation site in `docs/`
(<https://justmytwospence.github.io/shipshape/>); `README.md` is its front page; this
file is how to work on the code. The domain vocabulary lives in the `shipshape-ux`
skill — read it before changing anything user-facing rather than re-deriving the model
from the policy schema.

## Dev loop

```
npm run dev:ui      # sandbox UI dev server on :8081 (see below) -- use this, not `npm run dev`
npm run dev:ui -- --demo   # examples/demo and a seeded history: every page has rows; rebuilt each run
npm test            # node --test via tsx; needs git and the `docker compose` CLI on PATH
npm run typecheck   # tsc --noEmit over src/ and test/
npm run shots       # screenshot matrix, see "Look at it"
npm run db:baseline # after adding a migration to src/db/legacy.ts
```

`npm run dev:ui` (`bin/dev-ui.mjs`) builds a throwaway world in `.dev/`. By default that is an
empty database and an empty scratch git repository: the first-run state. `--repo <path>`
swaps in a `git archive` of a compose repository's HEAD (in a throwaway repo with no
remote) and `--db <file>` an **online-backup copy** of a real SQLite database (never the
file itself: it is WAL and its owner is still writing to it). It sets `SHIPSHAPE_UI_DEV=1`,
which stops the scheduler from starting, deletes every credential from the environment and
points `DOCKER_HOST` at nothing.

The app answers only its trusted proxy, with a user header, and has no development bypass.
So `dev:ui` runs the app on port+1 and a small proxy on :8081 that adds `Remote-User: dev`:
browse :8081, never :8082. A POST must carry the origin the app was told (`--origin`,
default `http://127.0.0.1:8081`). Behind an SSH tunnel you browse `http://localhost:8081`, so
start it with `--origin http://localhost:8081` or every button answers 403.

**Never point a dev server at a real checkout.** `POST /settings` commits into
`REPO_DIR`, and a configured `REPO_DIR` + `GITHUB_REPO` arms the scheduler: git sync,
GitHub polling, container recreation. That is not a dev server, it is a second production
instance.

## Signing in

The app has two sign-in modes (`src/web/auth/`): its own password
(`SHIPSHAPE_PASSWORD`) and a trusted reverse proxy (`SHIPSHAPE_TRUSTED_PROXY` +
`SHIPSHAPE_ALLOWED_USER`). With neither, every route but `/health` and the static files
answers the setup page. There is no development or test bypass and there must never be
one: `dev:ui` runs proxy mode behind its own small proxy, and tests set the
environment before `createApp()`.

## Look at it

Structure is testable; layout has to be looked at. Two regressions shipped here that the
tests could not see — a sticky header that did not stick, a flex chain that clipped the
page — which is why `bin/shots.mjs` exists.

Every UI change gets a screenshot pass at **phone and desktop, light and dark**, on the
routes it touched:

```
node bin/shots.mjs --label my-change --routes / /updates          # dev server on :8081
node bin/shots.mjs --label after --compare baseline               # side-by-side sheet
node bin/shots.mjs --base https://shipshape.example.org --cdp http://127.0.0.1:9222 --label prod
```

The last form is for a deployed instance. It answers only its own reverse proxy, so a bare
headless Chrome gets a 403: point `--cdp` at a Chrome that is already signed in to it, and
`--base` at the address that browser uses.

It needs a CDP endpoint. This host is headless, so run one in a container that shares the
host's network (CDP stays bound to 127.0.0.1):

```
docker run -d --rm --name ss-chrome --network host --shm-size=1g \
  -v "$PWD/bin/shots-fonts.conf:/etc/fonts/local.conf:ro" \
  gcr.io/zenika-hub/alpine-chrome:124 --no-sandbox --disable-gpu \
  --disable-dev-shm-usage --remote-debugging-port=9222 --hide-scrollbars about:blank
```

(The fonts file matters: without it the image resolves every family to a CJK face and
the text renders letter-spaced, which looks like a layout bug and is not.)

Use `--demo` for screenshots. It is the only sandbox whose pages all have rows, and its
update ids are fixed (2 is a decision with breaking changes, 8 a rollback). `--before <js>`
runs in the page before the capture (open a dialog with
`document.getElementById('confirm-ship-2').showModal()`), and `--name <file>` names a single
shot. The landing set lives in `docs/src/assets/screenshots/`; regenerate it with the
commands in that directory's README.

Stop it when the shots are done (`docker stop ss-chrome`; `--rm` removes it). Left running,
an idle headless Chrome burns ~10% of a core: the last one sat there for six weeks.

Each shot runs layout probes and the contact sheet flags them: horizontal overflow,
nested scroll regions and interactive targets under 44px on the **phone** shots, and
`rowsVisible` — how many list rows fit on screen — on all of them. Treat a new flag as
a regression, and a drop in `rowsVisible` on a list page as one too (Inbox, Updates and
Services should show 20+ rows at 1440×900 and ~15 on a phone). `.shots/baseline` is the
pre-redesign UI — keep it.

**Polypane** is the better tool when you are at a desktop machine, because it shows every
breakpoint at once and it is a real browser with a real session. It runs there, not on a
headless dev host, so it needs a tunnel:

```sh
# on the desktop
open -a Polypane --args --remote-debugging-port=5858
ssh -N -R 5858:127.0.0.1:5858 -L 8081:127.0.0.1:8081 <dev-host>   # keep open
```

Then `curl -sf --max-time 2 http://127.0.0.1:5858/json/version` answers on the dev host,
and the `chrome-devtools` MCP server drives it; otherwise use `chrome-headless` or
`bin/shots.mjs`. Browse `http://localhost:8081` and start `dev:ui` with
`--origin http://localhost:8081`. If Polypane holds a signed-in session to a real
deployment, treat it as the operator's browser: look, do not click through destructive flows.

## The interface

daisyUI 5 on Tailwind v4 (`src/styles/app.css` → `public/app.css`, built by `npm run css`).

- Reach for a daisyUI component first, Tailwind utilities second, bespoke CSS in
  `@layer components` last. Colours come from theme tokens (`bg-base-100`,
  `text-base-content`, `badge-success`) — never a raw hex, never an inline style.
- **Class names must be literal in the source.** Tailwind only emits what it can see, so
  `` `badge-${kind}` `` silently produces no CSS. Keep whole class strings in maps.
  `test/web/views.test.tsx` fails the build on any class that is not in the built CSS.
- **It is an application frame, not a page.** At `lg` the viewport is the frame: sidebar,
  one toolbar row, then a list and a detail pane (`Split` in `shell.tsx`) that scroll
  independently. Below `lg` the same DOM is an ordinary document — only the page scrolls,
  a row navigates to its own URL, and the toolbar's filter strip scrolls sideways. So
  every fixed height and every `overflow-*` on the frame is `lg:`-prefixed; a test fails
  on any that is not.
- **Detail lives in `#pane`; confirmations are still `<dialog>`s.** A row is `<a href
  data-row hx-get=…/panel hx-target="#pane" hx-push-url=…>`; the URL it pushes carries
  `?list=…` and the filters, and `/updates/:id?list=…` renders the same page turned
  inside out (list beside a filled pane; pane alone on a phone), so back and reload
  always land on something the server drew whole (`historyCacheSize: 0`). Which of the
  two behaviours a click gets is decided by a capture-phase listener in `app.js` — not by
  a `click[matchMedia(…)]` trigger filter, because htmx cancels an anchor's default
  action *before* it evaluates the filter, which left the phone with rows that did
  nothing.
- Density is the point. 13px body / 11px small (`@theme` in `app.css`; the root stays
  16px so daisyUI's control sizes hold), 36px rows at `lg` and ~48px two-line rows on a
  phone, dividers rather than a card per item, sticky 28px group headers, filters as
  `tabs tabs-box tabs-xs` radios (never the hover-reveal `filter`). A verb pressed in a
  row asks for the row back (`?view=row&list=…`); pressed in the pane, the pane
  (`view=detail`) — the sentence goes in the toast.
- Dialogs are `<dialog>` (`modal modal-bottom sm:modal-middle`), never a checkbox drawer:
  focus trap, Escape and backdrop dismissal come free and work on iOS.
- The phone is the primary target: 44px touch targets (`.tap`, which relaxes at `lg`),
  `env(safe-area-inset-*)` honoured at the bottom (dock, action bar) and the sides in
  landscape, and no information that exists only in a `title` attribute — touch has no
  hover.
- Text is never fainter than `opacity-70` (AA on both themes); icons may be. Times are
  `<time datetime data-format>` and `app.js` renders them in the server's zone
  (`<html data-tz>`).
- The theme is resolved before first paint by a small inline script from
  `localStorage['shipshape-theme']` (`auto | light | dark`); `auto` removes `data-theme`
  and lets daisyUI's `--prefersdark` follow the OS.
- Fetch current daisyUI 5 / Tailwind 4 docs with context7 rather than recalling v3/v4
  class names; the v4→v5 renames are extensive (`btm-nav`→`dock`, `card-bordered`→
  `card-border`, `form-control`→`fieldset`, `input-bordered` removed…).
- The docs site uses the same palette (`docs/src/styles/global.css`); change both when
  the theme's primary changes.

## htmx contracts

Some behaviour depends on markup *shape*, which the type checker cannot see and a restyle
breaks silently. `test/web/views.test.tsx` and `test/web/routes.test.tsx` encode those invariants — read them
before touching views. The load-bearing ones:

- A row is an `<a href>` that htmx upgrades on desktop; never a `<tr>` with a handler.
- The pane (`#pane`) and the toast container live **outside** every polled or swapped
  region, or a swap deletes the element mid-interaction; there is exactly one of each per
  page and none in a fragment.
- The row and the pane for the same update have different ids (`upd-N`, `upd-N-detail`);
  a verb's `hx-target` is whichever it sits in.
- Polling attributes are only rendered while the thing is actually in flight, so the poll
  stops itself.
- A request a poll made (`hx-trigger` with `every`) never raises a toast. A failure shows the
  connection banner (`#conn`), which the next successful request hides.
- htmx does not swap on a 4xx: an action that fails returns 200 with the unchanged
  fragment and a warning toast (`HX-Trigger`).

## Upstream links and release notes

Which repository an image comes from, and what its release notes say, feed detection (the
prerelease stream), the review and the screen, merge commit
bodies and three pages. It went wrong in every one of those places separately before it was pulled
into one place, so keep it there:

- **One accessor.** `sourceFor` / `sourceForSync` in `src/resolver/index.ts` apply labels
  and the cache together. Nothing outside `src/resolver/` reads the `resolutions` table or
  the `source_label` / `changelog_label` columns; `test/resolver-boundary.test.ts` fails on
  a new reader.
- **One version key.** Match an image tag, a release name, a changelog heading or a file
  name through `versionKey` / `inRange` in `src/versions/key.ts`, never by stripping a `v`
  by hand. It already knows variants, LinuxServer builds, `pkg@1.2.3`, `version-` prefixes,
  dash-encoded versions and floating tags.
- **A failure to look is never `none`.** A rate limit, a timeout or a Hub budget stop is
  recorded as an error and retried with backoff. Only a clean answer is written as "nothing
  found", and a repository already found survives a failed lookup.
- **Bump `RESOLVER_VERSION`** (`src/resolver/types.ts`) whenever tier logic changes, so
  rows written by the old logic are looked at again.
- **Upstream calls go through the clients**: `src/upstream/github.ts` (classified failures,
  ETag cache) and `src/upstream/safe-fetch.ts` for any link an operator typed, which must
  never reach an address inside the lab. Tests use `test/helpers/http.ts` — `mockFetch`
  plus `assertAllMocked`, which catches the call a degrading caller would otherwise swallow
  — and mock DNS with `t.mock.method(dns.promises, 'lookup', …)`.
- **Measure before changing a tier.** `npm run resolve-report -- --dry-run --why` shows
  what a fresh look would find for every watched image without writing anything
  (`--allow-billed` includes the Docker Hub walk, `--without-overrides` shows what the
  curated map is still for). Run it against an online backup of the database, or in the
  container as `node dist/bin/resolve-report.js`.
- **The curated map is the last resort.** Add an entry only when no tier can find the
  repository; remove one when `--without-overrides` finds the same repository with
  certainty.

## Documentation

`docs/` is an Astro Starlight site with its own `package.json`; it deploys to GitHub
Pages from `main` (`.github/workflows/docs.yml`).

```
npm --prefix docs ci
npm run docs:dev      # http://localhost:4321/shipshape/
npm run docs:build    # fails on any broken internal link
```

- A change a user can see updates the page that states it, in the same commit:
  behaviour in `concepts/`, a task in `guides/`, every variable, label, policy key,
  endpoint and command in `reference/`. `test/docs-reference.test.ts` fails when an
  environment variable, a `shipshape.*` label or a policy key is missing from its
  reference page, and when a docs link in the code points at a page or heading that
  does not exist.
- Links in Markdown are absolute with the base and a trailing slash
  (`/shipshape/guides/forks/`); in `.astro` components, build them from
  `import.meta.env.BASE_URL`. Images live in `docs/src/assets/` and are referenced
  relatively. Example files and the starter policy are imported (`?raw`), never
  pasted.
- Every page has a `description` (search, `llms.txt`, the OG image).
- The landing screenshots are regenerated from `npm run dev:ui -- --demo` with the
  commands in `docs/src/assets/screenshots/README.md`.
- The headings `## When a rebase conflicts` and `## Retiring a fork` in
  `guides/forks.mdx` are link targets from the code; do not rename them.

## Raycast extension

`raycast/` is a standalone Raycast extension (its own `package.json`, `package-lock.json`,
ESLint and Prettier, MIT), a client of the MCP server only: it never touches Docker. biome,
tsc and the image ignore it. Use npm there, and keep logic without `@raycast/api` in
`src/lib`, tested with `npm test` (node:test with type stripping: explicit `.ts` imports, no
enums or parameter properties). Before committing a change there: `npm test`, `npm run lint`,
`npx ray build -e dist -I`; CI's `raycast` job runs the same. A change to an MCP tool's
arguments or result updates `raycast/src/lib/types.ts` and its fixtures in the same commit.
The maintainer's Macs install it from a pinned commit (dotfiles `raycast.json`).

## Boundaries the tests enforce

- `test/layering.test.ts`: nothing outside `src/web` imports it; views are imported
  only from `src/web`.
- `test/resolver-boundary.test.ts`: only `src/resolver/` reads resolutions and labels.
- `test/llm-client.test.ts`: only `src/analyze/client.ts` builds a model client or reads
  a model credential.
- `test/docs-reference.test.ts`: the reference pages match the code.

## Getting a change running

A change is not done when it is committed; it is done when it is running.

```
# from the primary checkout of the compose repository that runs shipshape, never a
# worktree -- compose resolves relative volume paths and the project name from the
# checkout it runs in
docker compose -f <stack>/docker-compose.yaml up -d --build
curl -s http://<container-ip>:8080/health
```

Find the address with
`docker inspect shipshape --format '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}'`.
If the compose repository carries this repository as a submodule, commit the new pointer
there. shipshape excludes its own stack, so it never updates itself -- that rebuild is
always by hand.

## Releasing

Releases are tags on main; GitHub Actions builds and publishes everything else.

```
npm run release -- 0.3.0         # typecheck + test, bump, CHANGELOG.md from git-cliff,
                                 # commit "chore(release): v0.3.0", tag v0.3.0
git tidy                         # read it; the release commit is the last one
git push origin main --follow-tags
gh run watch                     # release.yml: checks, then ghcr.io/justmytwospence/shipshape
                                 # :0.3.0, :0.3, :latest, attestation, GitHub release
```

Every push to main that passes CI is also published as `:edge` and `:sha-<short>`. A
`fix(security): ...` commit is listed under Security in the notes; `feat!:` / `refactor!:`
under Breaking. While on 0.x, a breaking change bumps the minor.
