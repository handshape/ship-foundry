// SHELL (layered hull system).
//
// An optional outer fairing that wraps the (combined) hull silhouette. It is
// built from a per-z-bin angular SECTOR TABLE — the origin-ray primitive the
// freeform hull path uses in modules.js: for every vertex of the wrapped group
// we record the FURTHEST origin distance per (z-bin, angular sector), then
// interpolate a smooth radius-at-(angle, z) and loft it into a control cage.
//
// The cage is MIRROR-SYMMETRIC across a chosen plane (`symmetry`), so the
// fairing reads as part of the ship rather than a separate symmetric object:
//   - 'yz' (default): symmetric across the YZ plane (x -> -x) — the ship's
//           port/starboard mirror. The starboard half (x >= 0) is sampled from
//           the silhouette and reflected to port.
//   - 'xz': symmetric across the XZ plane (y -> -y) — a top/bottom mirror.
//           The dorsal half (y >= 0) is sampled and reflected to the keel.
// The master half keeps the silhouette's true other-axis character (deck vs
// keel for 'yz', starboard vs port for 'xz'), so the fairing is NOT forced into
// 180° rotational symmetry the way a plain radius(angle) reconstruction would
// be for a centred body.
//
// Two renderings over the SAME cage:
//   - `fairing`: the cage through a cubic B-spline (NURBS) surface + tessellate
//                (a smooth skin over the hard-surface interior).
//   - `plate`:   a faceted ring grid directly over the cage (indexed quads +
//                flat fan caps) — the control cage IS the surface.
//
// Determinism: the only randomness is the partial-envelopment offset, drawn
// from a DEDICATED seeded rng (createRng(seed + SHELL_SEED_SALT)) that is
// independent of the ship rng. The same config + seed always produces the
// identical shell (same offset, same taper, same geometry).
//
// The terminal rings are CLAMPED to a narrow tip: a power-eased radial taper
// over TAPER_ZONE rings (each ring keeps its own z, so the taper has real
// length) keeps the clamped B-spline's tip blend narrow — a plain linear ease
// left a wide, flat cap wherever the wrapped hull's end radius was large.
//
// The shell is offset from the hulls by a seeded-random amount in Z (fore/aft)
// and Y (dorsal/keel) — bounded by `zOffset` / `yOffset` (fractions of the
// hull's length / height) — so it only PARTIALLY envelops them: the primary
// hull pokes out on the opposite side (a layered, "mounted fairing" read).
// 0 = fully centred (the old, fully-enveloping behaviour).
//
// Imports hull.js (groupEnvelope + SKIN_CTRL_STATIONS), nurbs.js
// (createSurface / tessellate + SKIN_RINGS / SKIN_GIRTH), and rng.js
// (createRng, a leaf). All are used only in function bodies and this module
// imports NO config binding, so the config.js -> shell.js -> hull.js chain is
// TDZ-safe.

import * as THREE from 'three'
import { createRng } from './rng.js'
import { createSurface, tessellate, SKIN_RINGS, SKIN_GIRTH } from './nurbs.js'
import { groupEnvelope, SKIN_CTRL_STATIONS } from './hull.js'

const SHELL_BINS = 200 // z-bins for the sector table (mirrors modules.js NBINS)
const SHELL_SECTORS = 24 // angular sectors around the origin (mirrors FREEFORM_SECTORS)
const SHELL_GIRTH = 32 // cage girth samples (>= sectors, sampled via radiusAt)
const NOSE_TIP_MIN = 0.04 // tip floor so the terminal ring never degenerates (mirrors hull.js)
const TAPER_ZONE = 4 // terminal control rings in the clamp zone
// TAPER_EASE: the power exponent on the clamp taper's (k/n) term. >1 keeps the
// terminal rings near the tip floor, so the clamped B-spline's tip blend (which
// mixes the first ~3 control rings, weighted toward ring 1) stays narrow; a
// linear ease (exponent 1) left a wide, flat cap on blunt hulls.
const TAPER_EASE = 3
// SHELL_SEED_SALT: the offset rng is seeded from (seed + salt), so the
// partial-envelopment offset is independent of the module/secondary/skin rng
// streams (mirrors SKIN_SEED_SALT / SECONDARY_SEED_SALT).
const SHELL_SEED_SALT = 0x5348454c // 'SHLC'

// Faceted ring grid directly over the cage (no NURBS smoothing): indexed quads
// with wrap-around girth + flat fan caps, mirroring the hull UV convention
// (u = station fraction, v = girth fraction) and the tessellate() winding.
function buildPlateGeometry(cage, S, G) {
  const pos = []
  const uv = []
  for (let s = 0; s < S; s++) {
    for (let g = 0; g < G; g++) {
      const p = cage[s][g]
      pos.push(p.x, p.y, p.z)
      uv.push(s / (S - 1), g / G)
    }
  }
  const indices = []
  for (let s = 0; s < S - 1; s++) {
    for (let g = 0; g < G; g++) {
      const a = s * G + g
      const b = s * G + ((g + 1) % G)
      const d = (s + 1) * G + g
      const e = (s + 1) * G + ((g + 1) % G)
      indices.push(a, b, e)
      indices.push(a, e, d)
    }
  }
  // Flat fan caps over the terminal rings (stern faces -Z, nose faces +Z),
  // matching tessellate()'s cap winding.
  const addCap = (ringRow, nose) => {
    const cIdx = pos.length / 3
    let cx = 0, cy = 0, cz = 0
    for (let g = 0; g < G; g++) {
      const i = (ringRow * G + g) * 3
      cx += pos[i]; cy += pos[i + 1]; cz += pos[i + 2]
    }
    cx /= G; cy /= G; cz /= G
    pos.push(cx, cy, cz)
    uv.push(0.5, 0.5)
    for (let g = 0; g < G; g++) {
      const cur = ringRow * G + g
      const nxt = ringRow * G + ((g + 1) % G)
      if (nose) indices.push(cIdx, cur, nxt)
      else indices.push(cIdx, nxt, cur)
    }
  }
  addCap(0, false) // stern
  addCap(S - 1, true) // nose
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3))
  geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(uv), 2))
  geometry.setIndex(indices)
  return geometry
}

// Build the shell wrapping `hullGroup` (the combined hull composition). Returns
// `{ group, info }` (a freeform HullInfo) or `null` when disabled / no geometry.
export function generateShell(params, { hullGroup, info, seed = 0 } = {}) {
  if (!params?.enabled || !hullGroup) return null
  const offset = params.offset ?? 0.15
  const smoothness = params.smoothness ?? 0.65
  const type = params.type ?? 'fairing'
  const symmetry = params.symmetry ?? 'yz'
  const zOffset = params.zOffset ?? 0.12
  const yOffset = params.yOffset ?? 0.3

  const zMin = info.sternZ ?? -((info.length ?? 0) / 2)
  const zMax = info.noseZ ?? (info.length ?? 0) / 2
  const zSpan = Math.max(1e-6, zMax - zMin)
  const binIndex = (z) => Math.max(0, Math.min(SHELL_BINS - 1, Math.floor(((z - zMin) / zSpan) * SHELL_BINS)))

  // 1. sector table: FURTHEST origin distance per (z-bin, angular sector). The
  //    "unpopulated" sentinel is -Infinity so the max update `r > table` writes.
  const tables = Array.from({ length: SHELL_BINS }, () => new Float64Array(SHELL_SECTORS).fill(-Infinity))
  const v = new THREE.Vector3()
  let hasGeometry = false
  hullGroup.traverse((o) => {
    if (!o.isMesh) return
    const pos = o.geometry?.attributes?.position
    if (!pos || pos.count === 0) return
    const mat4 = new THREE.Matrix4()
    o.updateWorldMatrix(true, false)
    mat4.copy(o.matrixWorld)
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(mat4)
      const r = Math.hypot(v.x, v.y)
      let ang = Math.atan2(v.y, v.x)
      if (ang < 0) ang += Math.PI * 2
      const sec = Math.min(SHELL_SECTORS - 1, Math.floor((ang / (Math.PI * 2)) * SHELL_SECTORS))
      const b = binIndex(v.z)
      if (r > tables[b][sec]) tables[b][sec] = r
      hasGeometry = true
    }
  })
  if (!hasGeometry) return null

  // 2. radiusAt(angle, z): circular interp between bracketing sectors with a
  //    nearest-populated-sector + nearest-non-empty-bin fallback (mirrors the
  //    freeform path in modules.js), so degenerate bins can't produce NaN.
  const populated = (t) => {
    for (let s = 0; s < SHELL_SECTORS; s++) if (t[s] !== -Infinity) return true
    return false
  }
  const sectorRadiusAt = (angle, b) => {
    let table = tables[b]
    if (!populated(table)) {
      let lo = b - 1
      while (lo >= 0 && !populated(tables[lo])) lo--
      let hi = b + 1
      while (hi < SHELL_BINS && !populated(tables[hi])) hi++
      if (lo < 0 && hi >= SHELL_BINS) return 0
      table = lo < 0 ? tables[hi] : tables[lo]
    }
    const a = ((angle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)
    const sf = (a / (Math.PI * 2)) * SHELL_SECTORS
    const k0 = Math.floor(sf) % SHELL_SECTORS
    const k1 = (k0 + 1) % SHELL_SECTORS
    const f = sf - Math.floor(sf)
    const r0 = table[k0]
    const r1 = table[k1]
    if (r0 === -Infinity && r1 === -Infinity) {
      let best = -1
      let bestDist = Infinity
      for (let s = 0; s < SHELL_SECTORS; s++) {
        if (table[s] === -Infinity) continue
        let d = Math.abs(s - k0)
        d = Math.min(d, SHELL_SECTORS - d)
        if (d < bestDist) {
          bestDist = d
          best = s
        }
      }
      return best >= 0 ? table[best] : 0
    }
    if (r0 === -Infinity) return r1
    if (r1 === -Infinity) return r0
    return r0 + (r1 - r0) * Math.max(0, Math.min(1, f))
  }
  const radiusAt = (angle, z) => sectorRadiusAt(angle, binIndex(z))

  // 3. cage: S stations x SHELL_GIRTH girth points, radius offset outward, with
  //    a centered longitudinal moving average (pre-smoothing) per girth angle.
  //    The ring is oriented so the MASTER half is g in [0, G/2] and the MIRROR
  //    half is g in (G/2, G) via g -> G-g (g=0 and g=G/2 are the two tips that
  //    lie on the symmetry plane). 'yz' starts the ring at top and takes the
  //    starboard (x>=0) side as master; 'xz' starts at starboard and takes the
  //    dorsal (y>=0) side as master.
  const S = SKIN_CTRL_STATIONS
  const G = SHELL_GIRTH
  // Girth angle per ring index. BOTH branches increase with g (counter-clockwise)
  // so the ring traversal — and therefore the triangle winding and outward
  // normals — matches the pre-symmetry shell. Only the START tip differs, which
  // sets which two tips lie on the symmetry plane: 'xz' starts at starboard
  // (g=0 at 0°, mirror plane y=0 has tips at 0°/180°); 'yz' starts at the keel
  // (g=0 at -90°, mirror plane x=0 has tips at -90°/90°). A clockwise start
  // would reverse the winding and flip the normals inside-out.
  const thetaOf = (g) => (symmetry === 'xz' ? (g / G) * Math.PI * 2 : -Math.PI / 2 + (g / G) * Math.PI * 2)
  // The silhouette angle to SAMPLE for ring index g: the master half samples
  // itself; the mirror half samples its master counterpart (g -> G-g). Placing
  // that radius at the mirror position makes the cage an exact reflection across
  // the symmetry plane while preserving the silhouette's other-axis character.
  const sampleAngleOf = (g) => (g <= G / 2 ? thetaOf(g) : thetaOf(G - g))
  const rawRadius = []
  for (let s = 0; s < S; s++) {
    const z = zMin + (s / (S - 1)) * zSpan
    const row = []
    for (let g = 0; g < G; g++) {
      row.push(radiusAt(sampleAngleOf(g), z) * (1 + offset))
    }
    rawRadius.push(row)
  }
  const W = 1 + Math.round(smoothness * 4) // 1 (no smoothing) .. 5
  const smoothed = rawRadius.map((row, s) =>
    row.map((_, g) => {
      let sum = 0
      let n = 0
      for (let k = -Math.floor(W / 2); k <= Math.ceil(W / 2); k++) {
        const si = s + k
        if (si < 0 || si >= S) continue
        sum += rawRadius[si][g]
        n++
      }
      return n ? sum / n : row[g]
    }),
  )

  // Build the cage (Vector3 per ring) and collapse the terminal rings toward a
  // narrow on-axis tip (mirrors the skin builders' taper).
  const cage = []
  for (let s = 0; s < S; s++) {
    const z = zMin + (s / (S - 1)) * zSpan
    const row = []
    for (let g = 0; g < G; g++) {
      const ang = thetaOf(g)
      const r = smoothed[s][g]
      row.push(new THREE.Vector3(Math.cos(ang) * r, Math.sin(ang) * r, z))
    }
    cage.push(row)
  }
  // CLAMP the terminal rings to a narrow tip. A power-eased radial taper over
  // TAPER_ZONE rings: each ring KEEPS ITS OWN z (no z-stacking), so the taper
  // has real length (a smooth clamped nose) rather than a vertical wall + flat
  // disc. The (k/n)^TAPER_EASE ease keeps the terminal rings near NOSE_TIP_MIN,
  // so the clamped B-spline's tip blend (which mixes the first ~3 control rings,
  // weighted toward ring 1) stays narrow even when the wrapped hull's end radius
  // is large — the fix for the old wide, flat caps.
  for (const end of [0, S - 1]) {
    const n = Math.min(TAPER_ZONE, S)
    for (let k = 0; k < n; k++) {
      const ringIdx = end === 0 ? k : S - 1 - k
      const t = k / n // 0 (terminal) -> ~0.75 (outermost)
      const shrink = NOSE_TIP_MIN + (1 - NOSE_TIP_MIN) * Math.pow(t, TAPER_EASE)
      for (const p of cage[ringIdx]) {
        p.x *= shrink
        p.y *= shrink
      }
    }
  }

  // 3b. Partial-envelopment offset: a seeded-random shift in Z (fore/aft) and Y
  // (dorsal/keel) so the shell only PARTIALLY wraps the hulls — the primary hull
  // pokes out on the opposite side. `zOffset` / `yOffset` bound the shift as a
  // fraction of the hull's length / height; the shell's own seeded rng (a fresh
  // createRng, independent of the ship rng) picks the direction + magnitude, so
  // the same config + seed reproduces the same offset. 0 = fully centred (the
  // old, fully-enveloping behaviour). Applied to the cage (not the group) so the
  // shell group stays at identity and the envelope + module seating see the
  // offset geometry directly.
  if (zOffset > 0 || yOffset > 0) {
    const rng = createRng((seed + SHELL_SEED_SALT) >>> 0)
    const dz = rng.range(-1, 1) * zOffset * (info.length ?? 0)
    const dy = rng.range(-1, 1) * yOffset * (info.height ?? 0)
    for (const row of cage) {
      for (const p of row) {
        p.y += dy
        p.z += dz
      }
    }
  }

  // 4. geometry: fairing = NURBS over the cage, plate = faceted ring grid.
  let geometry
  if (type === 'plate') {
    geometry = buildPlateGeometry(cage, S, G).toNonIndexed()
    geometry.computeVertexNormals() // flat normals (faceted look)
  } else {
    const surface = createSurface(cage, { periodicV: true })
    geometry = tessellate(surface, { rings: SKIN_RINGS, girth: SKIN_GIRTH, caps: true })
  }
  const mesh = new THREE.Mesh(geometry)
  mesh.name = 'shell'
  const group = new THREE.Group()
  group.name = 'shell'
  group.add(mesh)

  // 5. envelope + a freeform HullInfo so module seating uses the origin-ray
  //    sector table over the shell's dense tessellation.
  group.updateWorldMatrix(true, true)
  const env = groupEnvelope(group, { length: info.length, beam: info.beam, height: info.height })
  const shellInfo = {
    length: env.foreZ - env.aftZ,
    beam: env.starX - env.portX,
    height: env.topY - env.bottomY,
    noseZ: env.foreZ,
    sternZ: env.aftZ,
    archetype: 'shell',
    body: type,
    freeform: true,
    anchors: env.anchors,
  }
  return { group, info: shellInfo }
}
