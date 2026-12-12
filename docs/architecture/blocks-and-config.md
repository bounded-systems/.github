# Public building blocks, private config

Status: adopted 2026-12-12. Owner's words: "public building blocks, private config".

## The rule

Every piece of infrastructure is two things. The first is a **building block**: the reusable shape. The second is **config**: one person's or one org's values for that shape. They live in different repos.

- Building blocks live in `bounded-systems/*` and are public.
- Personal config lives in a private `bdelanghe/*` repo. It pins blocks as inputs and sets only values.
- The org's own instance config, such as the `bounded.tools` zone or the org's GitHub settings, is config too. It stays in `bounded-systems`, in a config-only repo or directory, kept apart from block code.

New infra work starts as a block plus a thin instance, even when there is only one instance.

## What a building block is

A block is one of these:

- a module: a Nix module (`nixosModules`, `darwinModules`, `homeManagerModules`) or a Tofu module
- a schema or type: Nix `options`, JSON Schema, SHACL shapes
- a check: an assertion, a lint, or a gate such as the WIDENS gate
- a runner pattern: a reusable workflow, a renderer, an apply or drift script

A block holds **no personal values**: no hostnames or tailnet names, no tags, no account or org ids, no emails, no grants, no OIDC subjects, no bucket names, and no secret references. If removing a value would make the block useless, the value belongs in an input.

A block is published as a flake output (`lib`, `nixosModules`, `checks`, `packages`) or as a Tofu module with typed `variable` blocks. Inputs are typed and validated: Nix `types.*` with assertions, Tofu `type` and `validation`. A block gives no default for anything that is a value. It may default a behaviour, such as an interval or a log level.

A block also ships a test fixture: a fake instance with made-up values, so its checks run in its own CI without anyone's config.

## What config is

A config repo:

- is private and owned by `bdelanghe` (or by the org, for org-instance config)
- pins each block it uses as a flake input or a Tofu module source
- sets values, and nothing else
- adds instance-only assertions, such as "only this tag may advertise a service", next to the values they guard
- commits rendered output when a tool must read a file, such as a policy file that Tailscale tests, applies and drift-checks

If a config repo grows a function, a renderer or a reusable check, that code is a block in the wrong place. Lift it.

## Versioning and pinning

- A config pins every block by **full commit SHA**: `github:bounded-systems/<repo>/<sha>` for flakes, and `git::https://github.com/bounded-systems/<repo>.git//<path>?ref=<sha>` for Tofu. `flake.lock` and `.terraform.lock.hcl` are committed.
- Blocks may also cut tags such as `v0.3.0` to label a pin. The pin is still the SHA, so a moved tag changes nothing.
- A block bump is a PR in the config repo that changes only the pin, with the block's changelog lines between the two SHAs in the body. The config's CI runs the new block's checks against the config's values before merge.
- A block keeps its input names stable. A breaking change gets a new input name, or a major tag and a note in the block's README, and the old input is deprecated before it is removed.

## Checks travel with the block

The gate belongs to the shape, not to the instance. So:

- The block exports its checks as functions of the config, such as `lib.mkChecks { policy = …; }` or a Tofu `check` block. The config's `nix flake check` or `tofu plan` runs them on its own values. A config cannot pin a block without running the block's gate.
- Gates that compare two states, such as WIDENS (old vs new access tuples), ship as a block script plus a reusable workflow, `bounded-systems/<repo>/.github/workflows/_<check>.yml@<sha>`. The config repo calls it pinned by SHA, the same way every org repo calls `_pr-claim.yml`.
- The block's own CI runs the same checks against its fixture, so a broken gate fails in the block before any config pins it.
- Required checks run on self-hosted runners. A private config repo names its runner; one that names none waits instead of passing.

One limit applies on the free plan. A private repo cannot have required reviewers on an Environment; a public one can. That is why `bounded-systems/deploy` is public. A private config repo's write gate is therefore "the run is on `main`", plus the block's checks and an owner-merged PR. Where a config needs a required reviewer and its values are public anyway, as DNS records are, it may be public on purpose. Say why in its README.

## Secrets

- Blocks never hold a secret or a secret reference. They take a typed input for the reference, such as a string that must match `^op://`, an OIDC subject, or the name of a GitHub variable, and they never default it.
- Config holds the reference only: a 1Password `op://` path, a trust-credential subject, a variable name. Never the value.
- Values are fetched at run time by the runner that needs them: OIDC exchange where the provider supports it, otherwise the fleet's 1Password service-account jobs. Nothing secret is committed to either kind of repo.
- Reference names are themselves personal (vault and item names). That is one more reason config repos are private.

## Inventory, 2026-12-12

Each repo is listed as block, config or mixed, with what to split. Nothing moves in this PR.

### bdelanghe

- `home`: **config**, already in this shape. It pins `bounded-systems/prx`, `claude-token-tools` and `yubikey` by SHA and sets values. To lift: `shapes/` (the claude-profiles schema, SHACL shapes and validator) is a block.
- `darwin`: **mixed**. Blocks: the generic system modules (sleep follows power, Nix store upkeep, rolling `nix-daemon` restart, fseventsd guard, volumes, Linux builder). Config: the machine's identity, Tailscale and firewall settings, runner registration, brew and app lists. Split: generic modules into a block flake exporting `darwinModules.*`, with options; `darwin` keeps the values.
- `tailnet-policy`: **mixed**, and the pilot (below). Blocks: `modules/options.nix` (the typed policy), `lib/render.nix` (the HuJSON printer), `scripts/widens.ts` (the WIDENS gate), `scripts/drift.ts`, the generic assertions in `modules/checks.nix`, and the coming `tofu/modules/tailnet`. Config: `modules/base.nix`, `policy.hujson`, the instance assertions, the coming `tofu/live`, and the workflows' trust subjects and variables.
- `chitin`: **block** (a tool), private today. Seat keys and titles already live in `home`. Before any visibility change, check the repo for values.
- `cake`: **block** (a tool), public already. Moving it to `bounded-systems` would be a transfer; the owner decides. This rule does not require it.
- `exe-host`: **mixed, and public**. Blocks: the host pattern (`bootstrap.sh`, `join.sh`, `backup.sh`, `services.d/` as a pattern, compose layout). Config: the tailnet name, the service list, 1Password item names, the backup bucket. These personal values are in a public repo today. Split: the host pattern becomes a block; the values move to a private config repo.
- `tsuji`: **mixed**. Block: the app and the routing engine. Config: the route table (hostnames, Chrome profile names). Split: the route table becomes an input file supplied from `home`.

### bounded-systems

- `infra`: **mixed**, private. Blocks: the Cloudflare Tofu modules, the broker, and the GitHub admin reconcilers (`app-reconcile.mjs`, `check-repo-drift.mjs`). Org config: `github-admin/repositories.tf`, `environments.tf`, `apps.json`, `cloudflare/tokens.json`, the broker's `doors.json` and `runner-pools.json`, and `cloudflare/state/`. Split: move block code under the empty `modules/` first, with no new repo; publishing a block repo comes later.
- `bounded-services`: **mixed**, private. Block: the supervisor shell and `lib.render`. Config: the machine's service list, the bundle id and paths. Split: service declarations move to the config repo that runs them; the block takes them as an input.
- `.github`: **block**, public: reusable workflows, ceremonies, checks. Its org defaults are org config and may stay; they hold no personal values.
- `deploy`: **org-instance config**, public on purpose (see Checks). `apply.mjs` and `dns-schema.mjs` are a block that a second zone could reuse; lift them if one appears.

## Migration order

Each step is its own PR, or a stack. A step that needs a new repo, a visibility change or a ruleset change waits for the owner's word and does not block the steps after it.

1. **This doc.**
2. **Pilot: the tailnet, in place.** The tailnet OpenTofu session is already writing `tofu/modules/tailnet` (block) and `tofu/live` (config) inside `bdelanghe/tailnet-policy`. This doc does not duplicate that work. It asks three things of it: the module takes typed variables only, with no value defaults; the module's checks run from `tofu/live`; and the module has a fixture with fake values. With that, the directory boundary is the repo boundary, and the lift in step 3 is a move.
3. **Lift the tailnet block.** Create a public `bounded-systems` block repo (name to be decided, for example `tailnet`). Move `tofu/modules/tailnet`, `modules/options.nix`, `lib/render.nix`, the generic checks, `widens.ts` and `drift.ts` there with history (`git filter-repo`). `tailnet-policy` then pins it by SHA and keeps only values, instance assertions and the rendered policy. WIDENS runs through the block's reusable workflow.
4. **exe-host.** It is the one public repo with personal values in it, so it goes next. Either the host pattern goes to a block and the values to a private config repo, or the repo is made private until it is split.
5. **darwin modules** into a block flake; `darwin` pins it.
6. **tsuji route table** into `home` as an input.
7. **infra**: block code under `infra/modules/`, then a public block repo once the code is free of values.
8. **bounded-services** service declarations out to config.
9. **home `shapes/`** into a block.

A block repo is done when its CI passes on its fixture alone and a scan for personal values finds nothing. That scan is the first check the pilot's block repo should carry.

## Not decided here

- Block repo names, and whether one repo holds many blocks or each block gets its own.
- Whether existing public tools in `bdelanghe` (`cake`) move to `bounded-systems`.
- A new `bounded-systems` repo's first commit is refused by the `required-baseline` org ruleset (seen with `tsuji`). Creating block repos needs a seeding path agreed with the owner.
