// WINGS (layered hull system).
//
// 0-2 mirror-symmetric wing pairs mounted on the hull's flanks, each a lofted
// solid that can sweep fore/aft, dihedral up/down, curve, kink (angular dogleg:
// a crease in the spanwise y path), and taper (stubby -> long), and carry
// attachments: wingtip fixtures (nacelle / weapon / blister), mid-wing pods
// (ovoid / nacelle / outrigger / ram / gunpod, over/under/both), and surface guns
// mounted directly on the wing's top/bottom/both faces with leading/trailing/
// neutral chord bias. Off by default -> a true no-op for existing ships
// (generateWings returns { groups: [], infos: [] } BEFORE any rng draw or
// material use when disabled).
//
// Contiguity model (decision #1): CONNECTED, NOT WATERTIGHT. The wing is a
// single closed lofted solid whose root embeds into the hull; every
// pod/weapon embeds into the wing (intersecting meshes — the repo's existing
// convention: twin tubes + crossbeam, aft pods in the stern). No CSG/boolean
// union, no new deps.
//
// Seating: the wings seat on the HULLS, not the shell — the spine passes the
// combined-hull target (targetGroup ?? hull.group, targetInfo), the same args
// generateShell receives. The root x comes from the surface query
// (maxSideAt(mountZ)) minus an embed depth, so the root always intersects
// solid hull. Wings do NOT become the module seat target (a deliberate
// deviation: wings are thin appendages, not a body superstructure seats on).
//
// Wing local frame: origin at the wing ROOT (on the hull flank), SPAN outward
// along +/-X (starboard built explicitly, port MIRRORED), CHORD along Z (+Z
// forward = travel axis), THICKNESS along Y. At each spanwise station t:
//   x = rootX + t*span
//   z = zRoot + sweep*t*span (+ tipShape z-shift)
//   y = yRoot + dihedral*t*span + curvature*bend(t)*span
//       (+ kink dogleg: kinkRise ramp past kinkPos when kinked)
//   chord = lerp(rootChord, tipChord, t);  thick = chord*thickness
// with tipShape reshaping the last TIP_ZONE stations.
//
// Surface treatment: `sharp` = a dedicated faceted spanwise loft (closed
// section loop, side quads + flat fan caps, flat-shaded crisp edges);
// `skinned` = the same cage through createSurface + tessellate (nurbs.js) for
// a smooth B-spline skin, with cosmetic fillet collars at the pod junctions.
//
// Mirroring: the starboard wing is built once; the port wing is a MIRROR of
// the same geometry (x -> -x, normals mirrored, triangle winding reversed) —
// NOT a negative-scale mirror group (which would flip normals). Both wings of
// a pair share one material.
//
// Materials are assigned IN the builder (not by a spine traverse, which would
// clobber the attachments' distinct materials): the wing solid gets the
// spine's role material; the attachments get their own materials built here
// from glowColor (emissive: nacelle exhaust, weapon tips) and accent (the
// weapon-mount tone), mirroring modules.js's makeGlowMaterial / buildWeapon
// weaponMat inline.
//
// Determinism: all wing randomness flows from a DEDICATED per-pair salted rng
// (createRng(seed + WING_SEED_SALT + pairIdx * WING_INSTANCE_SALT)),
// independent of the ship rng — so module/texture draws are untouched. The
// attachment draw order is fixed: tip fixture -> mid-wing pods -> surface
// weapons. There is NO Math.random anywhere.
//
// Imports: three, rng.js (createRng, a leaf), modules.js (makeSurfaceQuery +
// the ADDITIVE weapon part-family exports — composition entry points and
// re-roll sets), nurbs.js (createSurface / tessellate), and hull.js
// (DEFAULT_LENGTH, a defensive fallback only). All used in function bodies
// and this module imports NO config binding, so the config.js -> wings.js ->
// modules.js chain stays TDZ-safe (same shape as secondary.js / shell.js).

import * as THREE from 'three'
import { createRng } from './rng.js'
import {
  makeSurfaceQuery,
  rollWeaponSpec,
  buildMount,
  buildBarrel,
  buildTip,
  biasedThickness,
  tipGlowMat,
  BARREL_MIN_LENGTH_FRAC,
  TIP_STYLES,
  SINGLE_BARREL_TIPS,
  RECT_BARRELS,
  ROUND_ONLY_TIPS,
} from './modules.js'
import { createSurface, tessellate } from './nurbs.js'
import { DEFAULT_LENGTH } from './hull.js'

// WING_SEED_SALT: the per-pair rng is seeded from (seed + salt + pair*inst),
// so the wing attachment rolls are independent of the module/secondary/skin/
// shell rng streams (mirrors SECONDARY_SEED_SALT / SHELL_SEED_SALT).
const WING_SEED_SALT = 0x57494e47 // 'WING'
// WING_INSTANCE_SALT: per-pair stream separator (mirrors SEC_INSTANCE_SALT).
const WING_INSTANCE_SALT = 3571

// --- geometry tuning constants ------------------------------------------------

// Spanwise control stations for BOTH surfaces (the sharp loft's rings and the
// skinned cage's control rows).
const SPAN_STATIONS = 12
// Section-loop samples: the sharp loft is faceted (few segments + flat
// shading = crisp edges); the skinned cage is smoothed by the B-spline.
const SHARP_SECTION_SEGMENTS = 10
const SKIN_SECTION_SEGMENTS = 16
// Skinned tessellation density along the span / around the section.
const SKIN_TESS_RINGS = 48
const SKIN_TESS_GIRTH = 32
// Degenerate-geometry guards (the in-builder safety net over the schema's
// bounded inputs): every station's chord/thickness is floored (mirroring
// hull.js's MIN_SCALE) and the root embed is a positive depth, so no parameter
// combination (min span/chord, max sweep/dihedral, `point` tip) can produce
// NaN, zero-area, or inverted-normal vertices.
const MIN_CHORD_FRAC = 0.01 // chord >= 1% of the hull's length
const MIN_THICK_FRAC = 0.008 // thickness >= 0.8% of the hull's length
const MIN_TIP_FIXTURE = 0.15 // absolute floor on the tip fixture's base radius
// Root embed into the hull flank: a small floor + a fraction of the root
// section's thickness (rootX = maxSideAt(mountZ) - embed).
const ROOT_EMBED_FLOOR = 0.35
const ROOT_EMBED_FRAC = 0.5
// mountY -> root y offset as a fraction of the hull's height.
const MOUNT_Y_FRACS = { level: 0, dorsal: 0.25, ventral: -0.25 }
// tipShape reshapes the last TIP_ZONE stations.
const TIP_ZONE = 3
const POINT_TIP_SCALE = 0.08 // 'point': chord multiplier at the very tip
const ROUND_TIP_SCALE = 0.6 // 'rounded': eased tip chord multiplier
const CLIPPED_TIP_SCALE = 0.4 // 'clipped': hard chord cut at the last station
const SWEPT_TIP_EXTRA = 0.16 // 'swept': extra aft z-shift (fraction of span)
// Spanwise curvature bow: a smooth sine bow, zero at root and tip.
const bend = (t) => Math.sin(Math.PI * t)
// Angular dogleg (kink variant) defensive clamps: the schema bounds kinkPos to
// [0.2, 0.8], but the builder floors guard un-normalized params so the
// (1 - kinkPos) divisor can never reach zero.
const KINK_POS_MIN = 0.05
const KINK_POS_MAX = 0.95
// Pair separation (pairs = 2): at least rootChord + 0.1 (fraction of length)
// so the aft pair's roots clear the fore pair's, capped so the clamped root
// range can never go empty on extreme root chords.
const PAIR_SPACING_BASE = 0.1
const PAIR_SPACING_CHORD_CAP = 0.45
// Root z clamp margin (fraction of the hull's length) at the nose/stern ends.
const ROOT_MARGIN = 0.1
// The nacelle pod's fore/aft taper (mirrors modules.js's POD_TAPER).
const NACELLE_TAPER = 0.92
// Weapon mount embed: how far the mount base is sunk into the wing face so it
// seats flush rather than floating (mirrors modules.js's WEAPON_EMBED).
const WING_WEAPON_EMBED = 0.18

const lerp = (a, b, t) => a + (b - a) * t
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

// --- wing solid geometry ------------------------------------------------------

// The spanwise station frames: per-station { x, y, z, hc, ht, chord, thick }
// with the sweep/dihedral/curvature/kink offsets, the tipShape reshaping, and
// the degenerate-geometry floors applied.
function buildStations(params, { rootX, yRoot, zRoot, spanX, rootChordL, tipChordL, L }) {
  const S = SPAN_STATIONS
  // Angular dogleg (kink variant): a slope break (crease) in the spanwise y
  // path at kinkPos — piecewise-linear, unlike the smooth sine `curvature`
  // bow. The outboard span ramps from 0 at the crease to kinkRise * spanX at
  // the tip (relative to the inboard linear extrapolation), so the crease slope
  // is kinkRise / (1 - kinkPos): + = up (gull), - = down (anhedral). kink =
  // false or kinkRise = 0 -> no offset (byte-identical wings). The crease falls
  // between stations, so the loft reads it as an angular slope change (crisp on
  // the faceted `sharp` surface, softened by the B-spline on `skinned`).
  const kinked = params.kink === true && (params.kinkRise ?? 0) !== 0
  const kinkPos = clamp(params.kinkPos ?? 0.5, KINK_POS_MIN, KINK_POS_MAX)
  const kinkRise = params.kinkRise ?? 0
  const stations = []
  for (let j = 0; j < S; j++) {
    const t = j / (S - 1)
    const x = rootX + t * spanX
    let z = zRoot + params.sweep * t * spanX
    let y = yRoot + params.dihedral * t * spanX + params.curvature * bend(t) * spanX
    if (kinked) y += kinkRise * Math.max(0, (t - kinkPos) / (1 - kinkPos)) * spanX
    let chord = lerp(rootChordL, tipChordL, t)
    // tipShape: reshape the last TIP_ZONE stations (u = 0..1 toward the tip).
    if (j >= S - TIP_ZONE) {
      const k = j - (S - TIP_ZONE)
      const u = (k + 1) / TIP_ZONE
      const smooth = u * u * (3 - 2 * u)
      switch (params.tipShape) {
        case 'point':
          chord *= lerp(1, POINT_TIP_SCALE, Math.pow(u, 1.4))
          break
        case 'rounded':
          chord *= lerp(1, ROUND_TIP_SCALE, smooth)
          break
        case 'clipped':
          if (k === TIP_ZONE - 1) {
            chord *= CLIPPED_TIP_SCALE
            z -= 0.1 * chord // a slight aft shift reads as the clipped angle
          }
          break
        case 'swept':
          z -= SWEPT_TIP_EXTRA * spanX * smooth
          break
        default:
          break // blunt: identity
      }
    }
    // Degenerate-geometry floors.
    chord = Math.max(chord, MIN_CHORD_FRAC * L)
    const thick = Math.max(chord * params.thickness, MIN_THICK_FRAC * L)
    stations.push({ x, y, z, hc: chord / 2, ht: thick / 2, chord, thick })
  }
  return stations
}

// Interpolate a station frame at an arbitrary span fraction t in [0, 1]
// (linear between the bracketing control stations).
function stationAt(stations, t) {
  const S = stations.length
  const f = clamp(t, 0, 1) * (S - 1)
  const j = Math.min(S - 2, Math.floor(f))
  const u = f - j
  const a = stations[j]
  const b = stations[j + 1]
  return {
    x: lerp(a.x, b.x, u),
    y: lerp(a.y, b.y, u),
    z: lerp(a.z, b.z, u),
    hc: lerp(a.hc, b.hc, u),
    ht: lerp(a.ht, b.ht, u),
    chord: lerp(a.chord, b.chord, u),
    thick: lerp(a.thick, b.thick, u),
  }
}

// The flattened closed section loop point at (station, girth index g of G):
// a flattened ellipse in the Y-Z plane — (y, z) = (yc + ht*cos(phi),
// zc + hc*sin(phi)), phi increasing. This traversal (top -> fore -> bottom ->
// aft) is CCW around +X, which is what the side-quad and cap windings below
// (and tessellate's, for the skinned cage) assume.
function sectionPoint(st, g, G, out) {
  const phi = (g / G) * Math.PI * 2
  out.set(st.x, st.y + st.ht * Math.cos(phi), st.z + st.hc * Math.sin(phi))
  return out
}

// `sharp`: the dedicated spanwise loft — a closed section loop swept along the
// span, stitched with side quads + flat fan caps (root faces -X into the hull,
// tip faces +X outward) -> ONE closed solid. Non-indexed + flat-shaded for
// crisp facets. UVs follow the hull convention (u = span fraction, v = girth
// fraction).
function buildSharpWingGeometry(stations) {
  const S = stations.length
  const G = SHARP_SECTION_SEGMENTS
  const pos = []
  const uv = []
  const idx = []
  const p = new THREE.Vector3()
  for (let j = 0; j < S; j++) {
    for (let g = 0; g < G; g++) {
      sectionPoint(stations[j], g, G, p)
      pos.push(p.x, p.y, p.z)
      uv.push(j / (S - 1), g / G)
    }
  }
  for (let j = 0; j < S - 1; j++) {
    for (let g = 0; g < G; g++) {
      const a = j * G + g
      const b = j * G + ((g + 1) % G)
      const d = (j + 1) * G + g
      const e = (j + 1) * G + ((g + 1) % G)
      idx.push(a, b, e)
      idx.push(a, e, d)
    }
  }
  // Flat fan caps. The ring is CCW around +X, so fan (center, next, current)
  // faces -X (the root cap: into the hull) and fan (center, current, next)
  // faces +X (the tip cap: outward). Same convention as tessellate()'s caps.
  const addCap = (ringRow, outward) => {
    const cIdx = pos.length / 3
    let cx = 0
    let cy = 0
    let cz = 0
    for (let g = 0; g < G; g++) {
      const i = (ringRow * G + g) * 3
      cx += pos[i]
      cy += pos[i + 1]
      cz += pos[i + 2]
    }
    cx /= G
    cy /= G
    cz /= G
    pos.push(cx, cy, cz)
    uv.push(0.5, 0.5)
    for (let g = 0; g < G; g++) {
      const cur = ringRow * G + g
      const nxt = ringRow * G + ((g + 1) % G)
      if (outward) idx.push(cIdx, cur, nxt)
      else idx.push(cIdx, nxt, cur)
    }
  }
  addCap(0, false) // root: faces -X (embedded in the hull)
  addCap(S - 1, true) // tip: faces +X (outward)
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3))
  geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(uv), 2))
  geometry.setIndex(idx)
  const flat = geometry.toNonIndexed()
  geometry.dispose()
  flat.computeVertexNormals() // flat normals: the faceted "sharp" look
  return flat
}

// `skinned`: the same cage through a cubic B-spline surface + tessellate for a
// smooth skin. The cage rows run root -> tip along +X and each ring is the
// section loop (CCW around +X), so tessellate's outward side winding and cap
// winding (root cap -X, tip cap +X) are all correct as-is.
//
// ENDPOINT PINNING: the uniform clamped basis in nurbs.js does NOT interpolate
// the terminal control rows — surface(0) is a blend of cage rows 0-2 and
// surface(1) a blend of the last active rows (this is why the skin-hull
// builders collapse their terminal rings). The wing surface must REACH its
// root station exactly (the root embeds into the hull) and its tip station
// exactly (the tip fixture seats on it), so the cage pins both ends with
// duplicated rows: [st0, st0, st0, st1, ..., st_{N-2}, stTip, stTip, stTip,
// stTip]. With surface(0) = (row0 + 4*row1 + row2)/6 and surface(1) over the
// last three active rows, both endpoints evaluate to the pinned station
// exactly, and the interior stays a smooth B-spline. (Local to wings.js — the
// shared basis is untouched, so existing skin hulls / shells are unchanged.)
function buildSkinnedWingGeometry(stations) {
  const ringOf = (st) => {
    const row = []
    const p = new THREE.Vector3()
    for (let g = 0; g < SKIN_SECTION_SEGMENTS; g++) {
      row.push(sectionPoint(st, g, SKIN_SECTION_SEGMENTS, p).clone())
    }
    return row
  }
  const N = stations.length
  const cage = [ringOf(stations[0]), ringOf(stations[0]), ringOf(stations[0])]
  for (let j = 1; j < N - 1; j++) cage.push(ringOf(stations[j]))
  const tipRing = ringOf(stations[N - 1])
  cage.push(tipRing, ringOf(stations[N - 1]), ringOf(stations[N - 1]), ringOf(stations[N - 1]))
  const surface = createSurface(cage, { periodicV: true })
  return tessellate(surface, { rings: SKIN_TESS_RINGS, girth: SKIN_TESS_GIRTH, caps: true })
}

// --- mirroring ----------------------------------------------------------------

// Reverse the triangle winding of a geometry (swap vertices 1 <-> 2 of each
// triangle), so a mirrored mesh's faces stay outward after x -> -x.
function reverseWinding(g) {
  const index = g.index
  if (index) {
    const a = index.array
    for (let i = 0; i < a.length; i += 3) {
      const t = a[i + 1]
      a[i + 1] = a[i + 2]
      a[i + 2] = t
    }
    index.needsUpdate = true
    return
  }
  for (const name of Object.keys(g.attributes)) {
    const attr = g.attributes[name]
    const size = attr.itemSize
    const arr = attr.array
    for (let tri = 0; tri + 2 < attr.count; tri += 3) {
      for (let s = 0; s < size; s++) {
        const i1 = (tri + 1) * size + s
        const i2 = (tri + 2) * size + s
        const tmp = arr[i1]
        arr[i1] = arr[i2]
        arr[i2] = tmp
      }
    }
    attr.needsUpdate = true
  }
}

// Mirror a built subtree across the YZ plane (x -> -x) into a NEW group: each
// mesh's transform is baked into a cloned geometry (the pair group is at
// identity, so world == pair-local), positions and normals get their x
// negated (a reflection maps n -> (-nx, ny, nz)), and the winding is reversed
// so normals stay outward. NO negative-scale mirror group (that would flip
// normals). Materials are shared (both wings of a pair read consistently).
function mirrorAcrossYZ(src) {
  const out = new THREE.Group()
  out.name = 'wings:port'
  src.updateWorldMatrix(true, true)
  src.traverse((o) => {
    if (!o.isMesh) return
    const g = o.geometry.clone()
    g.applyMatrix4(o.matrixWorld)
    const pos = g.attributes?.position
    if (pos) {
      for (let i = 0; i < pos.count; i++) pos.setX(i, -pos.getX(i))
      pos.needsUpdate = true
    }
    const nrm = g.attributes?.normal
    if (nrm) {
      for (let i = 0; i < nrm.count; i++) nrm.setX(i, -nrm.getX(i))
      nrm.needsUpdate = true
    }
    reverseWinding(g)
    const mesh = new THREE.Mesh(g, o.material)
    mesh.name = o.name
    out.add(mesh)
  })
  return out
}

// --- attachment part families (wings-local, self-contained) -------------------

// A +Z-aligned tapered engine pod: a tapered cylinder (fore end narrow) + a
// domed nose (+Z) + a glowing exhaust cap (-Z). Self-contained, mirroring the
// standard nacelle pod's visual language (buildNacellePod in modules.js).
function addNacellePod(parent, r, len, { x, y, z, glowMat, mat }) {
  const pod = new THREE.Group()
  pod.name = 'wingNacellePod'
  // CylinderGeometry's axis is +Y with radiusTop at +Y; rotate x by +90deg so
  // the narrow (fore) end points +Z.
  const body = new THREE.Mesh(new THREE.CylinderGeometry(r * NACELLE_TAPER, r, len, 14), mat)
  body.name = 'wingNacelleBody'
  body.rotation.x = Math.PI / 2
  pod.add(body)
  // Domed nose: an upper hemisphere rotated to cap the +Z (fore) end.
  const nose = new THREE.Mesh(new THREE.SphereGeometry(r * NACELLE_TAPER, 14, 8, 0, Math.PI * 2, 0, Math.PI / 2), mat)
  nose.name = 'wingNacelleNose'
  nose.rotation.x = Math.PI / 2
  nose.position.z = len / 2
  pod.add(nose)
  // Glowing exhaust cap at the aft (-Z) end, embedded slightly into the body.
  const exhaust = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.62, r * 0.62, r * 0.3, 12), glowMat)
  exhaust.name = 'wingNacelleExhaust'
  exhaust.rotation.x = Math.PI / 2
  exhaust.position.z = -len / 2 - r * 0.08
  pod.add(exhaust)
  pod.position.set(x, y, z)
  parent.add(pod)
}

// Cosmetic blend collars for SKINNED wings (intersecting solids — decision
// #1: connected, not unioned). They soften the pod-wing junction; sharp wings
// keep crisp intersections instead.
// A squashed dome straddling the wing face, wider than the pod (a fillet skirt
// for ovoid/blister pods).
function addCollarDome(parent, { x, y, z, r, mat }) {
  const m = new THREE.Mesh(new THREE.SphereGeometry(r * 1.12, 14, 10), mat)
  m.name = 'wingPodCollar'
  m.scale.set(1, 0.45, 1)
  m.position.set(x, y, z)
  parent.add(m)
}
// A fillet band around a Z-axis pod's waist (for the nacelle mid-wing pods).
function addCollarBand(parent, { x, y, z, r, mat }) {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.25, r * 1.25, r * 0.6, 14), mat)
  m.name = 'wingPodCollar'
  m.rotation.x = Math.PI / 2
  m.position.set(x, y, z)
  parent.add(m)
}

// Compose ONE wing-local weapon group from the exported weapon part families
// (the same rollWeaponSpec + buildMount/buildBarrel/buildTip + re-roll rules
// buildWeapon uses), rolling its OWN spec from the wings' per-wing rng stream
// (an independent draw order — wing weapons do not have to match buildWeapon's)
// and placing everything at absolute wing-local coords. Barrels always point
// +Z (the travel axis), matching the hull weapons' convention.
function buildWingWeapon(irng, { R, len, x, y, z, dirY, mat, glowMat }) {
  const preset = rollWeaponSpec(irng)
  const barrelCount = Math.round(lerp(preset.count[0], preset.count[1], irng.next()))
  // The tip is resolved AFTER the barrel count so a dish-like reflector (which
  // doesn't read on a multi-barrel mount) can be re-rolled — same rules as
  // buildWeapon (the re-roll sets are imported from modules.js).
  let tip = TIP_STYLES.includes(preset.tip) ? preset.tip : 'none'
  if (barrelCount > 1 && SINGLE_BARREL_TIPS.has(tip)) {
    const allowed = TIP_STYLES.filter((t) => !SINGLE_BARREL_TIPS.has(t))
    tip = allowed[Math.floor(irng.next() * allowed.length)]
  }
  if (RECT_BARRELS.has(preset.barrel) && ROUND_ONLY_TIPS.has(tip)) {
    const allowed = TIP_STYLES.filter((t) => !ROUND_ONLY_TIPS.has(t))
    tip = allowed[Math.floor(irng.next() * allowed.length)]
  }
  const glow = tipGlowMat(tip, glowMat)
  // ONE shared barrel spec per weapon (narrow-biased thickness, floor-guarded
  // length), exactly like buildWeapon's composition.
  const thickness = biasedThickness(preset.thickness[0], preset.thickness[1], irng.next())
  const lengthMult = Math.max(lerp(preset.length[0], preset.length[1], irng.next()), BARREL_MIN_LENGTH_FRAC)
  const br = R * thickness
  const bl = len * lengthMult

  const g = new THREE.Group()
  g.name = `wingWeapon:${preset.mount}`
  // 1. The mount (housing), sized to enclose the barrels. The base (contact
  //    plate) is at (x, y, z); the housing grows in the +dirY direction.
  g.add(buildMount(preset.mount, mat, { R, mountX: x, mountY: y, z, dirY }, br))
  // 2. The barrels: identical, spread in X around the mount centreline, the
  //    breech starting at z + R*0.2 and the axis pointing +Z.
  const barrelSpread = R * 0.18
  const barrelZ = z + R * 0.2
  const barrelY = y + dirY * R * 0.25
  for (let k = 0; k < barrelCount; k++) {
    const bx = barrelCount === 1 ? x : x + (k - (barrelCount - 1) / 2) * barrelSpread
    g.add(buildBarrel(preset.barrel, mat, { R, x: bx, y: barrelY, z: barrelZ, br, bl, nameSuffix: barrelCount > 1 ? String(k) : '' }))
  }
  // 3. The tip (muzzle accent) on EVERY barrel (one uniform muzzle finish).
  if (tip !== 'none') {
    for (let k = 0; k < barrelCount; k++) {
      const bx = barrelCount === 1 ? x : x + (k - (barrelCount - 1) / 2) * barrelSpread
      g.add(buildTip(tip, mat, glow, { R, x: bx, y: barrelY, z: barrelZ, br, bl, dirY }))
    }
  }
  return g
}

// --- attachments ---------------------------------------------------------------

// The wingtip fixture, built at the tip station's centre and EMBEDDED into the
// tip solid (centring the fixture on the tip guarantees an intersection: the
// fixture always contains points inside the tip section). Base size derived
// from the tip's local chord/thickness (a stubby wing gets a proportionally
// smaller fixture), scaled by params.tipSize. If tipWeapons > 0, additional
// weapons are mounted on the tip pod (forward-facing, +Z).
function buildTipFixture(params, st, { irng, weaponMat, glowMat, skinned }) {
  const g = new THREE.Group()
  const tipR = Math.max(st.chord * 0.3, st.thick * 0.9, MIN_TIP_FIXTURE) * (params.tipSize ?? 1)
  switch (params.tip) {
    case 'nacelle': {
      g.name = 'wingTipNacelle'
      const podLen = tipR * 3.2
      addNacellePod(g, tipR, podLen, { x: st.x, y: st.y, z: st.z, glowMat, mat: weaponMat })
      if (skinned) addCollarBand(g, { x: st.x, y: st.y, z: st.z, r: tipR, mat: weaponMat })
      // Tip weapons: mounted on the fore end of the nacelle pod.
      const tipWeapons = Math.max(0, Math.round(params.tipWeapons ?? 0))
      for (let w = 0; w < tipWeapons; w++) {
        const R = tipR * 0.7
        g.add(
          buildWingWeapon(irng, {
            R,
            len: R * 1.2,
            x: st.x,
            y: st.y + tipR * 0.5,
            z: st.z + podLen * 0.5,
            dirY: 1,
            mat: weaponMat,
            glowMat,
          }),
        )
      }
      break
    }
    case 'blister': {
      g.name = 'wingTipBlister'
      const pod = new THREE.Mesh(new THREE.SphereGeometry(tipR, 14, 10), weaponMat)
      pod.name = 'wingBlister'
      pod.scale.set(0.9, 0.85, 1.4)
      pod.position.set(st.x, st.y, st.z)
      g.add(pod)
      if (skinned) addCollarDome(g, { x: st.x, y: st.y, z: st.z, r: tipR, mat: weaponMat })
      // Tip weapons: mounted on top of the blister pod.
      const tipWeapons = Math.max(0, Math.round(params.tipWeapons ?? 0))
      for (let w = 0; w < tipWeapons; w++) {
        const R = tipR * 0.65
        g.add(
          buildWingWeapon(irng, {
            R,
            len: R * 1.1,
            x: st.x,
            y: st.y + tipR * 0.85 * 0.5,
            z: st.z,
            dirY: 1,
            mat: weaponMat,
            glowMat,
          }),
        )
      }
      break
    }
    case 'weapon': {
      g.name = 'wingTipWeapon'
      // A tip pod + a forward (+Z) barrel group on its back (the mount base
      // sinks into the pod's upper half; the barrels emerge from the pod's
      // fore end). The weapon rolls its OWN spec from the wings' rng stream.
      const podR = tipR * 0.8
      const pod = new THREE.Mesh(new THREE.SphereGeometry(podR, 14, 10), weaponMat)
      pod.name = 'wingTipPod'
      pod.scale.set(1, 0.9, 1.5)
      pod.position.set(st.x, st.y, st.z)
      g.add(pod)
      const R = podR * 0.85
      g.add(
        buildWingWeapon(irng, {
          R,
          len: R * 1.1,
          x: st.x,
          y: st.y + podR * 0.55,
          z: st.z,
          dirY: 1,
          mat: weaponMat,
          glowMat,
        }),
      )
      if (skinned) addCollarDome(g, { x: st.x, y: st.y, z: st.z, r: tipR, mat: weaponMat })
      // Additional tip weapons (if tipWeapons > 0): mounted on the pod's sides.
      const tipWeapons = Math.max(0, Math.round(params.tipWeapons ?? 0))
      for (let w = 0; w < tipWeapons; w++) {
        const R2 = podR * 0.6
        const sideOffset = (w === 0 ? -1 : 1) * podR * 0.9
        g.add(
          buildWingWeapon(irng, {
            R: R2,
            len: R2 * 1.0,
            x: st.x + sideOffset,
            y: st.y + podR * 0.3,
            z: st.z,
            dirY: 1,
            mat: weaponMat,
            glowMat,
          }),
        )
      }
      break
    }
    default:
      break // none
  }
  return g
}

// Mid-wing pods: an ovoid / engine-pod (nacelle) / pontoon-float (outrigger) /
// ram-pylon solid on the wing's top/bottom face per podSide/podCount, placed
// at a seeded fraction along span/chord, EMBEDDED into the wing (the pod
// overlaps the face by half its half-extent; the nacelle rests on the face,
// embedded 0.55r; the outrigger's strut embeds with the float hung clear of
// the face). `both` mirrors every pod onto the opposite face. Skinned mode
// adds fillet collars (except the angular ram, which keeps crisp
// intersections by design).
function buildMidWingPods(params, stations, { irng, weaponMat, glowMat, skinned }) {
  const g = new THREE.Group()
  g.name = 'wingPods'
  const shape = params.pods
  if (shape === 'none') return g
  const count = Math.max(1, Math.round(params.podCount ?? 1))
  const sides = params.podSide === 'both' ? [1, -1] : [params.podSide === 'over' ? 1 : -1]
  for (let k = 0; k < count; k++) {
    // Two seeded draws per pod position (span fraction + chord fraction); the
    // 'both' mirror reuses them (no extra draws).
    const tPod = 0.3 + irng.range(0, 0.5)
    const zFrac = irng.range(-0.22, 0.22)
    const st = stationAt(stations, tPod)
    const z = st.z + zFrac * st.chord
    const r = st.chord * 0.16
    for (const dirY of sides) {
      const yFace = st.y + dirY * st.ht
      if (shape === 'nacelle') {
        // Elongated +Z engine pod resting on the face (embedded 0.55r).
        const len = r * 5
        const y = yFace + dirY * r * 0.45
        addNacellePod(g, r, len, { x: st.x, y, z, glowMat, mat: weaponMat })
        if (skinned) addCollarBand(g, { x: st.x, y, z, r, mat: weaponMat })
      } else if (shape === 'ovoid') {
        const pod = new THREE.Mesh(new THREE.SphereGeometry(r, 14, 10), weaponMat)
        pod.name = 'wingPodOvoid'
        pod.scale.set(0.85, 1, 1.2)
        const y = yFace + dirY * r * 0.5
        pod.position.set(st.x, y, z)
        g.add(pod)
        if (skinned) addCollarDome(g, { x: st.x, y: yFace, z, r, mat: weaponMat })
      } else if (shape === 'outrigger') {
        // A flat pontoon float hung CLEAR of the face on a thin pylon strut
        // (a seaplane-float / external-tank read): the strut embeds into the
        // wing, the float hangs past a visible gap. No extra rng draws (the
        // position draws above are shared by every shape).
        const strutW = r * 0.22
        const embed = r * 0.3
        const gap = r * 0.8
        const floatHY = r * 0.42 // the float's half-height (scaled sphere)
        const strut = new THREE.Mesh(new THREE.BoxGeometry(strutW, gap + floatHY + embed, strutW), weaponMat)
        strut.name = 'wingPodStrut'
        strut.position.set(st.x, yFace + dirY * (gap + floatHY - embed) * 0.5, z)
        g.add(strut)
        const pod = new THREE.Mesh(new THREE.SphereGeometry(r, 14, 10), weaponMat)
        pod.name = 'wingPodFloat'
        pod.scale.set(0.7, 0.42, 1.5) // flat, chord-elongated pontoon
        pod.position.set(st.x, yFace + dirY * (gap + floatHY), z)
        g.add(pod)
        if (skinned) addCollarDome(g, { x: st.x, y: yFace, z, r: strutW * 1.6, mat: weaponMat })
      } else if (shape === 'ram') {
        // An angular ram pylon: a tapered square-section prism (a 4-sided
        // cylinder -> diamond cross-section) aligned along Z (the travel axis),
        // narrow at the fore end, straddling the face like a ram intake /
        // wedge fairing. A housing, not an engine: no glow, and no skinned
        // collar — the angular read keeps crisp intersections by design.
        const len = r * 3.6
        const pod = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.35, r, len, 4), weaponMat)
        pod.name = 'wingPodRam'
        pod.rotation.x = Math.PI / 2 // axis -> +Z; the narrow (fore) end forward
        pod.position.set(st.x, yFace + dirY * r * 0.3, z)
        g.add(pod)
      } else if (shape === 'gunpod') {
        // A gun pod: an elongated housing (cylinder, no turret/mount parts) with
        // weapon barrels exposed at its tip. Barrels roll their own spec from the
        // wings' per-wing rng stream, pointing +Z (the travel axis).
        const podLen = r * 4.5
        const podR = r * 0.75
        // Housing: a simple elongated cylinder embedded into the wing face.
        const housing = new THREE.Mesh(
          new THREE.CylinderGeometry(podR, podR * 0.85, podLen, 8),
          weaponMat,
        )
        housing.name = 'wingPodGunHousing'
        housing.rotation.x = Math.PI / 2 // axis -> +Z
        housing.position.set(st.x, yFace + dirY * podR * 0.5, z)
        g.add(housing)
        if (skinned) addCollarBand(g, { x: st.x, y: yFace + dirY * podR * 0.5, z, r: podR, mat: weaponMat })

        // Barrels: roll a weapon spec but emit ONLY the barrels (no mount, no tip
        // unless it's a muzzle accent that belongs on the barrel itself).
        const preset = rollWeaponSpec(irng)
        const barrelCount = Math.round(lerp(preset.count[0], preset.count[1], irng.next()))
        const thickness = biasedThickness(preset.thickness[0], preset.thickness[1], irng.next())
        const lengthMult = Math.max(lerp(preset.length[0], preset.length[1], irng.next()), BARREL_MIN_LENGTH_FRAC)
        const br = podR * 0.5 * thickness
        const bl = podLen * 0.4 * lengthMult

        // Barrels emerge from the pod's fore end, pointing +Z.
        const barrelZ = z + podLen * 0.5
        const barrelY = yFace + dirY * podR * 0.5
        const barrelSpread = br * 0.36
        for (let k = 0; k < barrelCount; k++) {
          const bx = barrelCount === 1 ? st.x : st.x + (k - (barrelCount - 1) / 2) * barrelSpread
          g.add(buildBarrel(preset.barrel, weaponMat, { R: podR, x: bx, y: barrelY, z: barrelZ, br, bl, nameSuffix: barrelCount > 1 ? String(k) : '' }))
        }
      }
      // Any other shape (including a legacy 'cyl' from an old saved config —
      // normalizeConfig already falls it back to 'none') adds nothing.
    }
  }
  return g
}

// Surface weapons: 0-N gun emplacements mounted directly on the wing's face(s),
// composed from the exported weapon part families, barrels +Z, the mount base
// embedded into the face (WING_WEAPON_EMBED). Placement honors surfaceWeaponSide
// (top / bottom / both) and weaponBias (neutral / leading / trailing chord bias).
function buildSurfaceWeapons(params, stations, { irng, weaponMat, glowMat }) {
  const g = new THREE.Group()
  g.name = 'wingGuns'
  const n = Math.max(0, Math.round(params.surfaceWeapons ?? 0))
  if (n === 0) return g

  // Determine which faces to mount on.
  const side = params.surfaceWeaponSide ?? 'top'
  const faces = side === 'both' ? [1, -1] : [side === 'top' ? 1 : -1]

  // Chordwise z-bias range: leading (forward half), trailing (aft half), or
  // neutral (full chord). zFrac is a fraction of the local chord.
  const bias = params.weaponBias ?? 'neutral'
  const zMin = bias === 'leading' ? -0.4 : bias === 'trailing' ? 0 : -0.3
  const zMax = bias === 'leading' ? 0 : bias === 'trailing' ? 0.4 : 0.3

  for (let k = 0; k < n; k++) {
    const tW = n === 1 ? 0.6 : 0.35 + (0.5 * k) / (n - 1)
    const st = stationAt(stations, tW)
    const R = st.chord * 0.2
    // Seeded chordwise offset within the bias range.
    const zFrac = irng.range(zMin, zMax)
    const z = st.z + zFrac * st.chord

    for (const dirY of faces) {
      const yFace = st.y + dirY * st.ht
      const y = yFace - dirY * R * WING_WEAPON_EMBED
      g.add(buildWingWeapon(irng, { R, len: R * 0.95, x: st.x, y, z, dirY, mat: weaponMat, glowMat }))
    }
  }
  return g
}

// --- one wing pair -------------------------------------------------------------

// Build one wing pair: the starboard wing solid + its fixtures (in the fixed
// order tip -> pods -> guns), then the port wing as an exact YZ mirror. Both
// wings share the role material (solids) and the attachment materials. The
// returned wrapper group is at identity; the spine adds it to the ship.
function buildWingPair(params, { pairIdx, L, H, sq, zRoot, irng, roleMaterial, weaponMat, glowMat }) {
  const spanX = params.span * L
  const rootChordL = params.rootChord * L
  const tipChordL = params.tipChord * L
  const yRoot = (MOUNT_Y_FRACS[params.mountY] ?? 0) * H
  // Root embed: the root plane sits `embed` inside the hull's flank extent at
  // zRoot. The floor keeps the root inside even when the thickness fraction is
  // large; the flankX * 0.35 guard keeps rootX positive (inside the hull) on
  // heavily tapered flanks where flankX - embed would cross the centreline.
  const rootThick = rootChordL * params.thickness
  const flankX = sq.maxSideAt(zRoot)
  const embed = Math.max(ROOT_EMBED_FLOOR, rootThick * ROOT_EMBED_FRAC)
  const rootX = Math.max(flankX - embed, flankX * 0.35)

  const stations = buildStations(params, { rootX, yRoot, zRoot, spanX, rootChordL, tipChordL, L })
  const skinned = params.surface === 'skinned'
  const wingGeo = skinned ? buildSkinnedWingGeometry(stations) : buildSharpWingGeometry(stations)
  const wingMesh = new THREE.Mesh(wingGeo, roleMaterial)
  wingMesh.name = 'wingSolid'

  const stbd = new THREE.Group()
  stbd.name = 'wings:stbd'
  stbd.add(wingMesh)
  // Attachments in the FIXED draw order: tip fixture -> mid-wing pods ->
  // surface weapons (the per-pair rng stream is consumed in this order).
  const tipSt = stations[stations.length - 1]
  stbd.add(buildTipFixture(params, tipSt, { irng, weaponMat, glowMat, skinned }))
  stbd.add(buildMidWingPods(params, stations, { irng, weaponMat, glowMat, skinned }))
  stbd.add(buildSurfaceWeapons(params, stations, { irng, weaponMat, glowMat }))

  const wrapper = new THREE.Group()
  wrapper.name = `wings:${pairIdx}`
  wrapper.add(stbd)
  wrapper.add(mirrorAcrossYZ(stbd))

  const info = {
    pair: pairIdx,
    spanX,
    rootX,
    yRoot,
    zRoot,
    tip: { x: tipSt.x, y: tipSt.y, z: tipSt.z },
  }
  return { group: wrapper, info }
}

// --- main ----------------------------------------------------------------------

// Build the wing set for a hull. Returns `{ groups, infos }` (the
// secondary.js pattern — empty arrays when disabled, so the spine needs no
// null check):
//   groups: one wrapper THREE.Group per pair (named `wings:<pairIdx>`), each
//           holding the starboard + port wing and their fixtures, at identity.
//   infos:  a lightweight per-pair info (span/root/tip dims).
//
// `hullGroup`/`info` are the combined-hull target (targetGroup ?? hull.group,
// targetInfo) — the same args generateShell receives. `roleMaterial` is the
// spine's setFor(wings.surfaceRole, 0).hullMat (assigned to the wing solids;
// the attachments carry their own materials built here). `glowColor` (palette
// [3]) drives the emissive exhaust/tip glow; `accent` (palette [2]) the
// weapon-mount tone.
export function generateWings(params, { hullGroup, info, seed = 0, roleMaterial, glowColor, accent } = {}) {
  // Disabled (or no hull to seat on): return BEFORE any rng draw or material
  // use, so the default is a true no-op (no wings: nodes, no texture sets).
  if (!params?.enabled || !hullGroup || !info) return { groups: [], infos: [] }

  const L = info.length ?? DEFAULT_LENGTH
  const H = info.height ?? 0
  const pairs = Math.max(1, Math.round(params.pairs ?? 1))

  // The hull flank query (the same origin-ray/bin primitive the secondary
  // seating and module placement use). The combined group is at identity when
  // this runs, so world == hull-local (matching secondary.js).
  hullGroup.updateWorldMatrix(true, true)
  const sq = makeSurfaceQuery(hullGroup, info)

  // Attachment materials, built once per call and shared by all pairs (a ship
  // reads as a coherent light signature / gun family). The accent/glow
  // fallbacks mirror modules.js's buildWeapon (DEFAULT_PALETTE[1]) and
  // makeGlowMaterial (DEFAULT_PALETTE[3]); wings.js imports no config binding.
  const accentHex = accent ?? '#5b6472'
  const weaponMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(accentHex),
    metalness: 0.35,
    roughness: 0.5,
  })
  const glowMat = new THREE.MeshStandardMaterial({
    color: 0x0a1420,
    emissive: glowColor ?? 0x66d9ff,
    emissiveIntensity: 1.4,
    roughness: 0.35,
    metalness: 0.2,
  })

  // Pair roots along the hull: pair 0 at mountZ, pair 1 a further spacing
  // forward (+Z). Both clamped to the hull's z-range with a margin; the
  // separation is at least rootChord + 0.1 (fraction of length, chord capped
  // so the clamped range can never go empty) so the pairs never overlap.
  const zMin = info.sternZ ?? -L / 2
  const zMax = info.noseZ ?? L / 2
  const margin = ROOT_MARGIN * L
  const spacing = pairs > 1 ? (Math.min(params.rootChord ?? 0.42, PAIR_SPACING_CHORD_CAP) + PAIR_SPACING_BASE) * L : 0
  const z0 = clamp((params.mountZ ?? 0) * L, zMin + margin, zMax - margin - spacing)

  const groups = []
  const infos = []
  for (let i = 0; i < pairs; i++) {
    // Per-pair salted rng stream (independent of the ship rng).
    const instSeed = (seed + WING_SEED_SALT + i * WING_INSTANCE_SALT) >>> 0
    const irng = createRng(instSeed)
    const pair = buildWingPair(params, {
      pairIdx: i,
      L,
      H,
      sq,
      zRoot: z0 + i * spacing,
      irng,
      roleMaterial,
      weaponMat,
      glowMat,
    })
    groups.push(pair.group)
    infos.push(pair.info)
  }
  return { groups, infos }
}