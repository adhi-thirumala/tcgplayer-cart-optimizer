# TCGplayer Cart Optimizer

A Chrome and Firefox extension (including Firefox for Android 142+) that rebuilds your TCGplayer cart for the lowest total price,
shipping included. Most sellers charge $1.49 under a $5 subtotal and ship free above it, so buying
a whole cart from a few sellers usually costs far less than buying each card at its lowest price.

1. Put the cards you want in your TCGplayer cart (any sellers, any printings).
2. Click the toolbar button on a TCGplayer tab, then **Optimize cart** in the popup.
3. The popup shows the savings and package count; click **Replace my cart with this** to apply.
   The work runs in the background, so you can close the popup and come back for the result.
4. For more control, click **Full page ↗**: edit quantities, review the per-seller plan, exclude
   sellers, and set rating and condition filters. Printings with identical card text are merged,
   for example every *Black Belt's Training*; tick **Exact printing only** for a printing you want,
   such as an illustration rare. Options saved there apply to the popup too.

Editing your cart on TCGplayer (any tab) reloads it in the optimizer automatically; during an
optimize, the reload waits until the plan is ready. A reload resets quantities you changed and
discards the current plan, as **Reload cart** does. The result screen after replacing your cart
does not reload; **Optimize again** reads the cart afresh.

The extension needs no account, server, or API key. It calls TCGplayer's website APIs from your
TCGplayer tab, solves the purchase locally with Rust and [HiGHS](https://highs.dev)
compiled to WebAssembly, and writes the result to your cart. It sends nothing anywhere else.

## How it works

```mermaid
flowchart LR
  U[Popup / full page] -- state + commands --> B[Background: optimizer]
  B -- port RPC --> C[Content script on tcgplayer.com]
  C -- cart, search, listings, shipping --> T[(TCGplayer APIs)]
  B --> K[Catalog: interchangeable printings]
  B --> H[Solver host page: Web Worker, Rust + HiGHS]
  H --> B
  B -- clear + add --> C
```

The code uses [Effect](https://effect.website): `Schema` decodes every TCGplayer response and
stored setting, errors are tagged values, and interrupting a job (Cancel, or starting another)
stops its requests and its solver worker.

- `src/tcgplayer/` is the API client. It runs in the content script, because TCGplayer answers
  only requests from its own origin. `rpcs.ts` declares the calls the optimizer page can make.
  Endpoints are documented in [`docs/tcgplayer-api.md`](docs/tcgplayer-api.md).
- `src/core/port-rpc.ts` carries `effect/rpc` over `browser.runtime` ports.
- `src/catalog/` turns cart lines into requirements. Two products are interchangeable when they
  print the same card: same name and gameplay text (attacks, abilities, HP, weakness and so on).
  That text comes from [TCGdex](https://tcgdex.dev), found by collector number and set size,
  because TCGplayer's own text differs between printings of one card (misspelled attacks, rules
  text on some printings only). Products TCGdex cannot place, or any product when TCGdex is
  unreachable, are compared by TCGplayer's text after normalization (`src/tcgdex/` caches fetched
  cards in extension storage). Jumbo, World Championship deck and code-card printings are never substitutes.
- `solver/` optimizes whole copies under stock, package and free-shipping constraints.
  It maximizes the number of copies filled before minimizing delivered price.
  The Rust solver screens the market and rules out seller combinations using integer
  bounds. HiGHS handles the general integer model when the specialized search cannot
  certify a result. `src/solver/` connects the local solver to the extension.
- `src/ui/machine.ts` is the optimizer's state machine: every state it can be in, and the
  events that move it. `optimizer.ts` runs the jobs that emit those events. It lives in the
  background script, and `remote.ts` mirrors its state to the popup and the full page, which
  render it with React and send commands back. The background stays alive while a job runs and
  for 10 minutes after the last page closes, so a finished plan is still there when you reopen.
- `src/solver/host.ts` runs solves in `solver-host.html`, because the background cannot start the
  solver worker: an offscreen document in Chrome, a hidden iframe in Firefox's background page.
  During search, the worker streams the best plan found so far and the proven lower bound
  back to the optimizer. The UI shows both against the time limit, and "Use best so far" stops the
  solve and keeps that plan. A plan from a timed-out solve offers "Keep going": a new solve for the
  chosen seconds, seeded with that plan, so it can only improve on it.
- The solver runs as a team of up to 8 workers, one per core. In Chrome, extension pages are
  cross-origin isolated so the workers share a `SharedArrayBuffer` (`src/solver/team.ts`). In
  Firefox and other non-isolated contexts, the workers coordinate via staged message passing
  (`src/solver/msg-team.ts`) without `SharedArrayBuffer`. The leader worker runs the solve. On
  large carts another worker builds a first plan while the leader tightens its lower bound; when
  the leader reaches a large seller-combination search, the other workers take parts of it, down to
  halves of one slow seller combination, and share the cheapest plan found so far.

## Development

This repo has a Nix flake. Run `nix develop` or `direnv allow` to get Bun, Rust with the
`wasm32-unknown-unknown` target, mold and clang.

```sh
bun install
bun run solver         # rebuild after changing Rust while the dev server is running
bun run dev            # Chrome with the extension loaded and hot reload
bun run dev:firefox    # Firefox
bun test               # unit tests
bun run compile        # type-check with tsrs --fast
bun run lint           # oxlint
bun run format         # oxfmt + cargo fmt
bun run format:check   # oxfmt --check + cargo fmt --check
```

The Rust release profile uses fat LTO with a single codegen unit. The wasm solver links with
rust-lld; native builds (`cargo test --release`) use mold or lld through `solver/linker.sh`
(provided by the Nix devShell).

`scripts/check-fixture.ts` re-solves a captured market snapshot (kept out of git in
`.local-fixtures/`) and checks the totals against an independent PuLP/CBC model:
`bun scripts/check-fixture.ts`.

For the captured 70-copy market in `.local-fixtures/cart70/`, run `bun scripts/check-cart70.ts`.
It reports packing and solving separately, excluding WebAssembly startup. Without private
fixtures, `bun scripts/bench-solver.ts` generates a deterministic **synthetic** market with
35 requirements, 138,000 listings and 13,000 sellers. Change the price mix with `--prices=bulk`
or `--prices=rare`, the cart size with `--size=70` (140 copies), or the search budget with
`--seconds=5`. Use `--seconds=Infinity` to run the benchmark without a search deadline.
`--threads=8` solves as a team of 8 like Chrome does, and `--repeats=9` solves again to show warm timings.
Compare plan totals, shortfall and `optimal` versus `feasible` alongside timings:
a timeout is not a proof of optimality. `--dump=FILE` saves the packed market, which
`cargo run --release --example bench -- FILE [seconds] [repeats] [start cents] [threads]` replays
natively in `solver/` (`CART_TRACE=1` prints phase timings).

`lean proofs/CartBounds.lean` checks the mathematical pruning rules with Lean 4.19.0
and its standard library. This verifies the bounds, not the Rust implementation
or HiGHS. `cargo test --release` in `solver/` compares the solver with exhaustive search
on small random markets, alone and as a team; `bun test` compares it with a monolithic HiGHS
model, and a team on Bun worker threads with a single solver.

## Building and publishing

```sh
bun run zip            # .output/tcgplayer-cart-optimizer-<version>-chrome.zip
bun run zip:firefox    # .output/…-firefox.zip and …-sources.zip (AMO wants the sources)
```

Bump `version` in `package.json` before every store upload; both stores reject a version they have
already seen.

### Chrome Web Store

1. Register at the [Chrome Web Store developer dashboard](https://chrome.google.com/webstore/devconsole)
   (one-time US$5 fee, 2-step verification required).
2. **New item** → upload the Chrome zip.
3. Store listing: description, at least one 1280×800 screenshot, a 128×128 icon, category
   *Shopping*. Put `Source code (AGPL-3.0): https://github.com/<you>/tcgplayer-cart-optimizer`
   in the description. This line is the AGPL "clear directions" to the source.
4. Privacy tab: single purpose ("optimizes the user's TCGplayer cart"); justify `storage`
   (remembers options and locked printings), `webRequest` (notices when the user edits the cart
   on TCGplayer, to reload it; requests are only observed) and the `tcgplayer.com` host permission
   (reads and writes the user's cart, fetches listings); declare that no user data is collected;
   link a privacy policy (a short page saying exactly that is fine).
5. Submit for review (typically hours to a few days). Later updates: upload a new zip with a
   higher version.

### Firefox Add-ons (AMO)

1. Sign in at the [Add-on Developer Hub](https://addons.mozilla.org/developers/) (free).
2. **Submit a New Add-on** → *On this site* → upload the Firefox zip.
3. When asked about source code, answer **yes** and upload the `-sources.zip` (the build is
   bundled/minified, so reviewers rebuild it with `bun install && bun run zip:firefox`).
4. Listing: summary, description with the source link, *Shopping* category, license
   **GNU Affero General Public License v3.0**, screenshots. Data collection is already declared
   as none in the manifest.
5. Automated validation runs immediately; human review may follow. Updates go through
   **Upload New Version**.

The add-on ID (`tcgplayer-cart-optimizer@adhithirumala.com` in `wxt.config.ts`) is permanent once
published; change it before the first upload if you want a different one.

`wxt submit` (from [publish-browser-extension](https://wxt.dev/guide/essentials/publishing.html))
can automate later uploads to both stores with API credentials.

## Limitations

- US shipping, English cards, single cards (no sealed product), seller-fulfilled items
  (TCGplayer Direct's own consolidated shipping isn't modelled).
- Listings are a snapshot: an item can sell between optimizing and replacing the cart. The result
  screen reports anything that couldn't be added in full.
- TCGplayer's APIs are undocumented and may change without notice.

## License

[AGPL-3.0-or-later](LICENSE). Not affiliated with or endorsed by TCGplayer.
