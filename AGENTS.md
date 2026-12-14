# AGENTS.md

Guidance for an AI agent working in this repository. Read this before making
changes.

## The project

Ship Foundry is a **purely client-side procedural starship generator**. Ships
are generated entirely in the browser (no backend, no network) and can be tuned
per-aspect on dedicated harness pages, saved to IndexedDB, and exported as
GLTF/GLB.

- Stack: Vite 8 (SPA, `base: './'`), Tailwind v4 + DaisyUI v5, Lucide, three.js
  ^0.187.0, IndexedDB, ESLint 10 (flat config).
- Language: JavaScript (ESM). No TypeScript.
- **`npm run build` and `npm run lint` must stay green** after every change.

## Non-negotiable invariants

1. **+Z is forward**; the ship's origin is its center. The hull spans
   `z ∈ [−L/2, +L/2]`. The hull anchor frame is right-handed: starboard = +X,
   top = +Y, fore = +Z. The default camera sits on the −Z side.
2. **Single JSON `ShipConfig`** drives the whole generator. It is plain JSON so
   it persists to IndexedDB and round-trips through the harnesses with no
   serialization code. The schema (`SHIP_CONFIG_SCHEMA` in
   `src/core/generator/config.js`) is the single source of truth:
   `normalizeConfig`, `validateConfig`, and `randomFromSchema` are all driven by
   it. Adding a field there is all an aspect needs to make it defaultable,
   clamped, validatable, and randomizable.
3. **Deterministic**: the same `config` + `seed` always reproduces the same ship
   (identical node names, positions, instance matrices, material colors). All
   randomness flows from `createRng(seed)` (xorshift32). **There is NO
   `Math.random()` anywhere in `src/core/generator/**`,
   `src/core/textures/**`, or `src/core/aesthetics/**`.** The only `Math.random`
   in the codebase is in the UI layer (seed picker in `src/views/main.js` and a
   fallback ID in `src/persistence/record.js`).
4. **Single emissive `glowColor` per ship**, derived from the palette's glow
   channel (`palette[3]`).
5. **No WebGL leaks**: every view disposes its WebGL context on unmount via
   `app/cleanup.js` (`onCleanup` / `flushCleanups`).

## Module map

```
src/
  main.js                 entry: mounts the shell, starts the router
  app/
    shell.js              persistent chrome (navbar, theme toggle) + #outlet
    router.js             hash router; mounts a view into #outlet
    state.js              shared working ShipConfig store (appState)
    cleanup.js            onCleanup/flushCleanups (per-route WebGL teardown)
  ui/
    icons.js              refreshIcons() -> lucide createIcons()
  views/
    main.js               main application view (viewport, controls, save, export)
  core/
    three/
      scene.js            createViewport / frameToObject; +Z convention
      exporter.js         exportGLTF / exportAndDownload (GLTFExporter)
    generator/
      index.js            generateShip / randomConfig / disposeGroup (the spine)
      config.js           ShipConfig schema + normalize/validate/random/clone
      rng.js              createRng seeded PRNG (xorshift32)
      hull.js             generateHull (14 archetypes: 9 lofted/composite + 5 skin)
      secondary.js        generateSecondary (0..N layered mini-hulls on the primary)
      shell.js            generateShell (mirror-symmetric fairing: clamped tips + partial-envelopment Z/Y offset)
      wings.js            generateWings (0..2 mirrored wing pairs: loft/skinned solids + tip/pod/weapon attachments)
      nurbs.js            cubic B-spline (NURBS) curve/surface + tessellator
      modules.js          generateModules (superstructure)
      placeholder.js      static scaffold ship (compare mode)
    aesthetics/
      index.js            AESTHETICS registry + applyAesthetic (8 languages)
    textures/
      index.js            generateTextures / createShipMaterial
      roles.js            SURFACE_ROLES leaf (material identities; no imports)
  persistence/
    db.js                 IndexedDB wrapper (ships + presets stores) + migrations
    record.js             ShipRecord shape, shipStats, captureThumbnail
    storage.js            saveShip/loadShip/listShips/deleteShip + presets
  harness/
    framework.js          registerHarness / runHarness / harnessIndexView
    controls.js           schema-driven DaisyUI controls (paramControls, ...)
    index.js              imports each harness (side-effect registration)
    hull.js / modules.js / secondary.js / shell.js / wings.js / textures.js / aesthetics.js / export.js
```

## Key contracts

- `generateShip(config, seed?) -> { group: THREE.Group, config }` — the
  deterministic spine in `src/core/generator/index.js`. Composition order:
  `normalizeConfig` → `generateHull` → per-**surface-role** texture/material sets
  (memoized by `setFor(role, idx)`) → `generateSecondary` (0..N mini-hulls, off
  by default) → combined-hull envelope (`groupEnvelope`) → `generateShell`
  (optional fairing, off by default) → `generateWings` (optional wing pairs, off
  by default; seats on the combined hulls, NOT the shell) → `generateModules`
  (seated on the shell when it is on, else the combined/primary hull) →
  per-layer material assignment → assemble +Z-forward Group → conditional
  re-center (only when secondaries, the shell, or wings are present). It is PURE:
  it renders the config it is given and never re-resolves the aesthetic.
  Off-by-default secondaries/shell/wings/roles make this a byte-identical no-op
  for existing ships.
- `generateSecondary(secondaryParams, primaryInfo, primaryParams, primaryGroup,
  { seed }) -> { groups, infos }` — builds 0..N mini-hulls (each a `generateHull`
  with scaled params inheriting the primary's shape) seated on the primary's
  surface (`makeSurfaceQuery`). Per-instance seeded rng; off by default.
- `generateShell(shellParams, { hullGroup, info, seed }) -> { group, info } | null` —
  an outer fairing lofted from the wrapped group's origin-ray sector table
  (NURBS `fairing` or faceted `plate`). The cage is MIRROR-SYMMETRIC across a
  chosen plane (`shellParams.symmetry`): `'yz'` (default) mirrors across the YZ
  plane (x → -x, the ship's port/starboard axis — the starboard half is sampled
  from the silhouette and reflected to port), `'xz'` mirrors across the XZ plane
  (y → -y). This keeps the fairing reading as part of the ship rather than a
  separate 180°-rotational-symmetric object, while preserving the silhouette's
  other-axis character (deck vs keel for `'yz'`). The terminal rings are
  **clamped** to a narrow tip (a power-eased radial taper over `TAPER_ZONE`
  rings, each keeping its own z) so the clamped B-spline's tip blend stays
  narrow — no wide, flat caps. The shell is **offset from the hulls** by a
  seeded-random amount in Z (fore/aft) and Y (dorsal/keel), bounded by
  `shellParams.zOffset` / `shellParams.yOffset` (fractions of the hull's length /
  height), so it only PARTIALLY envelops them (the primary hull pokes out on the
  opposite side); `0` = fully centred. The offset is drawn from a DEDICATED
  seeded rng (`createRng(seed + SHELL_SEED_SALT)`), independent of the ship rng.
  `null` when disabled.
- `generateWings(wingsParams, { hullGroup, info, seed, roleMaterial, glowColor,
  accent }) -> { groups, infos }` — builds 0..2 mirror-symmetric wing pairs (each
  a lofted `sharp` solid or a B-spline `skinned` skin with end-pinned cage rows,
  swept/dihedral/curved/tapered) seated on the combined hulls' flanks via
  `makeSurfaceQuery` (`maxSideAt(mountZ)` minus an embed depth — the root always
  intersects solid hull). Attachments: wingtip fixtures (nacelle / weapon /
  blister), mid-wing pods (cyl / ovoid / nacelle, under/over/both), and surface
  guns composed from modules.js's ADDITIVE weapon part-family exports
  (`rollWeaponSpec` / `buildMount` / `buildBarrel` / `buildTip` + the re-roll
  sets), barrels always +Z. The builder assigns materials itself (solids ->
  `roleMaterial`, attachments -> glow/accent materials built inline), so the
  spine never traverses wing groups. The port wing is an exact YZ mirror of the
  starboard geometry (x -> -x, winding reversed — no negative-scale mirror).
  All randomness flows from a dedicated per-pair salted rng
  (`createRng(seed + WING_SEED_SALT + pairIdx * WING_INSTANCE_SALT)`). Wings do
  NOT become the module seat target (thin appendages, not a superstructure seat).
  `{ groups: [], infos: [] }` (before any rng draw) when disabled.
- `generateHull(hullParams, { seed } = {}) -> { group: THREE.Group, info: HullInfo }` —
  `HullInfo = { length, beam, height, noseZ, sternZ, anchors, archetype, body, freeform? }`;
  `anchors = { top, bottom, port, starboard, fore, aft }` (hull-local vectors).
  The group is one or more hull-body meshes; the spine assigns the shared
  texture material to every mesh in it. `seed` is only consumed by the skin
  archetypes (pod/slug/cluster/twinSkin/insectSkin) for their seeded wobble/
  meander/lobes; non-skin archetypes are seed-independent. `freeform` (true for
  skin archetypes) marks a hull whose cross-section is a freeform skin; modules.js
  uses the flag to answer `surfaceRadiusAt` from a per-z-bin angular sector table
  (origin-ray distances) instead of the elliptical half-extent formula.
- `generateModules(cfg.modules, hullInfo, { material, hullGroup, color,
  glowColor })` — places superstructure in hull-local space, seating each module
  base on the hull's real surface (queried from `hullGroup`, not the envelope).
- `applyAesthetic(id, config, rng) -> config` — resolves the aesthetic's
  parameter **ranges** to concrete values via the seeded rng and merges them over
  `hull` / `modules` / `texture`.

## How to extend

### Add a new *aspect* (a new sub-object of `ShipConfig`)

1. **Schema** — add the sub-object to `SHIP_CONFIG_SCHEMA` in
   `src/core/generator/config.js`. Each leaf uses one of the spec types
   (`number`, `boolean`, `choice`, `string`, `palette`, `object`).
2. **Builder** — add `generate<Aspect>(params, ...)` under `src/core/<aspect>/`
   (or a new directory) that consumes `params` and returns `THREE.Object3D` (or
   `material`/`texture`/`hullInfo`). Use only the seeded `rng` — never
   `Math.random`.
3. **Spine** — call the builder from `generateShip` in
   `src/core/generator/index.js`, in the right order, and compose the result.
4. **Aesthetic (optional)** — add the aspect's parameter **ranges** to each
   aesthetic's `params` in `src/core/aesthetics/index.js` (descriptors:
   `N/C/B/P/M`).
5. **Controls (optional)** — add a schema + `paramControls` wiring in the main
   view and/or a new harness.
6. **Verify** — `npm run build` + `npm run lint` green; re-run the determinism
   check (generate twice, diff node names / world positions / instance matrices /
   material colors).

### Add a new *harness*

1. Create `src/harness/<id>.js` with `registerHarness({ id, title,
   description, build(controlsEl, api) { ... } })`.
2. Add `import './<id>.js'` to `src/harness/index.js`.
3. The route `#/harness/<id>`, the index card, the live preview, and the
   save-to-config path all come from the framework automatically.

### Add a new *hull layer* (secondary-hull / shell-style)

A hull layer is an extra hull-ish object composed into the ship by the spine
(`generateSecondary`, `generateShell` are the current ones). The spine's
`setFor` / `target` pattern is the plug-in point:

1. **Builder** — `generate<Layer>(params, { hullGroup, info, seed }) ->
   { group, info } | null` under `src/core/generator/`. Build it from the
   wrapped group's geometry (the origin-ray sector-table primitive in
   `shell.js` / `modules.js` `makeSurfaceQuery`), or as real mini-hulls via
   `generateHull` + `makeSurfaceQuery` (the `secondary.js` pattern). Off by
   default (`enabled: false`) and, where possible, consuming **no** rng so the
   default ship is a no-op.
2. **Schema** — add the layer's sub-object to `SHIP_CONFIG_SCHEMA` **after
   `texture`** (schema key order drives `randomFromSchema`'s draw stream; new
   draws must append, never shift existing ones).
3. **Spine** — call the builder in `generateShip` (hull → secondary → shell →
   wings → modules), thread it into the module-placement `targetInfo`/`targetGroup`
   (modules seat on the outermost present surface), assign its material via
   `setFor(<its surfaceRole>, idx)`, add its group to the ship, and extend the
   conditional re-center (`if (secondary.groups.length || shell || wings.groups.length)`).
4. **Role (optional)** — give it a `surfaceRole` (see `textures/roles.js`);
   `setFor` memoizes a per-`(role, idx)` texture set.
5. **Aesthetic / harness / controls** — as with any aspect; keep the aesthetic
   block **after** the previous layer's so rng draws append.
6. **Verify** — build + lint green; the no-op default must stay byte-identical
   (run the headless baseline dump, see Verification); a layer-enabled
   config+seed must regenerate identically.

### Add a new hull archetype

1. Add the id to `HULL_ARCHETYPES` in `src/core/generator/hull.js`.
2. Implement `build<Archetype>(params)` returning a `THREE.Group` of hull-body
   meshes that fit the length/beam/height envelope and share the common
   `info` + `anchors` (so superstructure placement works uniformly).
3. Add a `case '<id>':` to the switch in `generateHull`.
4. If it has new params, add them to the `hull` children in
   `SHIP_CONFIG_SCHEMA` and to the harness schema in `src/harness/hull.js`.
5. **Verify** — `npm run build` + `npm run lint` green.

**Freeform (skin) archetypes** — if the hull's cross-section is a freeform skin
(a B-spline surface, not a lofted profile), additionally:

- Set `info.freeform = true` on the returned `HullInfo` so `modules.js` answers
  `surfaceRadiusAt` from a per-z-bin angular sector table (origin-ray
  distances) instead of the elliptical half-extent formula.
- Derive the envelope (`length`/`beam`/`height`/`noseZ`/`sternZ`) and anchors
  from the tessellated geometry (traversed vertices), not the profile extrema.
- Re-center the skin group at the origin (symmetric z-range) before deriving the
  envelope — `makeSurfaceQuery` maps z-bins assuming the hull spans
  `z ∈ [−L/2, +L/2]` about the origin.
- Keep the skin's section centers at x=0 (Y-only meander at most) and the radial
  wobble bounded (≤ ~35% of the local cage radius) so the origin stays inside
  every cross-section (the radial function is single-valued and all angular
  sectors are populated).

## Verification

- **Lint**: `npm run lint` (ESLint 10 flat config).
- **Build**: `npm run build` (Vite production build to `dist/`).
- **Determinism spot-check**: import `generateShip` headlessly (stub
  `document.createElement('canvas')` with a Proxy 2D context), generate the same
  config+seed twice, and diff node names / world positions / material colors.

## Shared constants

Cross-file tuning values live in named constants so they stay in sync:

| Constant | Defined in | Used in |
|---|---|---|
| `DEFAULT_LENGTH` / `DEFAULT_BEAM` / `DEFAULT_HEIGHT` | `hull.js` | `config.js` schema, `hull.js` fallbacks, `modules.js` fallbacks |
| `DEFAULT_PALETTE` | `config.js` | `config.js` schema, `textures/index.js`, `modules.js` (glow + weapon fallback) |
| `NACELLE_COUNT_WEIGHTS` | `config.js` | `config.js` schema (aesthetics use the literal to avoid the circular import) |
| `DEFAULT_TEXTURE_SIZE` | `config.js` | `config.js` schema, `textures/index.js` normalizer |
| `TWIN_TUBE_OFFSET` / `TWIN_TUBE_BEAM` / `TWIN_TUBE_HEIGHT` / `TWIN_CROSSBEAM_W` / `TWIN_CROSSBEAM_H` / `TWIN_CROSSBEAM_L` | `hull.js` | `hull.js` (anchor + geometry), `modules.js` (weapon/nacelle placement) |
| `SKIN_RINGS` / `SKIN_GIRTH` | `nurbs.js` | `hull.js` skin builders (tessellation density), `shell.js` (fairing tessellation) |
| `SKIN_CTRL_STATIONS` | `hull.js` | `hull.js` skin builders (control rings), `shell.js` (fairing cage stations) |
| `ROLE_VARIANT_SALT` / `ROLE_INSTANCE_SALT` | `textures/roles.js` | `generator/index.js` spine (salted per-role / per-instance texture variant seeds) |
| `SECONDARY_SEED_SALT` / `SEC_INSTANCE_SALT` / `SEC_LEN_CAP` | `generator/secondary.js` | `generator/secondary.js` (per-instance secondary streams + length cap) |
| `SHELL_BINS` / `SHELL_SECTORS` | `generator/shell.js` | `generator/shell.js` (sector-table density; mirrors `modules.js` `NBINS`/`FREEFORM_SECTORS`) |
| `SHELL_SEED_SALT` / `TAPER_EASE` | `generator/shell.js` | `generator/shell.js` (offset rng salt + clamp-taper ease; local) |
| `WING_SEED_SALT` / `WING_INSTANCE_SALT` | `generator/wings.js` | `generator/wings.js` (per-pair attachment rng salts; local) |

Texture tuning constants (`ORGANIC_SEED_SALT`, `PANEL_SEED_SALT`,
`GREEBLE_SEED_SALT`, `PANEL_BASE_CELLS`, `PANEL_CELL_SPAN`, `PANEL_JITTER`,
`RIVET_PROB`, `GREEBLE_BASE`, `GREEBLE_SPAN`, `EMBLEM_RADIUS_FRAC`,
`LUCIDE_VIEWBOX`, `RUST_THRESHOLD`, `RUST_BASE`, `RUST_SPAN`) are local to
`textures/index.js`.

Module tuning constants (`POD_TAPER`, `WEAPON_EMBED`, `EMBED_FLOOR`,
`EMBED_FRAC`, `AFT_POD_RADIUS_FRAC`, `INSECT_SURFACE_BOOST`, `PAIR_SEED_MULT`)
are local to `modules.js`.

Nose-taper constants (`NOSE_TIP_RADIUS`, `NOSE_TIP_MIN`, `NOSE_TAPER_RINGS`,
`STERN_TAPER_FACTOR`) and skin-builder constants (`SKIN_SEED_SALT`,
`SLUG_MEANDER_MAX`, `SKIN_WOBBLE_MAX`, `LOBE_SEGMENTS`, `LOBE_RINGS`) are local
to `hull.js`. `SKIN_CTRL_STATIONS` is exported from `hull.js` (also consumed by
`shell.js` for the fairing cage's longitudinal resolution).

Layered-hull constants: `ROLE_VARIANT_SALT` / `ROLE_INSTANCE_SALT` are local to
`textures/roles.js`; `SECONDARY_SEED_SALT` / `SEC_INSTANCE_SALT` / `SEC_LEN_CAP`
are local to `generator/secondary.js`; `SHELL_BINS` / `SHELL_SECTORS` (plus
`SHELL_GIRTH`, `SHELL_SEED_SALT`, `TAPER_EASE`, and the shell's own tip floor)
are local to `generator/shell.js`; `WING_SEED_SALT` / `WING_INSTANCE_SALT` (plus
the wing's section/tip-shape/embed tuning constants) are local to
`generator/wings.js`.

When adding a new tuning value that is used in 2+ places, extract it to a named
constant. When a constant is shared across files, prefer defining it in the
module that owns the geometry (e.g. `hull.js`) to avoid circular-import TDZ.

## Notes for the agent

- **Circular imports** (pre-existing): `config.js` ↔ `modules.js` and
  `config.js` ↔ `aesthetics/index.js`. They work in the browser; in headless Node
  they can hit TDZ if imported in the wrong order — import `index.js` first.
  Do NOT add new imports from `config.js` into `aesthetics/index.js` or
  `modules.js` that are used at module top-level (e.g. in a const initializer),
  as this will trigger TDZ. The `DEFAULT_PALETTE` import in `textures/index.js`
  and `modules.js` is safe because those files are leaf modules (no cycle back
  to `config.js` through top-level evaluation).
  `config.js → secondary.js → modules.js` is safe (same shape as the existing
  `config ↔ modules` cycle: `secondary.js` uses its `modules.js` binding only in
  function bodies, never at top level). `config.js → shell.js → hull.js` is
  likewise safe. `config.js → wings.js → modules.js` is likewise safe
  (`wings.js` uses its `modules.js` bindings only in function bodies and imports
  NO config binding at all — its accent/glow fallbacks are inline literals).
  `textures/roles.js` is an import-free leaf consumed by BOTH
  `config.js` (for the `SURFACE_ROLES` choice enum, at module top level in a
  const initializer) and `textures/index.js` (for the role data + helpers) —
  keeping it import-free is what makes that top-level use TDZ-safe (a direct
  `config.js → textures/index.js` import would crash, since `textures/index.js`
  reads `DEFAULT_PALETTE` from a partially-evaluated `config.js`).
- The `numW` helper in `config.js` is like `num` but with a weighted `rand` array
  for the schema-driven randomizer (e.g. nacelle `count` weights use
  `NACELLE_COUNT_WEIGHTS`).
- `generateHull` archetypes each use genuinely different base geometries — do
  not collapse them into one lofted tube.
- Twin-hull geometry is defined by the `TWIN_*` constants in `hull.js`. The
  surface query in `modules.js` (`surfaceRadiusAt`) uses the same constants so
  the pod placement matches the built hull. The twin top/bottom anchors point
  to the crossbeam (not the tube extrema) via `TWIN_CROSSBEAM_H`.
- Aft nacelle engines are **embedded in the stern** (front face inside the hull,
  back face outside); pylon and waist nacelles are outboard. See
  `buildNacelle` in `src/core/generator/modules.js`.
- **Freeform sector-table sentinel (pre-existing bug, fixed)**: the
  `makeSurfaceQuery` freeform (skin / shell) sector table in `modules.js` stores
  the *furthest* origin distance per (z-bin, angular sector), so its "empty"
  sentinel is `-Infinity` and the population guard is `if (r > table[sec])`.
  It was originally `fill(Infinity)`, under which `r > Infinity` is never true —
  the table was never populated, `surfaceRadiusAt` fell back to
  `0.1 × min(halfBeam, halfHeight)`, and every skin-hull module was buried at the
  centreline instead of on the surface. Do not "simplify" the sentinel back to
  `Infinity`; it is required for skin-hull module placement and for the shell's
  module seating. (Consequence: existing skin-hull ships re-seat their modules on
  the surface — an intentional, one-time output change, not a per-generation
  nondeterminism.)
- Do not commit changes unless the user explicitly asks.
- Keep `npm run build` and `npm run lint` green after every change.
