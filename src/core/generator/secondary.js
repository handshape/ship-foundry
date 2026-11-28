// SECONDARY HULLS (layered hull system).
//
// A ship can host 0..N secondary hulls — real mini-hulls, each a `generateHull`
// call with scaled params, seated on the primary hull's surface. They add
// layered composition (a big hull + smaller hulls riding on it) without
// changing the single-archetype hull model.
//
// Determinism: every per-instance roll (slot, archetype, dimension jitter, seat
// z, flank side) draws from a dedicated per-instance seeded rng
// (createRng(seed + SECONDARY_SEED_SALT + k * SEC_INSTANCE_SALT)), and the mini
// hull's own seed is that same per-instance base. The same config + seed always
// reproduces the same secondary set (same slots, archetypes, dims, seats). There
// is NO Math.random anywhere.
//
// Imports hull.js (generateHull + HULL_ARCHETYPES) and modules.js
// (makeSurfaceQuery). Both are used only inside function bodies, and this module
// imports NO config binding, so the config.js -> secondary.js -> modules.js ->
// config.js chain is TDZ-safe (same shape as the existing config <-> modules
// cycle, which modules.js's top level already avoids).

import * as THREE from 'three'
import { createRng } from './rng.js'
import { generateHull, HULL_ARCHETYPES } from './hull.js'
import { makeSurfaceQuery } from './modules.js'

// Placement slots a secondary can occupy on the primary hull. `mixed` rolls a
// slot per instance from MIXED_SLOTS (the four cardinal mounts; no bow/aft).
export const SECONDARY_LAYOUTS = ['dorsal', 'ventral', 'flank', 'aft', 'bow', 'stacked', 'mixed']
const MIXED_SLOTS = ['dorsal', 'ventral', 'flank', 'aft']

const SECONDARY_SEED_SALT = 0x5345434b // 'SECB'
const SEC_INSTANCE_SALT = 6151 // per-instance stream separator
const SEC_LEN_CAP = 0.65 // a secondary's length is capped at 0.65 * primary length

// Evenly spread z positions across `span`, centered on 0. n === 1 -> 0.
const evenlySpread = (k, n, span) => (n === 1 ? 0 : (k / (n - 1) - 0.5) * span)

// Per-slot secondary dimensions as a fraction of the primary (L, B, H), scaled
// by `s` (params.scale). Returns { secLen, secBeam, secHeight }.
function slotDims(slot, s, L, B, H) {
  switch (slot) {
    case 'flank':
      return { secLen: s * L * 0.5, secBeam: s * B * 0.4, secHeight: s * H * 0.45 }
    case 'aft':
    case 'bow':
      return { secLen: s * L * 0.4, secBeam: s * B * 0.6, secHeight: s * H * 0.6 }
    case 'stacked':
      return { secLen: s * L * 0.3, secBeam: s * B * 0.45, secHeight: s * H * 0.5 }
    case 'dorsal':
    case 'ventral':
    default:
      return { secLen: s * L * 0.45, secBeam: s * B * 0.5, secHeight: s * H * 0.5 }
  }
}

// The wrapper's position (the mini-hull is centred on its wrapper origin). The
// seat embeds the mini-hull ~15% of its seating-direction extent into the
// primary surface (floored at 0.2) so it reads as mounted, not floating. `sq`
// is the primary's surface query (surfaceAt for top/bottom, maxSideAt for flank).
// For a dedicated `flank` layout the side alternates port/starboard by index; in
// `mixed` mode the side is rolled from the per-instance rng.
function seatPosition(slot, k, count, layout, L, dims, sq, irng) {
  const { secLen, secBeam, secHeight } = dims
  switch (slot) {
    case 'dorsal': {
      const z = irng.range(-0.35, 0.35) * L
      const embed = Math.max(0.2, secHeight * 0.15)
      return { x: 0, y: sq.surfaceAt('top', z) + secHeight / 2 - embed, z }
    }
    case 'ventral': {
      const z = irng.range(-0.35, 0.35) * L
      const embed = Math.max(0.2, secHeight * 0.15)
      return { x: 0, y: sq.surfaceAt('bottom', z) - secHeight / 2 + embed, z }
    }
    case 'flank': {
      const side = layout === 'flank' ? (k % 2 === 0 ? 1 : -1) : irng.bool() ? 1 : -1
      const z = irng.range(-0.3, 0.4) * L
      const embed = Math.max(0.2, secBeam * 0.15)
      return { x: side * (sq.maxSideAt(z) + secBeam / 2 - embed), y: 0, z }
    }
    case 'aft':
      // Centre behind the stern; the mini's nose (forward, +Z) embeds into it.
      return { x: 0, y: 0, z: -L / 2 - secLen * 0.2 }
    case 'bow':
      // Centre ahead of the nose; the mini's stern embeds into it.
      return { x: 0, y: 0, z: L / 2 + secLen * 0.2 }
    case 'stacked': {
      // Dorsal seat, but spread evenly along the length so a stack doesn't
      // overlap (k=0 -> z=0 only when count===1).
      const z = evenlySpread(k, count, L * 0.6)
      const embed = Math.max(0.2, secHeight * 0.15)
      return { x: 0, y: sq.surfaceAt('top', z) + secHeight / 2 - embed, z }
    }
    default:
      return { x: 0, y: 0, z: 0 }
  }
}

// Build the secondary-hull set for a primary hull. Returns `{ groups, infos }`:
//   groups: an array of wrapper THREE.Group (named `secondary:k`), each holding
//           one mini-hull and positioned at its seat point (hull-local = world,
//           since the primary group is at identity when this runs).
//   infos:  the mini-hull HullInfo for each (its own dimensions/archetype).
//
// `primaryParams` is the primary's raw hull params (cfg.hull); each mini-hull
// inherits the primary's shape (crossSection, tapers, stations, chamfer, disc +
// skin params) and overrides only length/beam/height/archetype.
export function generateSecondary(params, primaryInfo, primaryParams, primaryGroup, { seed = 0 } = {}) {
  const count = params?.enabled ? Math.round(params.count) : 0
  if (count <= 0) return { groups: [], infos: [] }

  const L = primaryInfo.length ?? 0
  const B = primaryInfo.beam ?? 0
  const H = primaryInfo.height ?? 0
  const s = params.scale ?? 0.55
  const layout = params.layout ?? 'mixed'
  const archetypeMode = params.archetypeMode ?? 'mixed'
  const inheritArch = primaryInfo.archetype

  const sq = makeSurfaceQuery(primaryGroup, primaryInfo)
  const groups = []
  const infos = []

  for (let k = 0; k < count; k++) {
    const instSeed = (seed + SECONDARY_SEED_SALT + k * SEC_INSTANCE_SALT) >>> 0
    const irng = createRng(instSeed)

    // 1. slot: roll from MIXED_SLOTS in `mixed` mode, else the fixed layout.
    const slot = layout === 'mixed' ? irng.pick(MIXED_SLOTS) : layout
    // 2. archetype: roll in `mixed` mode, else inherit the primary's.
    const arch = archetypeMode === 'mixed' ? irng.pick(HULL_ARCHETYPES) : inheritArch
    // 3. dimensions: per-slot fractions x per-axis jitter, length capped.
    const base = slotDims(slot, s, L, B, H)
    const secLen = Math.min(base.secLen * irng.range(0.85, 1.15), SEC_LEN_CAP * L)
    const secBeam = base.secBeam * irng.range(0.85, 1.15)
    const secHeight = base.secHeight * irng.range(0.85, 1.15)
    const dims = { secLen, secBeam, secHeight }
    // 4. seat point (consumes the remaining per-instance draws in fixed order).
    const pos = seatPosition(slot, k, count, layout, L, dims, sq, irng)

    // 5. build the mini-hull: inherit the primary's shape, override the dims +
    //    archetype, and zero deck/keel so it is centred on its wrapper origin.
    const miniParams = {
      ...primaryParams,
      length: secLen,
      beam: secBeam,
      height: secHeight,
      archetype: arch,
      deckOffset: 0,
      keelOffset: 0,
    }
    const mini = generateHull(miniParams, { seed: instSeed })

    // 6. wrap + seat.
    const wrapper = new THREE.Group()
    wrapper.name = `secondary:${k}`
    wrapper.add(mini.group)
    wrapper.position.set(pos.x, pos.y, pos.z)

    groups.push(wrapper)
    infos.push(mini.info)
  }

  return { groups, infos }
}
