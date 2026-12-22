import * as THREE from 'three'
import { createRng } from './rng.js'
import { varyModuleTone, DEFAULT_PALETTE } from './config.js'
import { TWIN_TUBE_OFFSET, TWIN_TUBE_BEAM, TWIN_CROSSBEAM_H, DEFAULT_LENGTH, DEFAULT_BEAM, DEFAULT_HEIGHT } from './hull.js'

// SUPERSTRUCTURE & MODULES (SP-05 owns the full catalog).
//
// Contract:
//   generateModules(moduleParams, hullInfo, { material } = {}) -> THREE.Group
//   - Returns a Group in hull-local space (same space as the hull geometry).
//   - Forward = +Z. Placement uses `hullInfo` (dimensions + anchors).
//   - Uses the supplied `material` when given (shared with the hull), otherwise
//     a default.
//   - Deterministic given (moduleParams, hullInfo, rng): no Math.random.
//
// Catalog: bridge, commandSpike, nacelles, weapons, sensorMast,
// antenna, hangar. Each is a builder (rng, ctx) -> THREE.Group that places
// its meshes on the hull via the anchors. `generateModules` counts instances
// per module from density + per-module config, then calls the builder once per
// instance so the returned group's child count grows with density.
//
// Every module type is a family of distinct multi-part, multi-material,
// multi-style geometries, so nothing is instanced: each instance is built as an
// individual group. Correctness + per-style distinctness matter more than the
// draw-call win (engines are few, 2..8; the other "greeble-like" repeats are
// small counts too).

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
const lerp = (a, b, t) => a + (b - a) * t
const PI2 = Math.PI * 2

// --- module tuning constants -------------------------------------------------
// Pod taper ratio (the pod's aft end is narrower than its fore end by this
// fraction). Used by the standard + crystal pod builders.
const POD_TAPER = 0.92

// Weapon mount embed: how far the weapon base is sunk into the hull surface so
// it seats flush rather than floating.
const WEAPON_EMBED = 0.18

// Minimum barrel length (×len). Guards against a zero-height (degenerate) barrel
// cylinder when the length rolls to a recessed emitter. 0.02 is just a sliver —
// the barrel reads as flush/recessed with only the tip visible.
// Exported (additive) so the wings layer can compose wing-local weapons from
// the same part families (see wings.js).
export const BARREL_MIN_LENGTH_FRAC = 0.02

// Fit-guard embed: the floor + fraction used by bridge, commandSpike,
// sensorMast, and antenna to keep modules from clipping through the hull.
const EMBED_FLOOR = 0.1
const EMBED_FRAC = 0.2

// Aft pod radius fraction (× min(beam, height) × size).
const AFT_POD_RADIUS_FRAC = 0.2

// Insect hull surface boost: the bin extrema under-sample the ellipsoid bulges,
// so the actual surface is ~11% larger than the single-ellipse formula.
const INSECT_SURFACE_BOOST = 1.11

// Nacelle pair-RNG seed multiplier (per-pair derived seed).
const PAIR_SEED_MULT = 7919

function defaultMaterial() {
  return new THREE.MeshStandardMaterial({ color: 0x9aa7b8, metalness: 0.5, roughness: 0.6 })
}

// Build a glow material from a single emissive colour. One colour is shared by
// EVERY glowing part on a given ship (see `glowColor` in generateModules), so
// a ship reads as a coherent light signature rather than a rainbow of accents.
// `glowColor` is a hex string (palette[3]) or a number; null/undefined falls
// back to the pre-redesign cyan.
function makeGlowMaterial(glowColor) {
  const emissive = glowColor === null || glowColor === undefined ? parseInt(DEFAULT_PALETTE[3].slice(1), 16) : glowColor
  return new THREE.MeshStandardMaterial({
    color: 0x0a1420,
    emissive,
    emissiveIntensity: 1.4,
    roughness: 0.35,
    metalness: 0.2,
  })
}


// Superstructure style options. Each component gets a small family of distinct
// base geometries; a missing/invalid `style` value falls back to the named
// default (the pre-redesign look) in each builder.
// Nacelle strut sweep options (how the support strut slants along the travel
// axis). A missing/invalid value falls back to 'straight' in buildNacelle.
export const NACELLE_STRUT_STYLES = ['forward', 'straight', 'aft']

// Nacelle vertical lift options: how high the pod is raised above the centreline
// on its strut (0 = level with the deck, 1 = raised a full hull-height). A
// missing/invalid value falls back to 0 in buildNacelle. The strut is always long
// enough to clear the hull's tapered flank at the pod's fore end.
export const NACELLE_LIFT_OPTIONS = [0, 0.35, 0.7, 1]

// Nacelle vertical-position options: where the pod sits relative to the hull's
// midships "waterline" (the centreline, y = 0), for the PYLON mount. The pod is
// always mounted on its strut (the strut runs hull -> pod and follows the pod's
// height, so the connection is preserved at every position). A missing/invalid
// value falls back to 'level' in buildNacelle.
//   up    -> pod raised above the centreline (top of the hull)
//   level -> pod on the centreline (the waterline)
//   down  -> pod lowered below the centreline (bottom of the hull)
export const NACELLE_ANGLE_OPTIONS = ['up', 'level', 'down']

// Nacelle trailing-end (aft cap) options: the shape of the pod's aft end (-Z).
// A missing/invalid value falls back to 'dome' in buildNacelle. The pod body is
// tapered (narrower at the fore end); these caps finish the aft end in a
// distinct form so a ship's nacelles read as a varied set:
//   dome     -> a glowing hemisphere (mirrors the fore dome, a bright exhaust cap)
//   point    -> a tapered cone to a sharp point (a needle-like exhaust tip)
//   scallop  -> a recessed, scalloped cut-out: a ring with a glowing concave dish
//   flared   -> a flared bell/cone that widens aft (a nozzle-like exhaust)
//   vented   -> a flat cap with a glowing central port + a ring of small vents
export const NACELLE_TAIL_OPTIONS = ['dome', 'point', 'scallop', 'flared', 'vented', 'cowled']
// The pod's BODY type: 'standard' is the current long tapered cylinder pod;
// 'crystal' is a faceted hexagonal prism with pointed caps at both ends (the old
// crystal engine, now a nacelle pod). Independent of mount — a crystal pod can
// be pylon/aft/waist mounted.
export const NACELLE_TYPES = ['standard', 'crystal', 'cluster', 'spindle', 'spindleX', 'spindleY', 'boxy']
// The pod's MOUNT configuration (replaces the old engineBlocks system): the
// three propulsion layouts a ship can have. Only one mount per ship.
//   pylon -> long pods on swept struts off the flank (the current nacelle look).
//   aft   -> short stubby pods mounted at the stern, no nose components.
//   waist -> a set of pods mounted directly on the hull's waist (midship flank).
export const NACELLE_MOUNTS = ['pylon', 'aft', 'waist']

export const BRIDGE_STYLES = ['faceted', 'dome', 'nose', 'capsule', 'pillbox']
export const COMMAND_SPIKE_STYLES = ['spike', 'dish', 'array']
export const HANGAR_STYLES = ['bay', 'pod', 'dock']
export const HANGAR_POSITIONS = ['side', 'nose', 'chin', 'belly']
export const SENSOR_MAST_STYLES = ['mast', 'pole', 'ring']
export const ANTENNA_STYLES = ['whip', 'array', 'dish']

// Hull-feature style options: flavour equipment mounted on the hull. Each is a
// distinct multi-part, multi-material geometry built in a local frame (base at
// the origin, extending +Y) and oriented normal to the surface (body) or +Z
// (nose). `mixed` is a variety mode: each instance resolves a random concrete
// type via its per-instance sub-rng. A missing/invalid value falls back to
// 'greeble' in resolveHullFeatureStyle.
export const HULL_FEATURE_STYLES = [
  'antennaCluster',
  'dome',
  'greeble',
  'roundel',
  'rcsThrusters',
  'panelHatch',
  'lightBank',
  'mixed',
]
// Where on the hull a hull feature is mounted: 'body' = normal to the surface
// (paired, mirrored across the centreline); 'nose' = a single nose-tip feature
// pointing +Z (centreline, not mirrored). A missing/invalid value falls back to
// 'body' in buildHullFeature.
export const HULL_FEATURE_POSITIONS = ['body', 'nose']
// The concrete (non-variety) hull-feature types, used by `mixed` resolution.
const HULL_FEATURE_CONCRETE = HULL_FEATURE_STYLES.filter((s) => s !== 'mixed')
// Per-instance sub-rng seed multiplier: instance i's rng is seeded by
// (seed + i * HF_SEED_MULT), so each instance is fully determined by
// (seed, i) — independent of iteration order (see buildHullFeature).
const HF_SEED_MULT = 6151

// Weapon generation is MODULAR and ALWAYS RANDOM: every weapon is composed from
// a fresh assortment of a MOUNT (the housing/blister the barrels emerge from),
// 1-3 BARRELS (varying style, thickness, and length), and a TIP (the muzzle-end
// accent). Every barrel keeps its axis aligned with the travel direction (+Z,
// the ship's forward). The combination is rolled from the seeded rng per
// weapon, so different ships (and different weapons on a ship) get distinct
// emplacements — the old curated "style" presets are obsolete.
//
// Mounts — the housing/blister the barrels emerge from. Each is built tall
// enough to enclose the thickest barrel so the breech sits fully inside.
export const MOUNT_STYLES = ['dome', 'hex', 'boxy', 'faceted', 'angular', 'low']
// Barrels — the gun tubes, varying in style (profile), thickness (radius ×R),
// and length (×len).
export const BARREL_STYLES = ['standard', 'lance', 'fat', 'tapered', 'rail', 'boxed']
// Tips — the muzzle-end accent. 'none' is a plain mat muzzle step (no glow);
// the rest carry the ship's single emissive accent (ctx.glowMat).
export const TIP_STYLES = ['none', 'glow', 'dish', 'brake', 'suppressor', 'ring', 'rail', 'reflector']

// The open-assortment ranges a weapon is rolled from. `thickness`/`length` are
// [lo, hi] multipliers (on R and len respectively); `length` can roll to a
// recessed near-zero (a flush beam emitter, only the tip glows).
// Exported (additive) for the wings layer's wing-local weapon rolls.
export const WEAPON_THICKNESS = [0.05, 0.13]
export const WEAPON_LENGTH = [0.05, 2.0]
// Narrow-barrel bias: a power exponent applied to the rng value before lerping
// across the thickness range. >1 skews the result toward the LOW (narrow) end,
// so most barrels come out thin and only occasionally a thicker one. 1.8 is a
// strong bias (the median barrel lands at ~38% of the range instead of 50%).
const THICKNESS_NARROW_BIAS = 1.8
// Lerp across [lo, hi] with a narrow bias: the rng value is raised to the bias
// power first, skewing the sample toward lo (narrow). Deterministic in the rng.
// Exported (additive, its narrow-bias default is baked in) so the wings layer
// rolls wing-local weapon barrels with the same narrow-barrel character.
export function biasedThickness(lo, hi, r, bias = THICKNESS_NARROW_BIAS) {
  return lo + (hi - lo) * Math.pow(r, bias)
}
// Roll a fresh weapon combination from ALL the modular parts: any mount, 1-3
// barrels, any barrel family, any thickness/length, any tip. Deterministic in
// the rng, so the same seed reproduces the same weapon.
// Exported (additive) so the wings layer can roll its OWN weapon specs from
// its per-wing salted rng (an independent draw stream) while reusing the same
// part families + re-roll rules, so wing guns read consistently.
export function rollWeaponSpec(rng) {
  const pick = (arr) => arr[Math.floor(rng.next() * arr.length)]
  return {
    mount: pick(MOUNT_STYLES),
    count: [1, 3],
    barrel: pick(BARREL_STYLES),
    thickness: WEAPON_THICKNESS,
    length: WEAPON_LENGTH,
    tip: pick(TIP_STYLES),
  }
}

// Where on the hull the weapons are mounted (independent of `style`/preset,
// which is the weapon's own geometry). A missing/invalid value falls back to
// 'top' in buildWeapon. `chin` = forward-bottom (under the nose), `belly` =
// ventral keel line, `top` = the classic upper girdle ring.
export const WEAPON_POSITIONS = ['top', 'chin', 'belly', 'nose']

// Tips that carry an emissive accent (the rest are mat-only). Every glowing
// part shares the ship's single glow material (ctx.glowMat, built from
// palette[3] in generateModules) so a ship's lights read as one coherent
// signature. Exported (additive) for the wings layer's tip re-roll rules.
export const GLOW_TIPS = new Set(['glow', 'dish', 'suppressor', 'ring', 'rail', 'reflector'])
// Return the shared glow material for tips that glow, else null (mat-only tips
// have no emissive accent). Exported (additive) for the wings layer.
export function tipGlowMat(tip, sharedGlowMat) {
  return GLOW_TIPS.has(tip) ? sharedGlowMat : null
}
// Dish-like reflectors (a single concave bowl) don't read on a multi-barrel
// mount — each barrel needs its own muzzle, and a shared dish/reflector would
// straddle the barrels. Forbid these tips on weapons with more than one barrel.
// Exported (additive) for the wings layer's wing-local weapon rolls.
export const SINGLE_BARREL_TIPS = new Set(['dish', 'reflector'])
// Barrel families with a RECTANGULAR cross-section (a box, not a round tube).
// Tips that wrap the barrel's circumference (the round double-frustum brake)
// don't fit these, so they're re-rolled on rectangular barrels. Exported
// (additive) for the wings layer.
export const RECT_BARRELS = new Set(['rail', 'boxed'])
// Tips that only fit a ROUND barrel cross-section (re-rolled on rectangular
// barrels). The brake's double-frustum is a round bicone that would float oddly
// around a boxy barrel. Exported (additive) for the wings layer.
export const ROUND_ONLY_TIPS = new Set(['brake'])

// Derive a glass tint from the ship's single emissive colour: a brightened
// version for the glass body + a darker attenuation colour so glazing reads as
// the ship's light signature (tinted, refracting, faintly emissive) rather than
// a fixed cyan/violet. Returns a tint/attenuation pair as THREE.Color.
function glassTint(glowColor) {
  const base = new THREE.Color(glowColor === null || glowColor === undefined ? 0x66d9ff : glowColor)
  // Brighten toward white so the glass body reads as lit glazing, not a dark
  // solid; the attenuation colour is the raw emissive hue (the deeper tint).
  const tint = base.clone().lerp(new THREE.Color(0xffffff), 0.55)
  const attenuation = base.clone()
  return { tint, attenuation }
}

// Viewscreen glass: a real transmission material so bridge windows/domes read as
// glazing (see-through, refracting, lightly tinted by the ship's emissive)
// rather than a flat emissive slab. A faint emissive keeps a hint of "lit
// cabin" glow. Built per-ship from the single `glowColor`.
function glassMaterial(glowColor) {
  const { tint, attenuation } = glassTint(glowColor)
  return new THREE.MeshPhysicalMaterial({
    color: tint,
    metalness: 0.0,
    roughness: 0.06,
    transmission: 1.0, // fully transmissive -> glass, not a solid
    thickness: 0.6,
    ior: 1.45, // glass index of refraction
    attenuationColor: attenuation,
    attenuationDistance: 4,
    clearcoat: 1.0,
    clearcoatRoughness: 0.08,
    envMapIntensity: 1.2,
    // A whisper of emissive so the cabin reads as lit, not dead glass.
    emissive: tint.clone().multiplyScalar(0.18),
    emissiveIntensity: 0.25,
    transparent: true,
    opacity: 1.0,
  })
}

// Crystal engine glass: a glassy, ONLY-SLIGHTLY-emissive transmission material
// (unlike the bright glow of the other engine styles). The faint emissive +
// transmission makes it read as a glowing crystal in the ship's signature hue.
// Built per-ship from the single `glowColor`.
function crystalGlassMaterial(glowColor) {
  const { tint, attenuation } = glassTint(glowColor)
  return new THREE.MeshPhysicalMaterial({
    color: tint,
    metalness: 0.0,
    roughness: 0.08,
    transmission: 0.92, // mostly glass
    thickness: 1.2,
    ior: 1.6, // crystal-like refraction
    attenuationColor: attenuation,
    attenuationDistance: 2.5,
    clearcoat: 1.0,
    clearcoatRoughness: 0.05,
    envMapIntensity: 1.4,
    // Slightly emissive (NOT the bright 1.4 of the glow materials).
    emissive: tint.clone().multiplyScalar(0.55),
    emissiveIntensity: 0.45,
    transparent: true,
    opacity: 1.0,
  })
}

// Resolve an anchor vector to a finite fallback when the hull did not provide
// it, so no NaN vertices can ever be produced.
function resolveAnchor(anchors, name, fallback) {
  const v = anchors?.[name]
  if (v && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z)) return v
  return fallback
}

// --- fit guard: hull-surface query -------------------------------------------
//
// Modules are placed at fixed offsets from the hull ENVELOPE anchors. On some
// bodies (saucer, wedge, insect, twin) the real surface sits INSIDE the
// envelope, so a fixed offset can leave a module's base floating in empty
// space. The fit guard fixes that with two complementary mechanisms:
//
//   1. SURFACE QUERY — makeSurfaceQuery() returns a function that, given a
//      direction and an in-plane coordinate, reports where the ACTUAL hull
//      surface is (not the envelope). It samples the hull group's mesh
//      vertices (world space, the hull group is identity so hull-local ==
//      world) into coarse z-bins, and answers the six directions the builders
//      need: top (max Y at z), side (max |X| at z), aft (min Z), fore (max Z),
//      plus a twin-tube query for the two side modules.
//
//   2. SEAT-ONTO-HULL — each builder seats its base on the queried surface and
//      penetrates it by a small embedding depth (a fraction of the module's
//      own size) so the base is guaranteed to touch/embed the hull even if the
//      query is slightly off.
//
// The query is a pure function of (hullGroup, hullInfo, position): no
// Math.random. When `hullGroup` is absent (backward-compatible fallback) the
// query returns the anchor/envelope values, so the guard degrades to the
// pre-guard behaviour.

// --- truncated icosahedron (soccer ball) geometry ----------------------------
//
// A truncated icosahedron is formed by cutting off each vertex of a regular
// icosahedron at 1/3 of the edge length: each original vertex becomes a regular
// pentagon, each original triangular face becomes a regular hexagon. The result
// is the classic "soccer ball" / "frustrated-points icosahedron" — an
// Archimedean solid with 12 pentagons + 20 hexagons, 60 vertices, 90 edges.
//
// three.js has no built-in for this, so we generate it from the icosahedron's
// own geometry: take an IcosahedronGeometry(r, 0), find its unique vertices and
// faces, compute the trisection points along each edge, and build pentagonal
// faces at the vertices + hexagonal faces from the original triangles. The
// result is a BufferGeometry with flat (non-indexed) triangles so it shades as
// distinct facets (matte, faceted look) rather than a smooth sphere.
//
// Deterministic (no randomness): the icosahedron is regular, so the truncation
// is exact. `r` is the circumradius of the resulting solid (the pentagon/hexagon
// vertices sit at radius ~r from the origin).
function makeTruncatedIcosahedron(r) {
  // Start from a regular icosahedron (12 vertices, 20 faces).
  const ico = new THREE.IcosahedronGeometry(1, 0)
  const pos = ico.attributes.position
  // Collect unique vertices (the icosahedron's 12 corners). IcosahedronGeometry
  // is non-indexed (each face has its own 3 verts), so dedupe by position.
  const uniqueVerts = []
  const vertIndex = new Map()
  const key = (x, y, z) => `${x.toFixed(6)},${y.toFixed(6)},${z.toFixed(6)}`
  const findOrAdd = (x, y, z) => {
    const k = key(x, y, z)
    if (vertIndex.has(k)) return vertIndex.get(k)
    const idx = uniqueVerts.length
    uniqueVerts.push(new THREE.Vector3(x, y, z).normalize().multiplyScalar(1))
    vertIndex.set(k, idx)
    return idx
  }
  // The 20 faces as [a, b, c] vertex indices (deduped).
  const faces = []
  for (let i = 0; i < pos.count; i += 3) {
    const a = findOrAdd(pos.getX(i), pos.getY(i), pos.getZ(i))
    const b = findOrAdd(pos.getX(i + 1), pos.getY(i + 1), pos.getZ(i + 1))
    const c = findOrAdd(pos.getX(i + 2), pos.getY(i + 2), pos.getZ(i + 2))
    if (a !== b && b !== c && a !== c) faces.push([a, b, c])
  }
  // The 30 edges (unique pairs of vertex indices) — each icosahedron edge is
  // shared by exactly 2 faces.
  const edgeSet = new Map()
  const addEdge = (u, v) => {
    const k = u < v ? `${u}-${v}` : `${v}-${u}`
    if (!edgeSet.has(k)) edgeSet.set(k, [u, v])
  }
  for (const [a, b, c] of faces) {
    addEdge(a, b)
    addEdge(b, c)
    addEdge(c, a)
  }
  // Truncation: cut each vertex at 1/3 of the edge length from the corner. For
  // each edge (u, v), the two trisection points are:
  //   p_uv = u + (v - u) / 3   (near u)
  //   p_vu = v + (u - v) / 3   (near v)
  // The truncated solid's 60 vertices are these trisection points.
  // For each original vertex u, its 5 incident edges give 5 trisection points
  // (the ones NEAR u), which form a pentagon. For each original face (a,b,c),
  // its 3 edges give 6 trisection points (2 per edge), which form a hexagon.
  const T = (u, v, nearU) => {
    // Trisection point on edge (u,v), `nearU ? 1/3 from u : 1/3 from v`.
    const a = uniqueVerts[u]
    const b = uniqueVerts[v]
    const t = nearU ? 1 / 3 : 2 / 3
    return a.clone().lerp(b, t).normalize().multiplyScalar(r)
  }
  // Build a flat (non-indexed) triangle list.
  const verts = []
  const addTri = (a, b, c) => {
    // Winding: ensure outward-facing (CCW when viewed from outside). We add the
    // triangles in the order the source geometry gives them, which is already
    // outward-facing for the icosahedron; the truncation preserves orientation.
    verts.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z)
  }
  // Pentagon at each original vertex: the 5 trisection points NEAR that vertex,
  // in the order of its incident edges (which is the CCW order around the vertex).
  const vertEdges = new Map() // vertex idx -> array of edge [u, v] (u is the vertex)
  for (const [u, v] of edgeSet.values()) {
    if (!vertEdges.has(u)) vertEdges.set(u, [])
    if (!vertEdges.has(v)) vertEdges.set(v, [])
    vertEdges.get(u).push([u, v])
    vertEdges.get(v).push([v, u])
  }
  for (let u = 0; u < uniqueVerts.length; u++) {
    const edges = vertEdges.get(u) // 5 edges, each [u, v_k]
    // The pentagon's 5 vertices are the trisection points NEAR u on each edge.
    // Order them CCW around u: sort by the angle of the edge direction around u.
    const pts = edges.map(([_, v]) => T(u, v, true))
    // Sort CCW around u's normal (which is u's position, pointing outward).
    const center = uniqueVerts[u].clone().normalize()
    // Build a local frame at center to compute angles.
    const ref = Math.abs(center.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)
    const xAxis = new THREE.Vector3().crossVectors(center, ref).normalize()
    const yAxis = new THREE.Vector3().crossVectors(center, xAxis).normalize()
    const ang = (p) => {
      const d = p.clone().sub(center)
      return Math.atan2(d.dot(yAxis), d.dot(xAxis))
    }
    const order = pts.map((_, i) => i).sort((i, j) => ang(pts[i]) - ang(pts[j]))
    // Fan the pentagon into 3 triangles (vertices in CCW order).
    for (let k = 1; k < 4; k++) {
      addTri(pts[order[0]], pts[order[k]], pts[order[k + 1]])
    }
  }
  // Hexagon at each original face: the 6 trisection points on the face's 3
  // edges, in CCW order. For face (a, b, c) with edges (a,b), (b,c), (c,a):
  // the 6 points are, in CCW order around the face:
  //   T(a,b,near a), T(b,c,near b), T(c,a,near c),
  //   T(a,b,near b), T(b,c,near c), T(c,a,near a)
  // (going around the face, alternating near-vertex points).
  for (const [a, b, c] of faces) {
    const p1 = T(a, b, true)  // near a, on edge (a,b)
    const p2 = T(b, c, true)  // near b, on edge (b,c)
    const p3 = T(c, a, true)  // near c, on edge (c,a)
    const p4 = T(a, b, false) // near b, on edge (a,b)
    const p5 = T(b, c, false) // near c, on edge (b,c)
    const p6 = T(c, a, false) // near a, on edge (c,a)
    // CCW order around the face: p1 (near a on ab), p4 (near b on ab),
    // p2 (near b on bc), p5 (near c on bc), p3 (near c on ca), p6 (near a on ca)
    const hex = [p1, p4, p2, p5, p3, p6]
    // Fan the hexagon into 4 triangles.
    for (let k = 1; k < 5; k++) {
      addTri(hex[0], hex[k], hex[k + 1])
    }
  }
  ico.dispose()
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3))
  geo.computeVertexNormals()
  return geo
}

// Exported (no behavior change) so secondary-hull seating (core/generator/
// secondary.js) can reuse the same hull-surface query (surfaceAt / maxSideAt).
export function makeSurfaceQuery(hullGroup, hullInfo) {
  const top = resolveAnchor(hullInfo.anchors, 'top', new THREE.Vector3(0, 0, 0))
  const bottom = resolveAnchor(hullInfo.anchors, 'bottom', new THREE.Vector3(0, 0, 0))
  const port = resolveAnchor(hullInfo.anchors, 'port', new THREE.Vector3(-1, 0, 0))
  const starboard = resolveAnchor(hullInfo.anchors, 'starboard', new THREE.Vector3(1, 0, 0))
  const fore = resolveAnchor(hullInfo.anchors, 'fore', new THREE.Vector3(0, 0, 0))
  const aft = resolveAnchor(hullInfo.anchors, 'aft', new THREE.Vector3(0, 0, 0))
  const halfLen = (hullInfo.length ?? DEFAULT_LENGTH) / 2

  // Sample the hull meshes' vertices into z-bins (one bin per 1% of length).
  // The hull group is added to the ship at identity, so its world positions are
  // hull-local. We keep per-bin extrema only — the query below is exact against
  // the sampled vertices (deterministic, no random).
  const NBINS = 200
  const bins = []
  for (let b = 0; b < NBINS; b++) {
    bins.push({ minY: Infinity, maxY: -Infinity, minX: Infinity, maxX: -Infinity, count: 0 })
  }
  // A per-z-bin angular sector table for the origin-ray surfaceRadiusAt query.
  // `FREEFORM_SECTORS` sectors around the origin (atan2(y, x)), each storing the
  // FURTHEST vertex distance from the origin in that sector (-Infinity =
  // unpopulated). The sectoring is from the ORIGIN (not a per-bin centroid)
  // because the callers consume an origin-ray distance (see surfaceRadiusAt).
  //
  // Built for EVERY hull (not just freeform/skin): the ellipse formula that
  // surfaceRadiusAt used to fall back on UNDER-reads non-elliptical
  // cross-sections at diagonal angles — measured ~10% on anisotropically
  // scaled hex lofts, ~25% on the stretched-sphere saucer, ~96% on the
  // insect ellipsoid chain (its bins go empty between bulges) — which buried
  // radial placements (greebles, the aft engine ring) inside the hull. The
  // sector table answers the TRUE outer surface per (bin, sector) for any
  // sampled geometry; surfaceRadiusAt takes max(ellipse, sector) so the
  // ellipse stays a floor and the table never under-reads.
  const FREEFORM_SECTORS = 24
  const isFreeform = !!hullInfo.freeform
  // The sector table stores the FURTHEST origin distance per (bin, sector). The
  // sentinel for "unpopulated" is -Infinity (not Infinity) so the max update
  // `if (r > table[sec]) table[sec] = r` actually writes (r >= 0 > -Infinity);
  // a populated sector holds a radius >= 0.
  const sectorTables = Array.from({ length: NBINS }, () => new Float64Array(FREEFORM_SECTORS).fill(-Infinity))
  const binIndex = (z) => {
    const f = (z + halfLen) / (2 * halfLen) // 0 at stern .. 1 at nose
    return Math.max(0, Math.min(NBINS - 1, Math.floor(f * NBINS)))
  }
  const zAtBin = (b) => -halfLen + ((b + 0.5) / NBINS) * (2 * halfLen)

  let hasGeometry = false
  if (hullGroup) {
    const v = new THREE.Vector3()
    // Sector-table sample helper: origin-ray distance + angular sector bucket.
    const addSectorSample = (x, y, z) => {
      const r = Math.hypot(x, y)
      let ang = Math.atan2(y, x)
      if (ang < 0) ang += Math.PI * 2
      const sec = Math.min(FREEFORM_SECTORS - 1, Math.floor((ang / (Math.PI * 2)) * FREEFORM_SECTORS))
      const table = sectorTables[binIndex(z)]
      if (r > table[sec]) table[sec] = r
    }
    hullGroup.traverse((o) => {
      if (!o.isMesh) return
      const g = o.geometry
      if (!g) return
      const pos = g.attributes?.position
      if (!pos || pos.count === 0) return
      const mat4 = new THREE.Matrix4()
      o.updateWorldMatrix(true, false)
      mat4.copy(o.matrixWorld)
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(mat4)
        const bin = bins[binIndex(v.z)]
        if (v.y < bin.minY) bin.minY = v.y
        if (v.y > bin.maxY) bin.maxY = v.y
        if (v.x < bin.minX) bin.minX = v.x
        if (v.x > bin.maxX) bin.maxX = v.x
        bin.count++
        hasGeometry = true
        if (sectorTables) addSectorSample(v.x, v.y, v.z)
      }
      // Triangle z-slice rasterization: clip each triangle against the centre
      // plane of every z-bin it spans and sample the cross-section (endpoints +
      // midpoint). Vertex-only sampling leaves bins EMPTY wherever the
      // tessellation has no vertices there (sparse skin rings, long thin
      // triangles) — the sector query then lerps across the gap and
      // under-reads rapidly-flaring surfaces, burying modules (measured: shell
      // flare gaps at 0.41-0.9 of truth, saucer rim chords, insect head
      // connector). Rasterizing the chord surface fills every bin a triangle
      // touches.
      if (sectorTables) {
        const index = g.index
        const triCount = index ? index.count / 3 : pos.count / 3
        const ta = new THREE.Vector3()
        const tb = new THREE.Vector3()
        const tc = new THREE.Vector3()
        for (let t = 0; t < triCount; t++) {
          const i0 = index ? index.getX(t * 3) : t * 3
          const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1
          const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2
          ta.fromBufferAttribute(pos, i0).applyMatrix4(mat4)
          tb.fromBufferAttribute(pos, i1).applyMatrix4(mat4)
          tc.fromBufferAttribute(pos, i2).applyMatrix4(mat4)
          const b0 = binIndex(Math.min(ta.z, tb.z, tc.z))
          const b1 = binIndex(Math.max(ta.z, tb.z, tc.z))
          for (let bb = b0; bb <= b1; bb++) {
            const zc = zAtBin(bb)
            // Clip (ta,tb,tc) against the plane z = zc: collect the edge
            // crossings (0-2 for a triangle), then sample them + the midpoint.
            let n = 0
            let px = 0, py = 0, qx = 0, qy = 0
            let dp = ta.z - zc
            let dq = tb.z - zc
            if ((dp < 0) !== (dq < 0)) {
              const tt = dp / (dp - dq)
              px = ta.x + (tb.x - ta.x) * tt
              py = ta.y + (tb.y - ta.y) * tt
              n = 1
            }
            dp = tb.z - zc
            dq = tc.z - zc
            if ((dp < 0) !== (dq < 0)) {
              const tt = dp / (dp - dq)
              if (n === 0) {
                px = tb.x + (tc.x - tb.x) * tt
                py = tb.y + (tc.y - tb.y) * tt
                n = 1
              } else {
                qx = tb.x + (tc.x - tb.x) * tt
                qy = tb.y + (tc.y - tb.y) * tt
                n = 2
              }
            }
            dp = tc.z - zc
            dq = ta.z - zc
            if ((dp < 0) !== (dq < 0)) {
              const tt = dp / (dp - dq)
              if (n === 0) {
                px = tc.x + (ta.x - tc.x) * tt
                py = tc.y + (ta.y - tc.y) * tt
                n = 1
              } else if (n === 1) {
                qx = tc.x + (ta.x - tc.x) * tt
                qy = tc.y + (ta.y - tc.y) * tt
                n = 2
              }
            }
            // Feed the clip samples into the bin extrema too: the windowed
            // maxSideAt / surfaceAt / girthAt queries read these, and a coarse
            // tessellation (plate shells, long thin triangles) leaves the true
            // chord surface between sparse vertex rows — without the samples,
            // maxSideAt under-reads the flank and side-mounted parts (nacelle
            // flanges) bury inside the surface.
            const binB = bins[bb]
            const sampleBin = (x, y) => {
              if (y < binB.minY) binB.minY = y
              if (y > binB.maxY) binB.maxY = y
              if (x < binB.minX) binB.minX = x
              if (x > binB.maxX) binB.maxX = x
              binB.count++
            }
            if (n >= 2) {
              addSectorSample(px, py, zc)
              addSectorSample(qx, qy, zc)
              addSectorSample((px + qx) / 2, (py + qy) / 2, zc)
              sampleBin(px, py)
              sampleBin(qx, qy)
              sampleBin((px + qx) / 2, (py + qy) / 2)
            } else if (n === 1) {
              addSectorSample(px, py, zc)
              sampleBin(px, py)
            }
          }
        }
      }
    })
  }

  // For an empty z-bin, linearly interpolate the nearest non-empty neighbours'
  // extrema so the query is smooth (and falls back to the envelope if every
  // bin is empty).
  const interp = (b, key, fallback) => {
    if (bins[b].count > 0) return bins[b][key]
    let lo = b - 1
    while (lo >= 0 && bins[lo].count === 0) lo--
    let hi = b + 1
    while (hi < NBINS && bins[hi].count === 0) hi++
    if (lo < 0 && hi >= NBINS) return fallback
    if (lo < 0) return bins[hi][key]
    if (hi >= NBINS) return bins[lo][key]
    const t = (zAtBin(b) - zAtBin(lo)) / (zAtBin(hi) - zAtBin(lo))
    return lerp(bins[lo][key], bins[hi][key], clamp(t, 0, 1))
  }

  // Nearest hull surface extent in a given direction at a z. `dir` is one of
  // 'top' | 'bottom' | 'side' | 'aft' | 'fore'. Returns the surface coordinate
  // in that direction (a signed Y, |X|, or Z). Pure in (hullGroup, hullInfo, z).
  // For twin hulls, 'top'/'bottom' use the anchor (crossbeam) rather than the
  // geometry extrema (tube tops), since centreline modules seat on the crossbeam.
  const isTwin = hullInfo.archetype === 'twin'
  function surfaceAt(dir, z) {
    const b = binIndex(z)
    switch (dir) {
      case 'top':
        if (isTwin) return top.y
        return hasGeometry ? interp(b, 'maxY', top.y) : top.y
      case 'bottom':
        if (isTwin) return bottom.y
        return hasGeometry ? interp(b, 'minY', bottom.y) : bottom.y
      case 'side': {
        const mx = hasGeometry ? Math.abs(interp(b, 'maxX', starboard.x)) : Math.abs(starboard.x)
        const mn = hasGeometry ? Math.abs(interp(b, 'minX', port.x)) : Math.abs(port.x)
        return Math.max(mx, mn)
      }
      case 'aft':
        // Furthest aft (-Z) hull point at this z; clamp so the result never
        // runs past the requested z (engines are placed at/inside the stern).
        return hasGeometry ? Math.min(aft.z, z) : Math.min(aft.z, z)
      case 'fore':
        return hasGeometry ? fore.z : fore.z
      default:
        return 0
    }
  }

  // For twin (two side tubes at ±beam*0.28), 'side' returns the max |X| extent
  // at that z, which is the OUTER tube's surface. A side module seated at that
  // extent (and embedded inward) therefore attaches to the nearest tube, not
  // the gap between the tubes.

  // The hull's full cross-section girth (min of the half-beam and half-height
  // extents) at a z, for modules that wrap the hull (the aft engine ring).
  // Uses INTERPOLATED half-extents at the exact Z (via `interp`) so the girth
  // is smooth across all Z values, not just the discrete station rings. A
  // windowed max over nearby non-empty bins (the old approach) under-reads the
  // true girth for tapered sterns because most bins are empty (the lofted hull
  // has only ~14 station rings). The floor is small (5% of the envelope) so it
  // guards against a degenerate zero without over-sizing pods for archetypes
  // with small sterns.
  function girthAt(z) {
    const b0 = binIndex(z)
    const halfBeam = (hullInfo.beam ?? DEFAULT_BEAM) / 2
    const halfHeight = (hullInfo.height ?? DEFAULT_HEIGHT) / 2
    if (!hasGeometry) return Math.min(halfBeam, halfHeight) * 0.1
    const halfX = Math.max(
      Math.abs(interp(b0, 'maxX', halfBeam)),
      Math.abs(interp(b0, 'minX', -halfBeam))
    )
    const halfY = Math.max(
      Math.abs(interp(b0, 'maxY', halfHeight)),
      Math.abs(interp(b0, 'minY', -halfHeight))
    )
    const girth = Math.min(halfX, halfY)
    const floor = Math.min(halfBeam, halfHeight) * 0.05
    return Math.max(girth, floor)
  }

  // The hull's max side extent (max |X|) at a Z, using a windowed max over nearby
  // bins. A single bin can under-read the hull on smooth/domed archetypes (e.g.
  // saucer) where vertex distribution is uneven — some bins get vertices from
  // the curved surface at a smaller radius than the true flank. The windowed max
  // captures the fuller flank so side-mounted pods (waist/pylon) sit on the hull
  // surface rather than inside it.
  function maxSideAt(z, winFrac = 0.04) {
    const b0 = binIndex(z)
    const w = Math.max(1, Math.round(NBINS * winFrac))
    let best = 0
    for (let b = b0 - w; b <= b0 + w; b++) {
      if (b < 0 || b >= NBINS || bins[b].count === 0) continue
      best = Math.max(best, Math.max(Math.abs(bins[b].maxX), Math.abs(bins[b].minX)))
    }
    const halfBeam = (hullInfo.beam ?? DEFAULT_BEAM) / 2
    return Math.max(hasGeometry ? best : 0, halfBeam * 0.5)
  }

  // The Z (within a window around `z`) where the hull's girth is maximal, for
  // placing the aft engine ring on a real cross-section. Scans a window of bins
  // around `z`, but only considers NON-EMPTY bins (actual station rings with
  // vertices). For each candidate, computes the INTERPOLATED girth (via
  // `girthAt`/`interp`, which is smooth across all Z values). This keeps the
  // ring on a real hull cross-section (a station ring) rather than in a
  // vertexless gap between rings where the interpolated surface may be much
  // smaller than the interpolated value suggests.
  function bestGirthZ(z, winFrac = 0.12) {
    const b0 = binIndex(z)
    const w = Math.max(1, Math.round(NBINS * winFrac))
    let bestBin = b0
    let bestGirth = -Infinity
    for (let b = b0 - w; b <= b0 + w; b++) {
      if (b < 0 || b >= NBINS || bins[b].count === 0) continue
      const girth = girthAt(zAtBin(b))
      if (girth > bestGirth) {
        bestGirth = girth
        bestBin = b
      }
    }
    return zAtBin(bestBin)
  }

  // The hull's surface distance from the centreline in the X-Y direction `angle`
  // (radians, 0 = +X/starboard, PI/2 = +Y/top) at a given Z, for the aft engine
  // ring. The hull's cross-section is anisotropic (beam != height), so a pod at
  // angle `angle` sits on the hull surface at a radius that depends on `angle`.
  //
  // The lofted hulls are built from discrete station rings (typically ~14 along
  // the length). Between rings the surface is bilinearly interpolated but has no
  // vertices, so the z-bins in `makeSurfaceQuery` are sparse — most bins are
  // empty. A windowed max over nearby non-empty bins (the old approach)
  // under-reads the true cross-section for tapered sterns: the bin extrema are
  // the max |x| and max |y| at a ring, but a pod at a diagonal angle (e.g. 45°)
  // sits at a smaller radius than either extreme, and the bin's min/max
  // rectangle over-estimates the true surface there.
  //
  // Instead we INTERPOLATE the half-extents (halfX, halfY) at the exact Z using
  // the surrounding station rings (via `interp`), then compute the surface
  // radius from the elliptical cross-section formula:
  //   r = 1 / sqrt( (cos²a)/halfX² + (sin²a)/halfY² )
  // This gives the true surface distance in the pod's direction at the pod's Z,
  // smooth across all Z values (not just the discrete ring stations).
  //
  // TWO-TUBE HULLS (archetype 'twin'): the cross-section is two parallel tubes,
  // not a single ellipse. A pod at a diagonal angle sits in the gap between
  // the tubes. We detect this by checking the X-coverage of the bin's vertices:
  // if the fraction of the X range that contains vertices is low (< 0.65), the
  // section has a gap. For a two-tube section, the pod is placed on the nearest
  // tube's surface (the tube on the pod's side of the centreline).
  //
  // Freeform (skin) hulls: interpolate the per-bin angular sector table. The
  // sector table stores the furthest origin-distance per sector, so this
  // returns the origin-ray surface distance in the angle's direction — exactly
  // the contract the callers consume (cy = sin(a)*r, mountX = cos(a)*rr).
  // Circular interpolation between the two bracketing sectors, linear between
  // the adjacent non-empty bins. Empty-sector fallback: nearest populated
  // sector in the same bin, then neighboring bins.
  const freeformSectorAngle = (tbl, angle) => {
    let a = angle % (Math.PI * 2)
    if (a < 0) a += Math.PI * 2
    const sectorF = (a / (Math.PI * 2)) * FREEFORM_SECTORS
    const k0 = Math.floor(sectorF) % FREEFORM_SECTORS
    const k1 = (k0 + 1) % FREEFORM_SECTORS
    const f = sectorF - Math.floor(sectorF)
    const r0 = tbl[k0]
    const r1 = tbl[k1]
    if (r0 === -Infinity && r1 === -Infinity) {
      // Both bracketing sectors empty: nearest populated sector (circular).
      let best = -1
      let bestDist = Infinity
      for (let s = 0; s < FREEFORM_SECTORS; s++) {
        if (tbl[s] === -Infinity) continue
        let d = Math.abs(s - k0)
        d = Math.min(d, FREEFORM_SECTORS - d)
        if (d < bestDist) {
          bestDist = d
          best = s
        }
      }
      return best >= 0 ? tbl[best] : null
    }
    if (r0 === -Infinity) return r1
    if (r1 === -Infinity) return r0
    return lerp(r0, r1, clamp(f, 0, 1))
  }
  const tablePopulated = (tbl) => {
    for (let s = 0; s < FREEFORM_SECTORS; s++) if (tbl[s] !== -Infinity) return true
    return false
  }
  // Sector radius at an EXACT Z, linearly interpolated between the bracketing
  // POPULATED bins. The triangle z-slice rasterization above fills nearly
  // every bin, but a bin can still be empty where no triangle spans it (e.g.
  // beyond the geometry's z-extent); snapping to a single neighbouring bin
  // over/under-reads on tapers, so this lerps between the two nearest
  // populated bins for a smooth, accurate answer at any Z.
  const sectorRadiusAtZ = (angle, z) => {
    const b0 = binIndex(z)
    if (tablePopulated(sectorTables[b0])) return freeformSectorAngle(sectorTables[b0], angle)
    let lo = b0 - 1
    while (lo >= 0 && !tablePopulated(sectorTables[lo])) lo--
    let hi = b0 + 1
    while (hi < NBINS && !tablePopulated(sectorTables[hi])) hi++
    if (lo < 0 && hi >= NBINS) return null
    if (lo < 0) return freeformSectorAngle(sectorTables[hi], angle)
    if (hi >= NBINS) return freeformSectorAngle(sectorTables[lo], angle)
    const r0 = freeformSectorAngle(sectorTables[lo], angle)
    const r1 = freeformSectorAngle(sectorTables[hi], angle)
    if (r0 === null) return r1
    if (r1 === null) return r0
    const t = (z - zAtBin(lo)) / (zAtBin(hi) - zAtBin(lo))
    return lerp(r0, r1, clamp(t, 0, 1))
  }

  // Sector radius at an angle, sampled at the query angle AND ±half a sector,
  // taking the max. A vertex sitting just inside a sector boundary contributes
  // only to ITS sector, so a query exactly on (or just past) the boundary reads
  // only the smaller neighbour sector and under-reads the chord surface near
  // that vertex (measured: 0.90 of truth on chamfered hex cross-sections). The
  // ±half-sector sample caps the angular over-read at one sector width — a
  // slight float is safe for module seating; a burying under-read is not.
  const SECTOR_ANGLE = (Math.PI * 2) / FREEFORM_SECTORS
  const sectorRadiusNear = (angle, z) => {
    let best = null
    for (const a of [angle - SECTOR_ANGLE / 2, angle, angle + SECTOR_ANGLE / 2]) {
      const r = sectorRadiusAtZ(a, z)
      if (r !== null && (best === null || r > best)) best = r
    }
    return best
  }

  function surfaceRadiusAt(angle, z) {
    const b0 = binIndex(z)
    const cosA = Math.cos(angle)
    const sinA = Math.sin(angle)
    const halfBeam = (hullInfo.beam ?? DEFAULT_BEAM) / 2
    const halfHeight = (hullInfo.height ?? DEFAULT_HEIGHT) / 2
    if (!hasGeometry) return Math.min(halfBeam, halfHeight) * 0.1
    // FREEFORM (skin) hulls: the cross-section is a freeform skin, not an
    // ellipse. Answer from the per-bin angular sector table (origin-ray
    // distances), interpolated between the adjacent non-empty bins.
    if (isFreeform) {
      // The dense skin tessellation fills every z-bin across the skin's
      // z-extent (the envelope is derived from the geometry, so the bins map
      // exactly), so the containing bin's table is populated. sectorRadiusNear
      // already falls back to neighboring bins/sectors for the rare sparse case.
      const r = sectorRadiusNear(angle, z)
      const floor = Math.min(halfBeam, halfHeight) * 0.05
      return r !== null ? Math.max(r, floor) : Math.min(halfBeam, halfHeight) * 0.1
    }
    // Interpolated half-extents at this Z (linear between surrounding rings).
    const halfX = Math.max(
      Math.abs(interp(b0, 'maxX', halfBeam)),
      Math.abs(interp(b0, 'minX', -halfBeam))
    )
    const halfY = Math.max(
      Math.abs(interp(b0, 'maxY', halfHeight)),
      Math.abs(interp(b0, 'minY', -halfHeight))
    )
    // Two-tube detection: check the X-coverage of the bin's vertices. If the
    // fraction of the X range that contains vertices is low, the section has a
    // gap (two tubes). We detect this by the archetype: if hullInfo.archetype
    // is 'twin', the cross-section is two tubes and we place the pod on the
    // nearest tube's surface.
    const isTwin = hullInfo.archetype === 'twin'
    if (isTwin) {
      // For a two-tube section, the tube on the pod's side (sign of cosA) is
      // approximately a circle of radius tubeR centered at (tubeCx, 0). The
      // tubes are built at ±TWIN_TUBE_OFFSET × beam from the centreline (see
      // buildTwin in hull.js), so:
      //   tubeCx = TWIN_TUBE_OFFSET × beam
      //   tubeR  = (TWIN_TUBE_BEAM × beam) / 2
      // Using the actual geometry constants so the query matches the built hull.
      const beam = hullInfo.beam ?? DEFAULT_BEAM
      const tubeCx = TWIN_TUBE_OFFSET * beam
      const tubeR = (TWIN_TUBE_BEAM * beam) / 2
      const a = cosA
      const b = -2 * tubeCx * a
      const c = tubeCx * tubeCx - tubeR * tubeR
      const disc = b * b - 4 * c
      let r
      if (disc >= 0) {
        r = (-b + Math.sqrt(disc)) / 2
      } else {
        // No intersection (the ray misses the tube) — fall back to the
        // tube's outer edge in the X direction.
        r = tubeCx + tubeR
      }
      // The tubes are lofted POLYGON sections (hex/octagon/...), not circles:
      // the analytic circle under-reads at the polygon corners, burying
      // surface features there. The rasterized sector table captures the real
      // vertices — take the max (bounded over-read, safe for seating).
      const rSectorTwin = sectorRadiusNear(angle, z)
      if (rSectorTwin !== null) r = Math.max(r, rSectorTwin)
      const floor = Math.min(halfBeam, halfHeight) * 0.05
      return Math.max(r, floor)
    }
    // Elliptical cross-section: the surface radius in direction (cosA, sinA).
    // Degenerate cases: pod aligned with an axis → the half-extent itself.
    const cos2 = cosA * cosA
    const sin2 = sinA * sinA
    const denom = cos2 / (halfX * halfX) + sin2 / (halfY * halfY)
    if (denom < 1e-12) return 0
    let r = 1 / Math.sqrt(denom)
    // The insect hull is a chain of overlapping ellipsoids. The bin extrema
    // capture the max |x| and |y| at a Z, but the ellipsoids' bulges mean the
    // actual surface can be slightly larger than the single-ellipse formula
    // predicts (the bulge peaks between the bin's sample points). A small boost
    // (11%) keeps the pod outboard of the hull's actual surface.
    if (hullInfo.archetype === 'insect') r *= INSECT_SURFACE_BOOST
    // The sector table is built for EVERY hull (not just freeform ones): the
    // analytic ellipse under-reads hex/disc/saucer/blocky/wedge/dreadnought
    // cross-sections (measured worst case ~0.04 of truth on insect). Taking
    // the max with the ray-sampled sector radius guarantees the query never
    // reads inside the actual geometry.
    const rSector = sectorRadiusNear(angle, z)
    if (rSector !== null) r = Math.max(r, rSector)
    // Small floor guards against a degenerate zero (e.g. a perfectly flat stern
    // cap with no cross-section at the exact Z). Does not push the pod
    // outboard of the real hull.
    const floor = Math.min(halfBeam, halfHeight) * 0.05
    return Math.max(r, floor)
  }

  // Tube surface query for twin hulls: returns the actual geometry's max/min Y
  // at a given Z (the tube's upper/lower surface, following the taper), unlike
  // surfaceAt which returns the fixed anchor for twin hulls. Non-twin hulls
  // just delegate to surfaceAt.
  function tubeSurfaceAt(dir, z) {
    if (!isTwin) return surfaceAt(dir, z)
    const b = binIndex(z)
    if (dir === 'top') return hasGeometry ? interp(b, 'maxY', top.y) : top.y
    if (dir === 'bottom') return hasGeometry ? interp(b, 'minY', bottom.y) : bottom.y
    return surfaceAt(dir, z)
  }

  return { surfaceAt, tubeSurfaceAt, girthAt, surfaceRadiusAt, bestGirthZ, maxSideAt, hasGeometry }
}

// --- module builders ---------------------------------------------------------

// Bridge: superstructure, on the deck (top anchor). `t` is the normalized z of
// this instance (0 = stern, 0.5 = midship, 1 = fore/nose) and is driven by the
// config's `position` field so the bridge can sit ANYWHERE along the hull,
// including right at the nose. A family of distinct silhouettes, each multi-part
// and multi-material (hull `mat` + glass viewscreens + a glowing accent):
//   faceted (default): an angular, bevelled cockpit — chamfered hull body with a
//                      multi-faceted glass windshield (the "block" box, retired).
//   dome:              a rounded glass dome on a low deck collar.
//   capsule:           a TIE-bridge prism (glass or matte) on a round/wedge neck.
//   pillbox:           a low, wide hexagonal frustum with a forward luminous slit.
//   nose:              a forward cockpit hunched on the very tip (always fore.z).
// The bridge is a single CENTRELINE module (built once, on x=0), so it is flagged
// userData.isCentreline and excluded from the port/stbd mirror below.
function buildBridge(rng, ctx) {
  const { mat, glowMat, hull, fore, surface, glowColor } = ctx
  const cfg = ctx.params.bridge
  const style = BRIDGE_STYLES.includes(cfg.style) ? cfg.style : 'faceted'
  const s = cfg.size ?? 1
  const w = hull.beam * 0.3 * s
  const h = hull.height * 0.35 * s
  const d = hull.length * 0.16 * s
  // Position along the hull, from `position` (0 = stern, 0.5 = midship,
  // 1 = fore/nose). The lerp spans the full stern→nose length so the bridge can
  // sit anywhere. The 'nose' style ignores it and always snaps to the very tip.
  const tPos = style === 'nose' ? 1 : clamp(cfg.position ?? 0.5, 0, 1)
  const z = lerp(-fore.z, fore.z, tPos)
  // FIT GUARD: seat the bridge base on the real deck height at this z, not the
  // envelope top anchor (which can be higher on saucer/wedge/insect). The
  // embedding is a fraction of the module's own height so the base penetrates
  // the hull by a meaningful depth (guaranteed contact even if the query is
  // slightly off).
  const baseY = surface.surfaceAt('top', z) - Math.max(EMBED_FLOOR, h * EMBED_FRAC)
  const glass = glassMaterial(glowColor)
  // deckY is the real deck height at this z (before the embed is subtracted).
  // The neck/collar builders use it so the structure emerges from the deck
  // rather than being measured up from the embedded base (which on a large
  // hull can leave the neck apex below the deck).
  const base = { mat, glowMat, glass, hull, s, w, h, d, z, topY: baseY, deckY: baseY + Math.max(EMBED_FLOOR, h * EMBED_FRAC), fore }

  let g
  switch (style) {
    case 'dome':
      g = buildBridgeDome(base)
      break
    case 'nose':
      g = buildBridgeNose(rng, base)
      break
    case 'capsule':
      g = buildBridgeCapsule(rng, base)
      break
    case 'pillbox':
      g = buildBridgePillbox(base)
      break
    case 'faceted':
    default:
      g = buildBridgeFaceted(base)
      break
  }
  g.userData.isCentreline = true
  return g
}

// Nose: a forward-facing cockpit at the very tip of the hull. Three sub-styles:
//   strut:   low base + 2 angled struts + flat faceted canopy + visor.
//   twin:    low platform + two small faceted domes side by side + visor.
//   hooded:  base + single large dome + solid spine/deflector on top + visor.
// Always placed at the fore tip (fore.z), ignoring per-instance `t`.
function buildBridgeNose(rng, b) {
  const { mat, glowMat, glass, w, h, d, topY, fore } = b
  const group = new THREE.Group()
  group.name = 'bridge:nose'

  const tipZ = fore.z - d * 0.25
  const tipY = topY
  const baseW = w * 0.72
  const baseH = h * 0.18
  const baseD = d * 0.55

  // Shared base platform: a low, wide rounded cylinder + dome buffer below.
  const base = new THREE.Mesh(new THREE.CylinderGeometry(baseW * 0.48, baseW * 0.52, baseH, 12), mat)
  base.name = 'bridgeNoseBase'
  base.scale.set(1, 1, baseD / baseW)
  base.position.set(0, tipY + baseH * 0.5, tipZ)
  group.add(base)

  const baseDome = new THREE.Mesh(
    new THREE.SphereGeometry(baseW * 0.44, 12, 6, 0, PI2, Math.PI * 0.5, Math.PI * 0.5),
    mat,
  )
  baseDome.name = 'bridgeNoseBaseDome'
  baseDome.scale.set(1, 1, baseD / baseW)
  baseDome.position.set(0, tipY, tipZ)
  group.add(baseDome)

  // Shared forward visor: a thin, wide rounded slit.
  const visor = new THREE.Mesh(new THREE.SphereGeometry(1, 12, 8), glowMat)
  visor.name = 'bridgeNoseVisor'
  visor.scale.set(baseW * 0.35, h * 0.015, h * 0.01)
  visor.position.set(0, tipY + baseH * 0.7, tipZ + baseD * 0.45)
  group.add(visor)

  const style = rng.pick(['strut', 'twin', 'hooded', 'cage', 'visor'])

  if (style === 'strut') {
    // Side struts: two angled supports connecting the base to the canopy.
    const strutW = w * 0.06
    const strutH = h * 0.22
    const strutD = d * 0.08
    for (const sx of [-1, 1]) {
      const strut = new THREE.Mesh(new THREE.BoxGeometry(strutW, strutH, strutD), mat)
      strut.name = 'bridgeNoseStrut'
      strut.position.set(sx * baseW * 0.38, tipY + baseH + strutH * 0.4, tipZ + baseD * 0.15)
      strut.rotation.z = sx * -0.15
      group.add(strut)
    }
    // Flat, wide, forward-stretched faceted canopy.
    const canR = w * 0.32
    const canopy = new THREE.Mesh(makeTruncatedIcosahedron(canR), glass)
    canopy.name = 'bridgeNoseGlass'
    canopy.scale.set((baseW * 0.42) / canR, (h * 0.22) / canR, (d * 0.38) / canR)
    canopy.position.set(0, tipY + baseH + h * 0.12, tipZ + d * 0.08)
    group.add(canopy)
  } else if (style === 'twin') {
    // Two small faceted domes side by side (tandem seating).
    const domeR = w * 0.2
    const domeGap = w * 0.14
    for (const sx of [-1, 1]) {
      const dome = new THREE.Mesh(makeTruncatedIcosahedron(domeR), glass)
      dome.name = 'bridgeNoseDome'
      dome.scale.set(
        (w * 0.22) / domeR,
        (h * 0.28) / domeR,
        (d * 0.32) / domeR,
      )
      dome.position.set(sx * domeGap, tipY + baseH + h * 0.16, tipZ + d * 0.06)
      group.add(dome)
    }
    // Centre divider: a thin solid rib between the two domes.
    const rib = new THREE.Mesh(new THREE.BoxGeometry(w * 0.04, h * 0.24, d * 0.28), mat)
    rib.name = 'bridgeNoseRib'
    rib.position.set(0, tipY + baseH + h * 0.14, tipZ + d * 0.06)
    group.add(rib)
  } else if (style === 'cage') {
    // Faceted glass dome enclosed by 4 angular metal struts (geodesic cage).
    const domeR = w * 0.28
    const dome = new THREE.Mesh(makeTruncatedIcosahedron(domeR), glass)
    dome.name = 'bridgeNoseCageDome'
    dome.scale.set(
      (baseW * 0.38) / domeR,
      (h * 0.28) / domeR,
      (d * 0.4) / domeR,
    )
    const domeY = tipY + baseH + h * 0.13
    const domeZ = tipZ + d * 0.08
    dome.position.set(0, domeY, domeZ)
    group.add(dome)
    // 4 angular struts from base rim to dome, offset 45° from the axes.
    const strutW = w * 0.04
    const strutH = h * 0.24
    const strutD = d * 0.04
    const strutRX = baseW * 0.28
    const strutRZ = baseD * 0.22
    for (let k = 0; k < 4; k++) {
      const a = (k / 4) * Math.PI * 2 + Math.PI / 4
      const strut = new THREE.Mesh(new THREE.BoxGeometry(strutW, strutH, strutD), mat)
      strut.name = 'bridgeNoseCageStrut'
      strut.position.set(
        Math.cos(a) * strutRX,
        tipY + baseH + strutH * 0.5,
        domeZ + Math.sin(a) * strutRZ,
      )
      group.add(strut)
    }
  } else if (style === 'visor') {
    // Deeply raked angular hood with a glass windshield + glowing visor slit.
    const hoodW = w * 0.52
    const hoodH = h * 0.28
    const hoodD = d * 0.5
    const hood = new THREE.Mesh(new THREE.BoxGeometry(hoodW, hoodH, hoodD), mat)
    hood.name = 'bridgeNoseVisorHood'
    hood.position.set(0, tipY + baseH + hoodH * 0.5, tipZ + hoodD * 0.15)
    group.add(hood)
    // Raked glass windshield on the forward face.
    const wsW = hoodW * 0.75
    const wsH = hoodH * 0.55
    const wsD = d * 0.04
    const ws = new THREE.Mesh(new THREE.BoxGeometry(wsW, wsH, wsD), glass)
    ws.name = 'bridgeNoseVisorGlass'
    ws.rotation.x = -0.35
    ws.position.set(0, tipY + baseH + hoodH * 0.55, tipZ + hoodD * 0.55)
    group.add(ws)
    // Narrow glowing visor slit below the windshield.
    const slitW = hoodW * 0.65
    const slitH = h * 0.03
    const slitD = d * 0.03
    const slit = new THREE.Mesh(new THREE.BoxGeometry(slitW, slitH, slitD), glowMat)
    slit.name = 'bridgeNoseVisorSlit'
    slit.position.set(0, tipY + baseH + hoodH * 0.2, tipZ + hoodD * 0.48)
    group.add(slit)
  } else {
    // Hooded: a single larger dome with a solid spine/deflector above it.
    const domeR = w * 0.3
    const dome = new THREE.Mesh(makeTruncatedIcosahedron(domeR), glass)
    dome.name = 'bridgeNoseGlass'
    dome.scale.set(
      (baseW * 0.38) / domeR,
      (h * 0.26) / domeR,
      (d * 0.42) / domeR,
    )
    dome.position.set(0, tipY + baseH + h * 0.14, tipZ + d * 0.08)
    group.add(dome)
    // Spine/deflector: a solid angular plate above and behind the dome.
    const spineW = w * 0.12
    const spineH = h * 0.14
    const spineD = d * 0.5
    const spine = new THREE.Mesh(new THREE.BoxGeometry(spineW, spineH, spineD), mat)
    spine.name = 'bridgeNoseSpine'
    spine.position.set(0, tipY + baseH + h * 0.32, tipZ - d * 0.05)
    spine.rotation.x = -0.12
    group.add(spine)
  }

  return group
}

// Faceted (default): a low, angular cockpit with an inverted ovoid (mat) whose
// flat face points up (+Y) and seats the bridge on the deck, and a faceted
// glass canopy (glass) crowning the ovoid. The ovoid's curved extent covers
// the bottom half of the canopy so the glass appears to grow out of the hull.
function buildBridgeFaceted(b) {
  const { mat, glass, w, h, d, z, topY } = b
  const group = new THREE.Group()
  group.name = 'bridge:faceted'

  // Faceted glass canopy: a TRUNCATED icosahedron (glass), squashed to a low
  // dome and stretched toward the bow.
  const glassR = Math.min(w, d) * 0.5
  const canopy = new THREE.Mesh(makeTruncatedIcosahedron(glassR), glass)
  canopy.name = 'bridgeGlass'
  canopy.scale.set(w / (glassR * 1.6), (h * 0.45) / glassR, d / (glassR * 1.4))
  canopy.position.set(0, topY + h * 0.26, z)
  group.add(canopy)

  // Inverted ovoid: a lower hemisphere (flat face up) + a flat cap disc on the
  // equator. The flat face sits barely above the deck (y ≈ topY); the ovoid is
  // enlarged so its curved extent fully covers the canopy's lower facets.
  const ovoidR = Math.min(w, d) * 0.6
  const ovoidGeo = new THREE.SphereGeometry(ovoidR, 16, 10, 0, PI2, Math.PI * 0.5, Math.PI * 0.5)
  const ovoid = new THREE.Mesh(ovoidGeo, mat)
  ovoid.name = 'bridgeFacetedOvoid'
  ovoid.scale.set(w / (ovoidR * 1.5), (h * 0.55) / ovoidR, d / (ovoidR * 1.3))
  ovoid.position.set(0, topY + h * 0.26, z)
  group.add(ovoid)
  // Flat cap disc closing the equator (faces up, +Y).
  const cap = new THREE.Mesh(new THREE.CircleGeometry(ovoidR, 16), mat)
  cap.name = 'bridgeFacetedOvoidCap'
  cap.rotation.x = -Math.PI / 2
  cap.scale.set(w / (ovoidR * 1.5), d / (ovoidR * 1.3), 1)
  cap.position.set(0, topY + h * 0.26, z)
  group.add(cap)

  return group
}

// Dome: a rounded glass dome (glass) on a low deck collar (mat).
function buildBridgeDome(b) {
  const { mat, glass, w, h, z, topY } = b
  const group = new THREE.Group()
  group.name = 'bridge:dome'

  const collar = new THREE.Mesh(new THREE.CylinderGeometry(w * 0.58, w * 0.64, h * 0.3, 16), mat)
  collar.name = 'bridgeDomeCollar'
  collar.position.set(0, topY + (h * 0.3) / 2, z)
  group.add(collar)

  const collarDome = new THREE.Mesh(
    new THREE.SphereGeometry(w * 0.54, 12, 6, 0, PI2, Math.PI * 0.5, Math.PI * 0.5),
    mat,
  )
  collarDome.name = 'bridgeDomeCollarDome'
  collarDome.position.set(0, topY, z)
  group.add(collarDome)

  const dome = new THREE.Mesh(
    new THREE.SphereGeometry(w * 0.55, 24, 12, 0, PI2, 0, Math.PI * 0.5),
    glass,
  )
  dome.name = 'bridgeDome'
  dome.scale.y = h / (w * 1.1)
  dome.position.set(0, topY + h * 0.3, z)
  group.add(dome)

     return group
}

// Capsule: a geometric capsule on a neck — a Star Wars TIE-bridge aesthetic.
// The capsule is a widely-stretched even-sided polygonal prism (4, 6, or 8
// sides) extruded along the travel axis (+Z). Orientation: 4 and 8 have flat
// top/bottom faces; 6 has a point at top. Optional edge bevel. Some capsules
// are enclosed glass cockpits (glass material), others are matte prisms (mat).
// Two neck styles:
//   round:  a short tapered cylinder with a flange (classic).
//   wedge:  a right-triangle prism extruded in X, with the right angle on the
//           leading (fore) edge: a vertical leg drops from the upper tip to
//           the deck and a horizontal leg runs aft. The upper tip is centered
//           at the top of the capsule.
function buildBridgeCapsule(rng, b) {
  const { mat, glowMat, z, topY, deckY = topY } = b
  // Halve the capsule bridge dimensions so it reads as a compact cockpit pod
  // rather than a bulky block. The neck and flange scale with the capsule.
  const w = b.w * 0.5
  const h = b.h * 0.5
  const d = b.d * 0.5
  // The neck emerges from the DECK (deckY), not the embedded base (topY), so
  // it can't be swallowed by the embed on a large hull. A minimum protrusion
  // guarantees the neck apex/top clears the deck even when the neck's natural
  // height (a fraction of h) is smaller than the embed depth.
  const neckClear = Math.max(h * 0.08, 0.08)
  const group = new THREE.Group()
  group.name = 'bridge:capsule'

  const sides = rng.int(2, 4) * 2
  const rotY = Math.PI / sides
  const capsuleR = w * 0.42
  const capsuleLen = d * 0.7
  const xStretch = 2.2
  const hasBevel = true
  const bevelT = hasBevel ? capsuleR * 0.12 : 0
  const bevelS = hasBevel ? capsuleR * 0.1 : 0

  const neckStyle = rng.chance(0.5) ? 'wedge' : 'round'
  let capY, capZ = z
  // Height from the deck to the capsule's TOP vertex (capY + capsuleR).
  // Both neck styles size themselves so their apex/top reaches this point.
  const capTopY = deckY + capsuleR

  if (neckStyle === 'wedge') {
    // Right-triangle prism neck: cross-section in the Y-Z plane, extruded in
    // X. The right angle is on the LEADING edge (fore, +Z): a vertical leg
    // drops from the upper tip to the deck, and a horizontal leg runs aft.
    // The upper tip is centered at the top of the capsule.
    const wedgeHalfW = w * 0.45
    const wedgeH = Math.max(capTopY - deckY, neckClear)
    const tipY = capTopY
    const tipZ = z
    const botY = deckY - h * 0.03
    const baseDepth = wedgeH * 0.6

    const shape = new THREE.Shape()
    shape.moveTo(tipZ, tipY)
    shape.lineTo(tipZ, botY)
    shape.lineTo(tipZ - baseDepth, botY)
    shape.closePath()

    // Extrude the triangle along +Z (shape normal), then rotate so the
    // extrusion runs along +X. rotation.y = -PI/2 maps:
    //   +Z (extrusion) -> +X, +X (shape) -> -Z, Y -> Y.
    const prismDepth = wedgeHalfW * 2
    const prismGeo = new THREE.ExtrudeGeometry(shape, { depth: prismDepth, bevelEnabled: false })
    const wedge = new THREE.Mesh(prismGeo, mat)
    wedge.name = 'bridgeCapsuleNeckWedge'
    wedge.rotation.y = -Math.PI / 2
    // rotation.y = -PI/2 maps local +Z (the extrusion) to world -X, so the
    // extrusion spans world X 0..-depth. Offset by +depth/2 to center it.
    wedge.position.x = prismDepth / 2
    group.add(wedge)

    capY = capTopY
    capZ = z
  } else {
    // Round neck: a tapered cylinder rising from the DECK, flaring at the base.
    // Its height is guaranteed to clear the deck by `neckClear`.
    const neckH = Math.max(capTopY - deckY, neckClear)
    const neckTopR = w * 0.24
    const neckBotR = w * 0.38
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(neckTopR, neckBotR, neckH, 8), mat)
    neck.name = 'bridgeCapsuleNeck'
    neck.position.set(0, deckY + neckH * 0.5, z)
    group.add(neck)

    const flange = new THREE.Mesh(new THREE.CylinderGeometry(w * 0.44, w * 0.5, h * 0.07, 8), mat)
    flange.name = 'bridgeCapsuleFlange'
    flange.position.set(0, deckY + h * 0.035, z)
    group.add(flange)

    const flangeDome = new THREE.Mesh(
      new THREE.SphereGeometry(w * 0.42, 10, 5, 0, PI2, Math.PI * 0.5, Math.PI * 0.5),
      mat,
    )
    flangeDome.name = 'bridgeCapsuleFlangeDome'
    flangeDome.position.set(0, deckY, z)
    group.add(flangeDome)

    // Distance from capsule center to its lowest point (varies by side count).
    let capBottom = 0
    for (let k = 0; k < sides; k++) {
      const sy = Math.sin((k / sides) * Math.PI * 2 + rotY)
      if (-sy > capBottom) capBottom = -sy
    }
    capY = deckY + neckH + capBottom * capsuleR
  }

  // Capsule body: a regular polygon extruded along +Z (the travel axis),
  // stretched in X. The polygon is pre-rotated by rotY = PI/sides in the
  // shape vertices (flat top for 4/8, point at top for 6). Optional bevel on
  // the fore/aft edges.
  const polyShape = new THREE.Shape()
  for (let k = 0; k < sides; k++) {
    const angle = (k / sides) * Math.PI * 2 + rotY
    const px = Math.cos(angle) * capsuleR
    const py = Math.sin(angle) * capsuleR
    if (k === 0) polyShape.moveTo(px, py)
    else polyShape.lineTo(px, py)
  }
  polyShape.closePath()

  const capsuleGeo = new THREE.ExtrudeGeometry(polyShape, {
    depth: capsuleLen,
    bevelEnabled: hasBevel,
    bevelThickness: bevelT,
    bevelSize: bevelS,
    bevelSegments: 1,
  })
  capsuleGeo.translate(0, 0, -capsuleLen / 2)

  // The capsule is always the windowless hull-module material (mat) — a matte
  // prism pod, not a glass cockpit. The diamond end-caps are small extrusions
  // of the SAME polygon profile as the body (polyShape), so their orientation
  // matches the capsule body (flat top/bottom for 4 and 8 sides, point at top
  // for 6). They sit slightly proud of the beveled end faces.
  const capsule = new THREE.Mesh(capsuleGeo, mat)
  capsule.name = 'bridgeCapsulePrism'
  capsule.scale.set(xStretch, 1, 1)
  capsule.position.set(0, capY, capZ)
  group.add(capsule)

  const foreZ = capsuleLen * 0.5 + bevelT

  const capGeo = new THREE.ExtrudeGeometry(polyShape, { depth: h * 0.04, bevelEnabled: false })
  capGeo.translate(0, 0, -(h * 0.04) / 2)
  for (const [name, dz] of [['bridgeCapsulePrismCapFore', 1], ['bridgeCapsulePrismCapAft', -1]]) {
    const endCap = new THREE.Mesh(capGeo, mat)
    endCap.name = name
    endCap.scale.set(xStretch, 1, 1)
    endCap.position.set(0, capY, capZ + dz * (capsuleLen * 0.5 + bevelT + h * 0.02))
    group.add(endCap)
  }

  // Narrow luminous slit on the capsule's fore flat face (+Z).
  const slitW = capsuleR * 0.6 * xStretch
  const slitH = h * 0.04
  const slit = new THREE.Mesh(new THREE.BoxGeometry(slitW, slitH, h * 0.015), glowMat)
  slit.name = 'bridgeCapsuleSlit'
  const foreFaceZ = capZ + foreZ + h * 0.05
  slit.position.set(0, capY, foreFaceZ)
  group.add(slit)

  return group
}

// Pillbox: a low, wide hexagonal superstructure (mat) with sloped faces and a
// narrow forward-facing luminous slit. The body is a frustum (wider at the
// base, narrower at the top) so all side faces slope inward, giving the
// pillbox an angular, tapered profile rather than flat vertical walls.
function buildBridgePillbox(b) {
  const { mat, glowMat, w, h, d, z, topY } = b
  const group = new THREE.Group()
  group.name = 'bridge:pillbox'

  // Low deck collar (mat) under the pillbox body + dome buffer below.
  // The hexagon geometry is rotated 30° in the YZ plane (flat face forward)
  // so the body and collar share the same orientation.
  const collarGeo = new THREE.CylinderGeometry(w * 0.5, w * 0.56, h * 0.18, 6)
  collarGeo.rotateY(Math.PI / 6)
  const collar = new THREE.Mesh(collarGeo, mat)
  collar.name = 'bridgePillboxCollar'
  collar.position.set(0, topY + h * 0.09, z)
  group.add(collar)

  const collarDome = new THREE.Mesh(
    new THREE.SphereGeometry(w * 0.48, 10, 5, 0, PI2, Math.PI * 0.5, Math.PI * 0.5),
    mat,
  )
  collarDome.name = 'bridgePillboxCollarDome'
  collarDome.position.set(0, topY, z)
  group.add(collarDome)

  // The pillbox body: a hexagonal frustum (6 sides), wider at the base and
  // narrower at the top, so all side faces slope inward. The hexagon geometry
  // is rotated 30° in the YZ plane (flat face forward) BEFORE the Z-stretch,
  // so the stretch and rotation are independent and the pillbox stays
  // symmetric along the YZ plane.
  const bodyR = w * 0.52
  const bodyTopR = w * 0.38
  const bodyH = h * 0.55
  const bodyGeo = new THREE.CylinderGeometry(bodyTopR, bodyR, bodyH, 6)
  bodyGeo.rotateY(Math.PI / 6)
  const body = new THREE.Mesh(bodyGeo, mat)
  body.name = 'bridgePillboxBody'
  body.scale.set(1, 1, d / (bodyR * 2))
  body.position.set(0, topY + h * 0.18 + bodyH * 0.5, z)
  group.add(body)

  // Narrow forward-facing luminous slit on the sloped front face (+Z).
  // The frustum's front face slopes inward, so the slit is positioned at the
  // mid-height radius (average of top and base) and pushed slightly forward
  // to sit on the sloped surface.
  const slitW = w * 0.425
  const slitH = h * 0.04
  const midR = (bodyR + bodyTopR) * 0.5
  const frontZ = z + midR * (d / (bodyR * 2)) * 0.866 + h * 0.01
  const slit = new THREE.Mesh(new THREE.BoxGeometry(slitW, slitH, h * 0.02), glowMat)
  slit.name = 'bridgePillboxSlit'
  slit.position.set(0, topY + h * 0.18 + bodyH * 0.5, frontZ)
  group.add(slit)

  return group
}

// Command spike: tall mast rising from the top anchor near the fore. A family
// of three distinct silhouettes, each multi-part and multi-material (hull `mat`
// + the command-spike green glow accent):
//   spike (default): the existing tapered mast + glowing sensor dome.
//   dish:            a mast topped by a glowing parabolic sensor bowl + feed arm.
//   array:           a mast with a stack of glowing sensor plates + mat cross-bars.
function buildCommandSpike(rng, ctx) {
  const { mat, hull, fore, surface } = ctx
  const cfg = ctx.params.commandSpike
  const style = COMMAND_SPIKE_STYLES.includes(cfg.style) ? cfg.style : 'spike'
  const glowMat = ctx.glowMat
  const t = ctx.t
  const s = cfg.height / 6
  const h = hull.height * 1.1 * s
  const z = lerp(0, fore.z, t)
  // FIT GUARD: the spike's base (mast bottom) embeds into the real deck height
  // by a fraction of its own height (guaranteed contact).
  const baseY = surface.surfaceAt('top', z) - Math.max(EMBED_FLOOR, h * EMBED_FRAC)
  const base = { mat, glowMat, hull, s, h, z, topY: baseY }

  let g
  switch (style) {
    case 'dish':
      g = buildCommandSpikeDish(base)
      break
    case 'array':
      g = buildCommandSpikeArray(base)
      break
    case 'spike':
    default:
      g = buildCommandSpikeSpike(base)
      break
  }
  g.userData.isCentreline = true
  return g
}

// Spike (default): the existing tapered mast + glowing sensor dome.
function buildCommandSpikeSpike(b) {
  const { mat, glowMat, hull, s, h, z, topY } = b
  const group = new THREE.Group()
  group.name = 'commandSpike:spike'

  const spike = new THREE.Mesh(
    new THREE.CylinderGeometry(hull.beam * 0.02 * s + 0.1, hull.beam * 0.05 * s + 0.2, h, 6),
    mat
  )
  spike.name = 'spikeMast'
  spike.position.set(0, topY + h / 2, z)
  group.add(spike)

  const dome = new THREE.Mesh(
    new THREE.SphereGeometry(hull.beam * 0.045 * s + 0.15, 10, 6, 0, PI2, 0, Math.PI * 0.5),
    glowMat
  )
  dome.name = 'spikeSensor'
  dome.position.set(0, topY + h, z)
  group.add(dome)

  return group
}

// Dish: a mast (mat) topped by a glowing parabolic sensor bowl (glow) + a feed
// arm (mat) with a glowing feed node.
function buildCommandSpikeDish(b) {
  const { mat, glowMat, hull, s, h, z, topY } = b
  const group = new THREE.Group()
  group.name = 'commandSpike:dish'

  const mast = new THREE.Mesh(
    new THREE.CylinderGeometry(hull.beam * 0.02 * s + 0.08, hull.beam * 0.05 * s + 0.15, h, 6),
    mat
  )
  mast.name = 'dishMast'
  mast.position.set(0, topY + h / 2, z)
  group.add(mast)

  const bowl = new THREE.Mesh(
    new THREE.SphereGeometry(hull.beam * 0.06 * s + 0.2, 14, 8, 0, PI2, 0, Math.PI * 0.45),
    glowMat
  )
  bowl.name = 'dishBowl'
  bowl.position.set(0, topY + h, z)
  group.add(bowl)

  const arm = new THREE.Mesh(
    new THREE.CylinderGeometry(0.03, 0.03, hull.beam * 0.05 * s + 0.2, 4),
    mat
  )
  arm.name = 'dishArm'
  arm.position.set(0, topY + h + (hull.beam * 0.05 * s + 0.2) / 2, z)
  group.add(arm)

  const feed = new THREE.Mesh(new THREE.SphereGeometry(0.06, 8, 6), glowMat)
  feed.name = 'dishFeed'
  feed.position.set(0, topY + h + hull.beam * 0.05 * s + 0.2, z)
  group.add(feed)

  return group
}

// Array: a mast (mat) with a stack of three glowing sensor plates (glow) and
// mat cross-bars between them.
function buildCommandSpikeArray(b) {
  const { mat, glowMat, hull, s, h, z, topY } = b
  const group = new THREE.Group()
  group.name = 'commandSpike:array'

  const mast = new THREE.Mesh(
    new THREE.CylinderGeometry(0.1, 0.18, h, 6),
    mat
  )
  mast.name = 'arrayMast'
  mast.position.set(0, topY + h / 2, z)
  group.add(mast)

  const plateW = hull.beam * 0.05 * s + 0.4
  const plateH = hull.beam * 0.04 * s + 0.25
  const plateGeo = new THREE.BoxGeometry(plateW, plateH, plateH * 0.6)
  for (let k = 0; k < 3; k++) {
    const py = topY + h * (0.55 + 0.2 * k)
    const plate = new THREE.Mesh(plateGeo, glowMat)
    plate.name = 'arrayPlate'
    plate.position.set(0, py, z)
    group.add(plate)
    if (k < 2) {
      const bar = new THREE.Mesh(new THREE.BoxGeometry(plateW * 0.55, 0.06, 0.06), mat)
      bar.name = 'arrayBar'
      bar.position.set(0, topY + h * (0.65 + 0.2 * k), z)
      group.add(bar)
    }
  }

  return group
}

// Build an obliquely-cut tube: an open cylinder (the tube wall) whose aft end
// is sheared so the rim becomes a slanted line, giving a "cut at an angle"
// look. The slant runs HORIZONTALLY (shear in X): the port and starboard
// edges of the mouth are cut to different depths, so the opening is an angled
// hole rather than a flat circle.
//   `radius`  — the tube's radius (matches the pod).
//   `length`  — the tube's fore-aft length before the slant.
//   `mat`     — the tube wall material.
// Returns a THREE.Mesh. The tube's fore end is a full circle; the aft end is
// the slanted cut. The tube is OPEN (a hollow wall) — the caller adds a cap
// (e.g. a glow disc deep inside) on the angled face.
function buildObliqueTube(radius, length, mat) {
  const segments = 18
  // The slant: how far the aft rim is offset fore/aft relative to the centre,
  // proportional to the vertex's position along `axis`. A steeper slant gives a
  // more dramatic angled cut.
  const slantFrac = 0.5 // aft rim offset = slantFrac * radius * (pos / radius)
  // Build the tube wall as an open cylinder. CylinderGeometry's axis is Y; we
  // rotate it to Z (rotation.x = PI/2 maps +Y -> +Z) so the tube runs fore-aft.
  // The geometry is built with the fore end at +Y (which becomes +Z after
  // rotation... actually we want the fore at the pod and the cut aft). We build
  // it centred then shift so the fore end is at local z = +length/2 and the aft
  // (cut) end toward -Z.
  const geo = new THREE.CylinderGeometry(radius, radius, length, segments, 1, true)
  // Shear: offset each vertex's local Y (which maps to world Z after rotation)
  // proportional to its X or Y coordinate, creating the slanted aft rim. The
  // shear is applied in the geometry's local Y-axis frame BEFORE rotation.
  const pos = geo.attributes.position
  const v = new THREE.Vector3()
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i)
    // Only shear the AFT half (local y < 0, which becomes the -Z/aft side).
    // The fore half (y > 0) stays a full circle. The shear magnitude grows
    // linearly from 0 at the centre (y=0) to max at the aft rim (y=-length/2).
    if (v.y < 0) {
      const t = -v.y / (length / 2) // 0 at centre, 1 at the aft rim
      // Shift the vertex toward -Y (aft) proportional to its X coordinate:
      // vertices further outboard (larger |x|) are pushed further aft, creating
      // the horizontal slant.
      v.y -= Math.abs(v.x) * slantFrac * t
    }
    pos.setXYZ(i, v.x, v.y, v.z)
  }
  geo.computeVertexNormals()
  const mesh = new THREE.Mesh(geo, mat)
  mesh.rotation.x = Math.PI / 2 // tube axis -> +Z (fore-aft)
  return mesh
}

// Nacelle trailing-end (aft cap) builder. `tail` selects the form (see
// NACELLE_TAIL_OPTIONS); the cap is +Z-aligned and centred on the pod's aft face
// at (x, y, z). `r` is the pod radius, `len` its length (used to scale the cap).
// The cap finishes the pod's aft end in a distinct form so a ship's nacelles read
// as a varied set. All caps are added to `group` (the nacelle's group).
function buildNacelleTail(group, tail, x, y, z, r, len, mat, glowMat) {
  switch (tail) {
    case 'point': {
      // A tapered cone to a sharp point, narrowing aft to a needle-like exhaust tip.
      const cone = new THREE.Mesh(new THREE.CylinderGeometry(r * POD_TAPER, r * 0.04, len * 0.22, 14), mat)
      cone.name = 'nacelleTailPoint'
      cone.rotation.x = Math.PI / 2 // local +Y -> world +Z; the narrow end (radius 0.04) faces aft (-Z)
      cone.position.set(x, y, z - len * 0.11)
      group.add(cone)
      // A small glowing tip at the point.
      const tip = new THREE.Mesh(new THREE.SphereGeometry(r * 0.06, 8, 6), glowMat)
      tip.name = 'nacelleTailPointTip'
      tip.position.set(x, y, z - len * 0.22)
      group.add(tip)
      break
    }
    case 'scallop': {
      // A recessed, scalloped cut-out: a matte ring framing a glowing concave dish
      // set inboard, so the aft end reads as a scalloped exhaust port. The ring
      // sits in the Y-Z plane (normal along X) so it frames the aft face; the
      // torus's default plane is X-Y (normal +Z), so rotate it into Y-Z via
      // rotation.y = PI/2. Wait — that puts the normal along X. For the ring to
      // frame the aft face (normal along Z, ring in Y-Z... no). The aft face is
      // the X-Y plane at a given Z. The ring should be in the X-Y plane (normal
      // along Z) to frame that face. TorusGeometry default is X-Y plane (normal
      // +Z), so NO rotation is needed — the ring already frames the X-Y face.
      const ring = new THREE.Mesh(new THREE.TorusGeometry(r * 0.8, r * 0.14, 8, 18), mat)
      ring.name = 'nacelleTailScallopRing'
      // No rotation: the torus is in the X-Y plane (normal along Z), framing the
      // aft face (which is the X-Y plane at z).
      ring.position.set(x, y, z)
      group.add(ring)
      // The concave dish: a sphere cap, CONCAVE toward -Z (open rim faces aft),
      // glowing. The cap's pole is at +Y; rotation.x = PI/2 maps +Y -> +Z, so the
      // dome bulges fore (+Z) and the open rim faces aft (-Z) — a concave dish.
      const dish = new THREE.Mesh(
        new THREE.SphereGeometry(r * 0.78, 14, 8, 0, PI2, 0, Math.PI * 0.4),
        glowMat
      )
      dish.name = 'nacelleTailScallopDish'
      dish.rotation.x = Math.PI / 2
      dish.position.set(x, y, z + r * 0.12) // recessed fore of the rim, so the dish is concave aft
      group.add(dish)
      // Scallops: a ring of small glowing bumps around the rim's inner edge, so the
      // cut-out reads as scalloped rather than a plain circle. The ring and dish
      // sit in the X-Y plane (normal along Z, framing the aft face), so the bumps
      // are placed in X-Y (x + cos, y + sin) — NOT Y-Z.
      const nScallop = 8
      for (let k = 0; k < nScallop; k++) {
        const a = (k / nScallop) * PI2
        const bump = new THREE.Mesh(new THREE.SphereGeometry(r * 0.1, 6, 5), glowMat)
        bump.name = 'nacelleTailScallopBump'
        bump.position.set(x + Math.cos(a) * r * 0.62, y + Math.sin(a) * r * 0.62, z)
        group.add(bump)
      }
      break
    }
    case 'flared': {
      // A flared bell/cone that widens aft (a nozzle-like exhaust): the pod tapers
      // into a cone that flares out to a wider rim at the very aft end, with a
      // glowing inner disc.
      const flare = new THREE.Mesh(new THREE.CylinderGeometry(r * POD_TAPER, r * 1.25, len * 0.18, 14, 1, true), mat)
      flare.name = 'nacelleTailFlare'
      flare.rotation.x = Math.PI / 2 // local +Y -> world +Z; the wider end (radius 1.25) faces aft
      flare.position.set(x, y, z - len * 0.09)
      group.add(flare)
      // A glowing inner disc at the flare's aft opening (the exhaust). The disc
      // faces aft (-Z): CircleGeometry's normal is +Z local, so rotation.y = PI
      // flips it to -Z (aft).
      const disc = new THREE.Mesh(new THREE.CircleGeometry(r * 1.18, 18), glowMat)
      disc.name = 'nacelleTailFlareDisc'
      disc.rotation.y = Math.PI // normal toward -Z (aft)
      disc.position.set(x, y, z - len * 0.18)
      group.add(disc)
      break
    }
    case 'vented': {
      // A flat matte cap with a glowing central port + a ring of small glowing
      // vents around it, so the aft end reads as a vented exhaust plate.
      const cap = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.95, r * 0.95, r * 0.12, 14), mat)
      cap.name = 'nacelleTailVentedCap'
      cap.rotation.x = Math.PI / 2
      cap.position.set(x, y, z)
      group.add(cap)
      // A glowing central port. The port faces aft (-Z): CircleGeometry's normal
      // is +Z local, so rotation.y = PI flips it to -Z (aft).
      const port = new THREE.Mesh(new THREE.CircleGeometry(r * 0.4, 16), glowMat)
      port.name = 'nacelleTailVentedPort'
      port.rotation.y = Math.PI // normal toward -Z (aft)
      port.position.set(x, y, z - r * 0.07)
      group.add(port)
      // A ring of small glowing vents around the port, each facing aft (-Z).
      // The vents are distributed in the X-Y plane (the aft face plane), so
      // they spread radially around the central port in the plane of the cap.
      const nVent = 6
      for (let k = 0; k < nVent; k++) {
        const a = (k / nVent) * PI2
        const vent = new THREE.Mesh(new THREE.CircleGeometry(r * 0.12, 8), glowMat)
        vent.name = 'nacelleTailVentedVent'
        vent.rotation.y = Math.PI // normal toward -Z (aft)
        vent.position.set(x + Math.cos(a) * r * 0.68, y + Math.sin(a) * r * 0.68, z - r * 0.07)
        group.add(vent)
      }
      break
    }
    case 'cowled': {
      // A cowed exhaust: a HOLLOW extension of the nacelle tube, cut off at an
      // angle. The tube continues the pod's radius and is sliced obliquely so
      // you can look INTO the tube through the angled mouth. The slant runs
      // HORIZONTALLY (shear in X): the port and starboard edges of the mouth are
      // cut to different depths, so the opening is a parallelogram-ish angled
      // hole rather than a flat circle.
      const tube = buildObliqueTube(r, len * 0.22, mat)
      tube.name = 'nacelleTailCowl'
      tube.position.set(x, y, z - len * 0.11)
      group.add(tube)
      // A glowing disc deep inside the tube (the exhaust glow seen through the
      // angled mouth), facing aft (-Z) and tilted to the slant.
      const inner = new THREE.Mesh(new THREE.CircleGeometry(r * 0.95, 18), glowMat)
      inner.name = 'nacelleTailCowlInner'
      inner.rotation.y = Math.PI
      inner.rotation.z = Math.atan2(len * 0.22 * 0.5, r * 2) // tilt to the horizontal slant
      inner.position.set(x, y, z - len * 0.2)
      group.add(inner)
      break
    }
    case 'dome':
    default: {
      // A glowing hemisphere at the aft end (mirrors the fore dome), a bright
      // exhaust cap.
      const dome = new THREE.Mesh(
        new THREE.SphereGeometry(r * POD_TAPER, 14, 10, 0, PI2, 0, Math.PI * 0.5),
        glowMat
      )
      dome.name = 'nacelleTailDome'
      dome.rotation.x = -Math.PI / 2 // local +Y -> world -Z, so the dome faces aft
      dome.position.set(x, y, z)
      group.add(dome)
      break
    }
  }
}

// Nacelles: the ship's propulsion pods. One mount configuration per ship
// (NACELLE_MOUNTS) + one pod body type (NACELLE_TYPES). Each instance is one
// pod; the side is derived from the instance index (even = port, odd =
// starboard). The three mounts:
//   pylon -> long pods on swept struts off the flank (the original look).
//   aft   -> short stubby pods at the stern, no nose components (old engine
//            mounting logic), seated against the aft surface.
//   waist -> pods mounted directly on the hull's waist (midship flank), no strut.
function buildNacelle(rng, ctx) {
  const { mat, glowMat, hull, fore, aft, surface, glowColor } = ctx
  const cfg = ctx.params.nacelles
  const t = ctx.t
  const i = ctx.i
  const s = cfg.size ?? 1
  const type = NACELLE_TYPES.includes(cfg.type) ? cfg.type : 'standard'
  const mount = NACELLE_MOUNTS.includes(cfg.mount) ? cfg.mount : 'pylon'
  const n = cfg.count || 2
  // Waist mounts a single pair: the half-group holds one pod at +X, mirrored to
  // the -X twin. Force side=+1 so the lone half-group pod always sits at +X.
  const side = mount === 'waist' ? 1 : i % 2 === 0 ? -1 : 1

  // --- Placement (z, side offset, pod dimensions) depends on the mount --------
  let r, len, z, sideExtent, cy, hasStrut, hasNose
  let aftRingOverride = false

  if (mount === 'pylon') {
    // Long, thin pod on a swept strut. Spread [0.2, 0.7] (midship-biased).
    r = Math.min(hull.beam, hull.height) * 0.16 * s
    const baseLen = hull.length * 0.64 * s
    const zSpread = (0.7 - 0.2) * hull.length
    const maxLenBySpacing = n > 1 ? (zSpread / (n - 1)) * 0.82 : baseLen
    len = Math.min(baseLen, maxLenBySpacing)
    z = lerp(-hull.length * 0.5, fore.z, t)
    const hullSideExtent = surface.maxSideAt(z)
    const lift = NACELLE_LIFT_OPTIONS.includes(cfg.lift) ? cfg.lift : 0
    // Pod height above the centreline: the `lift` (a fraction of the hull
    // height) plus the `angle` vertical position (up / level / down, as a
    // fraction of the hull half-height). 'level' adds nothing; 'up' raises the
    // pod to the top of the hull, 'down' lowers it to the bottom. The strut
    // (built below) runs hull -> pod and follows cy, so the connection is
    // preserved at every position.
    const angle = NACELLE_ANGLE_OPTIONS.includes(cfg.angle) ? cfg.angle : 'level'
    const angleY = angle === 'up' ? 1 : angle === 'down' ? -1 : 0
    cy = hull.height * 0.5 * (lift + angleY)
    hasStrut = true
    hasNose = true
    // The pod sits ON its pylon, outboard of the hull surface by `reach` so the
    // strut has a clear length and the pod reads as a distinct element (the
    // strut's hub sits on the pod). The reach also clears the hull's fore-end
    // taper (the pod's fore end sits where the hull is smaller).
    const reach = Math.max(
      r * 2.0,
      hullSideExtent - surface.maxSideAt(z + len * 0.5) + r * 1.15
    )
    sideExtent = hullSideExtent + reach
  } else if (mount === 'aft') {
    // Short stubby pod at the stern, no nose. The pods sit in a RING around the
    // stern and are EMBEDDED in the hull: the front face is buried inside the
    // stern, the back face protrudes outward. They read as part of the hull
    // (like engine housings carved into the stern), not as pods bolted on
    // outboard. The ring is placed at the stern tip; each pod's radial
    // position is on the hull surface in its slot angle's direction (the
    // cross-section is anisotropic, so the surface radius varies with angle).
    // The pod center is shifted aft so the back face protrudes and the front
    // face is inside the hull.
    const sternZ = surface.surfaceAt('aft', aft.z)
    const sternGirth = surface.girthAt(sternZ)
    const requestedRadius = Math.min(hull.beam, hull.height) * AFT_POD_RADIUS_FRAC * s
    const perSide = Math.max(1, ctx.n ?? n)
    r = aftPodRadius(sternGirth, perSide, requestedRadius)
    len = hull.length * 0.30 * s
    // The aft pods wrap the FULL stern ring. `n` instances are built in the
    // half-group across the RIGHT half-ring (angle -PI/2 .. PI/2 in the X-Y
    // plane, i.e. from bottom through +X/starboard to top). The mirror (flip X)
    // then fills the LEFT half-ring (PI/2 .. 3PI/2), so the full ring has `2n`
    // evenly-spaced pods. Slot `i` of `n` is centred in its cell so no pod sits
    // on the centreline (angle 0/PI) and adjacent pods don't overlap.
    // Spread the slots across the ACTUAL built per-side count (ctx.n), not the
    // raw config count, so the pods are evenly spaced regardless of the cap.
    const half = Math.max(1, ctx.n ?? n)
    const slot = i
    const angle = -Math.PI / 2 + ((slot + 0.5) / half) * Math.PI
    // Place the ring at the stern. For hulls with a flat stern (lofted, wedge,
    // blocky) the stern tip has a real cross-section, so the radial position is
    // evaluated at sternZ. For hulls with a rounded stern tip (insect, saucer
    // dome) the very tip has near-zero cross-section; `bestGirthZ` finds the
    // nearest Z (within a window) where the hull has its fullest real
    // cross-section (a station ring), and the radial position is evaluated
    // there. The pod center is shifted aft so the back face protrudes and the
    // front face is buried inside.
    const ringZ = surface.bestGirthZ(sternZ)
    // The protrusion must be large enough that the back face extends past the
    // stern. The distance from ringZ to the stern is (sternZ - ringZ) (negative,
    // since the stern is aft). The back face is at (z - len/2) = (ringZ -
    // protrude*0.5 - len/2). For this to be < sternZ:
    //   ringZ - protrude*0.5 - len/2 < sternZ
    //   protrude > 2 * (ringZ - sternZ - len/2)
    // Use a protrude that guarantees the back face clears the stern with a
    // small margin.
    const minProtrude = 2 * (ringZ - sternZ - len * 0.5) + len * 0.1
    const protrude = Math.max(len * 0.4, minProtrude)
    z = ringZ - protrude * 0.5
    // Radial position around the stern ring (X-Y plane). Each pod sits on the
    // hull SURFACE in its slot angle's direction at ringZ (where the hull has
    // a real cross-section). The pod is then shifted aft; the radial position
    // stays fixed so the pod center is on the hull surface, with the back face
    // protruding and the front face buried inside.
    const surfaceR = surface.surfaceRadiusAt(angle, ringZ)
    const radial = surfaceR
    cy = Math.sin(angle) * radial
    sideExtent = Math.cos(angle) * radial
    hasStrut = false
    // Standard aft pods get a rounded dome nose cap (the front face is buried
    // in the stern, so the dome reads as a smooth rounded engine housing).
    // Crystal aft pods keep their built-in pointed cap (the crystal builder
    // always adds its own nose cap, so hasNose is ignored for crystals).
    hasNose = type === 'standard'
    // Override the side sign: the aft ring uses the angle's cos for X, not the
    // port/stbd `side`. Force side=1 so podCenter.x = +sideExtent (the angle's
    // own sign is already in sideExtent).
    aftRingOverride = true
  } else {
    // Waist: a single pair of pods mounted directly on the midship flank, no
    // strut. Only one pair (generateModules caps the count at 1, mirrored to 2
    // world pods) and the pod is LONGER than the pylon length, so the single
    // pair reads as a long engine block rather than a short pod.
    r = Math.min(hull.beam, hull.height) * 0.18 * s
    len = hull.length * 0.84 * s
    // Waist = midship: place around the centre (t maps across the midship band).
    z = lerp(-hull.length * 0.25, hull.length * 0.1, t)
    // Use the windowed max side extent (not the single-bin value) so the pod
    // sits on the hull's actual flank — a single bin can under-read on smooth/
    // domed archetypes (e.g. saucer) where vertex distribution is uneven.
    sideExtent = surface.maxSideAt(z)
    cy = 0
    hasStrut = false
    hasNose = true
  }

  const group = new THREE.Group()
  group.name = 'nacelle'

  // --- Pod body + caps + tail -------------------------------------------------
  // The aft ring uses the angle's own sign for X (no port/stbd flip); other
  // mounts use `side` to place the pod on the port/stbd flank.
  const podCenterX = aftRingOverride ? sideExtent : side * sideExtent
  const podCenter = new THREE.Vector3(podCenterX, cy, z)
  // Aft pods (embedded in the stern) use the non-luminous mat for the dome
  // cap; other mounts alternate mat/glow per instance.
  buildNacellePod(group, type, podCenter, r, len, hasNose, mat, glowMat, glowColor, i, mount === 'aft', ctx.seed ?? 0)

  // The pod's AFT end cap (distinct exhaust form per ship). Crystal pods have
  // their own pointed stern cap; fin/cluster/spindle/boxy have their own
  // built-in exhaust features (glowing trailing edge, ports, belt, aperture).
  // Only standard pods get a tail decoration.
  if (type === 'standard') {
    const tail = NACELLE_TAIL_OPTIONS.includes(cfg.tail) ? cfg.tail : 'dome'
    const aftZ = z - len * 0.5
    buildNacelleTail(group, tail, podCenter.x, podCenter.y, aftZ, r, len, mat, glowMat)
  }

  // --- Mount hardware (strut + flange + hub) for the pylon mount --------------
  if (hasStrut) {
    buildNacelleStrut(group, side, surface, sideExtent, cy, z, len, r, mat, cfg)
  }

  // --- Weapons on the leading tip of the nacelle pod --------------------------
  const tipWeapons = Math.max(0, Math.round(cfg.tipWeapons ?? 0))
  if (tipWeapons > 0) {
    // Mount weapons on the fore end of the pod, pointing +Z (forward).
    const foreZ = z + len * 0.5
    for (let w = 0; w < tipWeapons; w++) {
      const weaponR = r * 0.7
      const preset = rollWeaponSpec(rng)
      const barrelCount = Math.round(lerp(preset.count[0], preset.count[1], rng.next()))
      const thickness = biasedThickness(preset.thickness[0], preset.thickness[1], rng.next())
      const lengthMult = Math.max(lerp(preset.length[0], preset.length[1], rng.next()), BARREL_MIN_LENGTH_FRAC)
      const br = weaponR * 0.5 * thickness
      const bl = weaponR * 2.5 * lengthMult

      const weaponGroup = new THREE.Group()
      weaponGroup.name = `nacelleTipWeapon${w}`

      // Barrels emerge from the pod's fore end.
      const barrelSpread = br * 0.36
      const barrelZ = foreZ + br * 0.5
      const barrelY = cy
      for (let k = 0; k < barrelCount; k++) {
        const bx = barrelCount === 1 ? podCenter.x : podCenter.x + (k - (barrelCount - 1) / 2) * barrelSpread
        weaponGroup.add(buildBarrel(preset.barrel, mat, { R: weaponR, x: bx, y: barrelY, z: barrelZ, br, bl, nameSuffix: barrelCount > 1 ? String(k) : '' }))
      }

      group.add(weaponGroup)
    }
  }

  return group
}

// Cluster: a bank of three small pods in a triangular arrangement (two inboard,
// one outboard) with a connecting plate and a small glowing exhaust port on each.
function buildNacelleCluster(group, center, r, len, mat, glowMat) {
  const podR = r * 0.42
  const podLen = len * 0.5
  const dx = r * 0.75
  const dy = r * 0.7

  // Connecting plate: a flat box behind the three pods.
  const plateH = dy * 2 + podR
  const plate = new THREE.Mesh(
    new THREE.BoxGeometry(r * 0.15, plateH, len * 0.55),
    mat,
  )
  plate.name = 'nacelleClusterPlate'
  plate.position.set(center.x, center.y, center.z - len * 0.05)
  group.add(plate)

  // Three pods: two inboard (lower, at ±dx) and one outboard (upper).
  const pods = [
    { x: center.x - dx, y: center.y - dy * 0.6 },
    { x: center.x + dx, y: center.y - dy * 0.6 },
    { x: center.x, y: center.y + dy },
  ]
  for (let k = 0; k < pods.length; k++) {
    const p = pods[k]
    const pod = new THREE.Mesh(
      new THREE.CylinderGeometry(podR * POD_TAPER, podR, podLen, 12),
      mat,
    )
    pod.name = `nacelleClusterPod${k}`
    pod.rotation.x = Math.PI / 2
    pod.position.set(p.x, p.y, center.z)
    group.add(pod)

    // Small glowing exhaust port on each pod's aft end.
    const port = new THREE.Mesh(
      new THREE.CircleGeometry(podR * 0.6, 12),
      glowMat,
    )
    port.name = `nacelleClusterPort${k}`
    port.rotation.y = Math.PI
    port.position.set(p.x, p.y, center.z - podLen * 0.5 - 0.01)
    group.add(port)
  }
}

// Spindle: a smooth, elongated spherical pod with a luminous belt (glowing ring)
// encircling its midsection. The belt's orientation depends on the variant:
//   'spindle'    -> belt in X-Y plane (normal along Z, the travel axis)
//   'spindleX'   -> belt in Y-Z plane (normal along X, the outboard axis)
//   'spindleY'   -> belt in X-Z plane (normal along Y, the vertical axis)
function buildNacelleSpindle(group, center, r, len, mat, glowMat, beltAxis = 'z') {
  const body = new THREE.Mesh(new THREE.SphereGeometry(r, 20, 16), mat)
  body.name = 'nacelleSpindleBody'
  body.scale.set(1, 1, len / (r * 2))
  body.position.copy(center)
  group.add(body)

  // Luminous belt: a torus encircling the spindle's equator. The torus's
  // default plane is X-Y (normal +Z). For beltAxis 'x' or 'y' we rotate it
  // into the Y-Z or X-Z plane respectively. Slightly larger than the body's
  // radius so it protrudes. For 'x' and 'y' the torus is also stretched in its
  // local X (which becomes the travel axis Z after rotation) to match the
  // body's elongated Z extent, so the belt hugs the spindle's full length.
  const elong = len / (r * 2)
  const belt = new THREE.Mesh(
    new THREE.TorusGeometry(r * 1.04, r * 0.07, 10, 28),
    glowMat,
  )
  belt.name = 'nacelleSpindleBelt'
  if (beltAxis === 'x') {
    belt.rotation.y = Math.PI / 2 // X-Y -> Y-Z (normal along X)
    belt.scale.set(elong, 1, 1) // local X -> world Z (travel axis)
  } else if (beltAxis === 'y') {
    belt.rotation.x = Math.PI / 2 // X-Y -> X-Z (normal along Y)
    belt.scale.set(1, elong, 1) // local Y -> world -Z (travel axis)
  }
  belt.position.copy(center)
  group.add(belt)
}

// Boxy: a tall rectangular box (uniform cross-section along its length) with a
// variable bevel on its edges and a recessed glowing exhaust aperture on the aft
// face. Taller than wide. The bevel amount varies per-instance via the seeded rng.
function buildNacelleBoxy(group, center, r, len, mat, glowMat, rng) {
  const w = r * 1.2
  const h = r * 2.2

  // Variable bevel: a fraction of the smaller dimension, drawn per-instance
  // so different boxy nacelles on the same ship can have different edge
  // chamfers (0 = sharp box, up to ~30% of the width for a heavily chamfered
  // look).
  const bevelFrac = rng.range(0, 0.3)
  const bevel = w * bevelFrac

  // Rectangle shape in the X-Y plane (width w, height h), centered at origin.
  const shape = new THREE.Shape()
  shape.moveTo(-w / 2, -h / 2)
  shape.lineTo(w / 2, -h / 2)
  shape.lineTo(w / 2, h / 2)
  shape.lineTo(-w / 2, h / 2)
  shape.closePath()

  const boxGeo = new THREE.ExtrudeGeometry(shape, {
    depth: len,
    bevelEnabled: bevel > 0.001,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 1,
  })
  boxGeo.translate(0, 0, -len / 2)

  const box = new THREE.Mesh(boxGeo, mat)
  box.name = 'nacelleBoxyBody'
  box.position.copy(center)
  group.add(box)

  // Fore cap (front, +Z) and aft cap (rear, -Z) — drawn per-instance from the
  // seeded rng so different boxy nacelles on the same ship can have different
  // cap styles. The cap sits on the face plane, centered at (center.x,
  // center.y).
  const foreZ = center.z + len * 0.5 + bevel
  const aftZ = center.z - len * 0.5 - bevel
  const capStyle = rng.pick(['port', 'flat', 'nozzle', 'slit', 'grille', 'chevron', 'dualPort', 'lens', 'blade'])

  // --- Fore cap (+Z face) ---
  switch (capStyle) {
    case 'port': {
      const port = new THREE.Mesh(
        new THREE.CircleGeometry(Math.min(w, h) * 0.35, 12),
        glowMat,
      )
      port.name = 'nacelleBoxyForePort'
      port.position.set(center.x, center.y, foreZ + 0.01)
      group.add(port)
      break
    }
    case 'flat': {
      const plate = new THREE.Mesh(
        new THREE.BoxGeometry(w * 0.6, h * 0.6, r * 0.08),
        mat,
      )
      plate.name = 'nacelleBoxyForePlate'
      plate.position.set(center.x, center.y, foreZ + r * 0.04)
      group.add(plate)
      break
    }
    case 'nozzle': {
      const nozzle = new THREE.Mesh(
        new THREE.CylinderGeometry(w * 0.25, w * 0.38, r * 0.25, 10),
        mat,
      )
      nozzle.name = 'nacelleBoxyForeNozzle'
      nozzle.rotation.x = Math.PI / 2
      nozzle.position.set(center.x, center.y, foreZ + r * 0.12)
      group.add(nozzle)
      break
    }
    case 'slit': {
      const slit = new THREE.Mesh(
        new THREE.BoxGeometry(w * 0.7, h * 0.06, r * 0.04),
        glowMat,
      )
      slit.name = 'nacelleBoxyForeSlit'
      slit.position.set(center.x, center.y, foreZ + 0.02)
      group.add(slit)
      break
    }
    case 'chevron': {
      const armLen = Math.min(w, h) * 0.42
      const armThick = Math.min(w, h) * 0.07
      const armD = r * 0.04
      const angle = 0.5
      for (const sx of [-1, 1]) {
        const arm = new THREE.Mesh(
          new THREE.BoxGeometry(armThick, armLen, armD),
          glowMat,
        )
        arm.name = 'nacelleBoxyForeChevron'
        arm.position.set(
          center.x + sx * Math.sin(angle) * armLen * 0.5,
          center.y + Math.cos(angle) * armLen * 0.5,
          foreZ + 0.02,
        )
        arm.rotation.z = sx * -angle
        group.add(arm)
      }
      break
    }
    case 'dualPort': {
      const portR = Math.min(w, h) * 0.2
      const gap = w * 0.28
      for (const sx of [-1, 1]) {
        const port = new THREE.Mesh(
          new THREE.CircleGeometry(portR, 12),
          glowMat,
        )
        port.name = 'nacelleBoxyForeDualPort'
        port.position.set(center.x + sx * gap, center.y, foreZ + 0.01)
        group.add(port)
      }
      break
    }
    case 'lens': {
      const lens = new THREE.Mesh(
        new THREE.CircleGeometry(Math.min(w, h) * 0.25, 12),
        glowMat,
      )
      lens.name = 'nacelleBoxyForeLens'
      lens.scale.set(0.45, 1.5, 1)
      lens.position.set(center.x, center.y, foreZ + 0.01)
      group.add(lens)
      break
    }
    case 'blade': {
      const bladeW = w * 0.55
      const bladeH = h * 0.72
      const bladeD = r * 0.14
      const blade = new THREE.Mesh(
        new THREE.BoxGeometry(bladeW, bladeH, bladeD),
        mat,
      )
      blade.name = 'nacelleBoxyForeBlade'
      blade.position.set(center.x, center.y, foreZ + bladeD * 0.5)
      group.add(blade)
      const edgeW = bladeW * 0.75
      const edgeH = bladeH * 0.04
      const edge = new THREE.Mesh(
        new THREE.BoxGeometry(edgeW, edgeH, bladeD * 0.3),
        glowMat,
      )
      edge.name = 'nacelleBoxyForeBladeEdge'
      edge.position.set(center.x, center.y, foreZ + bladeD + edgeH * 0.15)
      group.add(edge)
      break
    }
    case 'grille':
    default: {
      const nRow = 3
      const nCol = 2
      const dotR = Math.min(w, h) * 0.06
      const geo = new THREE.CircleGeometry(dotR, 8)
      for (let row = 0; row < nRow; row++) {
        for (let col = 0; col < nCol; col++) {
          const dot = new THREE.Mesh(geo, glowMat)
          dot.name = 'nacelleBoxyForeGrille'
          dot.position.set(
            center.x + (col - 0.5) * w * 0.3,
            center.y + (row - 1) * h * 0.2,
            foreZ + 0.01,
          )
          group.add(dot)
        }
      }
      break
    }
  }

  // --- Aft cap (-Z face) ---
  // Always has a glowing exhaust aperture; the style varies the surrounding
  // hardware.
  const aftCapStyle = rng.pick(['port', 'flared', 'vented', 'ring', 'quad', 'twin', 'slit', 'cross', 'panel'])
  switch (aftCapStyle) {
    case 'port': {
      const port = new THREE.Mesh(
        new THREE.CircleGeometry(Math.min(w, h) * 0.35, 12),
        glowMat,
      )
      port.name = 'nacelleBoxyPort'
      port.rotation.y = Math.PI
      port.position.set(center.x, center.y, aftZ - 0.01)
      group.add(port)
      break
    }
    case 'flared': {
      const flare = new THREE.Mesh(
        new THREE.CylinderGeometry(w * 0.5, w * 0.35, r * 0.2, 8, 1, true),
        mat,
      )
      flare.name = 'nacelleBoxyFlare'
      flare.rotation.x = Math.PI / 2
      flare.position.set(center.x, center.y, aftZ - r * 0.1)
      group.add(flare)
      const disc = new THREE.Mesh(
        new THREE.CircleGeometry(w * 0.48, 12),
        glowMat,
      )
      disc.name = 'nacelleBoxyFlareDisc'
      disc.rotation.y = Math.PI
      disc.position.set(center.x, center.y, aftZ - r * 0.2)
      group.add(disc)
      break
    }
    case 'vented': {
      const cap = new THREE.Mesh(
        new THREE.BoxGeometry(w * 0.95, h * 0.95, r * 0.06),
        mat,
      )
      cap.name = 'nacelleBoxyVentCap'
      cap.position.set(center.x, center.y, aftZ - r * 0.03)
      group.add(cap)
      const nVent = 4
      const ventR = Math.min(w, h) * 0.08
      const ventGeo = new THREE.CircleGeometry(ventR, 8)
      for (let k = 0; k < nVent; k++) {
        const a = (k / nVent) * Math.PI * 2 + Math.PI / 4
        const vent = new THREE.Mesh(ventGeo, glowMat)
        vent.name = 'nacelleBoxyVent'
        vent.rotation.y = Math.PI
        vent.position.set(
          center.x + Math.cos(a) * w * 0.3,
          center.y + Math.sin(a) * h * 0.3,
          aftZ - r * 0.07,
        )
        group.add(vent)
      }
      break
    }
    case 'ring': {
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(Math.min(w, h) * 0.35, Math.min(w, h) * 0.05, 8, 16),
        glowMat,
      )
      ring.name = 'nacelleBoxyRing'
      ring.position.set(center.x, center.y, aftZ - 0.01)
      group.add(ring)
      break
    }
    case 'twin': {
      const portR = Math.min(w, h) * 0.19
      const gap = w * 0.27
      for (const sx of [-1, 1]) {
        const port = new THREE.Mesh(
          new THREE.CircleGeometry(portR, 12),
          glowMat,
        )
        port.name = 'nacelleBoxyAftTwinPort'
        port.rotation.y = Math.PI
        port.position.set(center.x + sx * gap, center.y, aftZ - 0.01)
        group.add(port)
      }
      break
    }
    case 'slit': {
      const slit = new THREE.Mesh(
        new THREE.BoxGeometry(w * 0.07, h * 0.72, r * 0.04),
        glowMat,
      )
      slit.name = 'nacelleBoxyAftSlit'
      slit.position.set(center.x, center.y, aftZ - 0.02)
      group.add(slit)
      break
    }
    case 'cross': {
      const hBar = new THREE.Mesh(
        new THREE.BoxGeometry(w * 0.62, h * 0.07, r * 0.04),
        glowMat,
      )
      hBar.name = 'nacelleBoxyAftCrossH'
      hBar.position.set(center.x, center.y, aftZ - 0.02)
      group.add(hBar)
      const vBar = new THREE.Mesh(
        new THREE.BoxGeometry(w * 0.07, h * 0.62, r * 0.04),
        glowMat,
      )
      vBar.name = 'nacelleBoxyAftCrossV'
      vBar.position.set(center.x, center.y, aftZ - 0.02)
      group.add(vBar)
      break
    }
    case 'panel': {
      const panel = new THREE.Mesh(
        new THREE.BoxGeometry(w * 0.85, h * 0.85, r * 0.04),
        mat,
      )
      panel.name = 'nacelleBoxyAftPanel'
      panel.position.set(center.x, center.y, aftZ - r * 0.02)
      group.add(panel)
      const nRow = 3
      const nCol = 3
      const dotR = Math.min(w, h) * 0.05
      const dotGeo = new THREE.CircleGeometry(dotR, 8)
      for (let row = 0; row < nRow; row++) {
        for (let col = 0; col < nCol; col++) {
          const dot = new THREE.Mesh(dotGeo, glowMat)
          dot.name = 'nacelleBoxyAftPanelDot'
          dot.rotation.y = Math.PI
          dot.position.set(
            center.x + (col - 1) * w * 0.22,
            center.y + (row - 1) * h * 0.22,
            aftZ - r * 0.05,
          )
          group.add(dot)
        }
      }
      break
    }
    case 'quad':
    default: {
      const nPort = 4
      const portR = Math.min(w, h) * 0.12
      const portGeo = new THREE.CircleGeometry(portR, 10)
      for (let k = 0; k < nPort; k++) {
        const a = (k / nPort) * Math.PI * 2
        const port = new THREE.Mesh(portGeo, glowMat)
        port.name = 'nacelleBoxyQuadPort'
        port.rotation.y = Math.PI
        port.position.set(
          center.x + Math.cos(a) * w * 0.25,
          center.y + Math.sin(a) * h * 0.25,
          aftZ - 0.01,
        )
        group.add(port)
      }
      break
    }
  }
}

// Build the nacelle pod body (+ fore nose if hasNose) at podCenter, aligned
// along +Z. `type` selects the body geometry: 'standard' (tapered cylinder +
// domed nose) or 'crystal' (faceted hexagonal prism + pointed caps).
function buildNacellePod(group, type, center, r, len, hasNose, mat, glowMat, glowColor, i, forceMat = false, seed = 0) {
  if (type === 'crystal') {
    // Faceted hexagonal prism (crystal glass) with pointed caps at both ends.
    const crystalGlass = crystalGlassMaterial(glowColor)
    const prismR = r * 0.85
    const prismLen = len * 0.8
    const prism = new THREE.Mesh(new THREE.CylinderGeometry(prismR, prismR, prismLen, 6), crystalGlass)
    prism.name = 'nacelleCrystalPrism'
    prism.rotation.x = Math.PI / 2 // axis -> +Z
    prism.position.copy(center)
    group.add(prism)
    // Pointed caps (same radius/segments as the prism, base flush with the
    // prism end — reads as a facet carved off the crystal).
    const capLen = len * 0.2
    const prismEnd = prismLen / 2
    const noseCap = new THREE.Mesh(new THREE.ConeGeometry(prismR, capLen, 6), crystalGlass)
    noseCap.name = 'nacelleCrystalNose'
    noseCap.rotation.x = Math.PI / 2
    noseCap.position.set(center.x, center.y, center.z + prismEnd + capLen / 2)
    group.add(noseCap)
    const sternCap = new THREE.Mesh(new THREE.ConeGeometry(prismR, capLen, 6), crystalGlass)
    sternCap.name = 'nacelleCrystalStern'
    sternCap.rotation.x = -Math.PI / 2
    sternCap.position.set(center.x, center.y, center.z - prismEnd - capLen / 2)
    group.add(sternCap)
    // Luminous thread down the centre of the crystal prism (the ship's glow
    // colour). A thin cylinder running the full prism length, slightly
    // protruding into the caps so it reads as the crystal's inner core.
    const threadR = prismR * 0.06
    const thread = new THREE.Mesh(
      new THREE.CylinderGeometry(threadR, threadR, prismLen + capLen, 8),
      glowMat
    )
    thread.name = 'nacelleCrystalThread'
    thread.rotation.x = Math.PI / 2 // axis -> +Z
    thread.position.copy(center)
    group.add(thread)
    return
  }

  if (type === 'cluster') {
    buildNacelleCluster(group, center, r, len, mat, glowMat)
    return
  }

  if (type === 'spindle' || type === 'spindleX' || type === 'spindleY') {
    const axis = type === 'spindleX' ? 'x' : type === 'spindleY' ? 'y' : 'z'
    buildNacelleSpindle(group, center, r, len, mat, glowMat, axis)
    return
  }

  if (type === 'boxy') {
    const bevelRng = createRng(seed + i * PAIR_SEED_MULT + 104729)
    buildNacelleBoxy(group, center, r, len, mat, glowMat, bevelRng)
    return
  }

  // Standard: long tapered cylinder + domed fore nose (if hasNose).
  const pod = new THREE.Mesh(new THREE.CylinderGeometry(r * POD_TAPER, r, len, 14), mat)
  pod.name = 'nacellePod'
  pod.rotation.x = Math.PI / 2
  pod.position.copy(center)
  group.add(pod)

  if (hasNose) {
    // Domed forward cap at the pod's fore end (+Z). Alternates mat/glow per
    // instance so a ship's nacelles read as a varied set. Aft pods (embedded
    // in the stern) always use the non-luminous mat for the dome.
    const domeMat = forceMat ? mat : (i % 2 === 0 ? mat : glowMat)
    const dome = new THREE.Mesh(
      new THREE.SphereGeometry(r * POD_TAPER, 14, 10, 0, PI2, 0, Math.PI * 0.5),
      domeMat
    )
    dome.name = 'nacelleDome'
    dome.rotation.x = Math.PI / 2
    dome.position.set(center.x, center.y, center.z + len * 0.5)
    group.add(dome)
  }
}

// Build the nacelle's swept support strut (pylon mount): a strut from the hull
// flank root to the pod, with a flange normal to the hull + a hub at the pod.
function buildNacelleStrut(group, side, surface, sideExtent, cy, z, len, r, mat, cfg) {
  // Strut sweep along +Z: the hull root is offset fore/aft of the pod so the
  // strut slants. Driven by the `strut` config field (forward / straight /
  // aft) so the user's choice is honored.
  const sweep = NACELLE_STRUT_STYLES.includes(cfg.strut) ? cfg.strut : 'straight'
  const sweepZ = (sweep === 'forward' ? -1 : sweep === 'aft' ? 1 : 0) * len * 0.55
  const rootZ = z + sweepZ
  // Root sits on the flank at the ROOT's z (sampled at rootZ) so the flange
  // stays on the hull surface even when the sweep shifts the root fore/aft of
  // the pod (where the tapered hull may have retreated).
  const rootSideExtent = surface.maxSideAt(rootZ)
  // The pod is already outboard of the hull by `reach` (buildNacelle places the
  // pod at hullSideExtent + reach). The strut runs from the hull flank root
  // (on the hull surface, swept fore/aft per-pair) to the POD centre (at
  // `sideExtent`, fixed), so the hub always sits on the pod and the strut
  // visibly connects hull -> pod. The per-pair sweep slants the strut by moving
  // the root fore/aft of the pod, not by tilting the attach off the pod.
  const root = new THREE.Vector3(side * rootSideExtent, 0, rootZ)
  const attach = new THREE.Vector3(side * sideExtent, cy, z)

  const dir = new THREE.Vector3().subVectors(attach, root)
  const d = dir.length() || 1
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir.normalize())
  const strut = new THREE.Mesh(new THREE.BoxGeometry(r * 0.8, r * 0.32, d), mat)
  strut.name = 'nacelleStrut'
  strut.position.copy(root).add(attach).multiplyScalar(0.5)
  strut.quaternion.copy(q)
  group.add(strut)

  // Flange normal to the hull side (outboard X) at the root + dome buffer
  // curving toward the hull surface.
  const flangeNormal = new THREE.Vector3(side, 0, 0)
  const flangeQ = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), flangeNormal)
  const flange = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.5, r * 0.58, r * 0.2, 12), mat)
  flange.name = 'nacelleFlange'
  flange.position.copy(root)
  flange.quaternion.copy(flangeQ)
  group.add(flange)

  const flangeDome = new THREE.Mesh(
    new THREE.SphereGeometry(r * 0.46, 10, 5, 0, PI2, Math.PI * 0.5, Math.PI * 0.5),
    mat,
  )
  flangeDome.name = 'nacelleFlangeDome'
  flangeDome.position.copy(root).addScaledVector(flangeNormal, -r * 0.1)
  flangeDome.quaternion.copy(flangeQ)
  group.add(flangeDome)

  const hub = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.4, r * 0.4, r * 0.16, 12), mat)
  hub.name = 'nacelleHub'
  hub.position.copy(attach)
  hub.quaternion.copy(q)
  group.add(hub)
}

// Weapons: turret/cannon/railgun hardpoints on the upper girdle ring. The
// MOUNT stays on the hull surface (placed around the ring by `angle`); the
// BARREL always points along the axis of travel (+Z, the ship's forward), NOT
// outward-and-diagonal. `count` is spread around the ring; each instance is one
// weapon.
//
// A family of three silhouettes, each a multi-part group (hull `mat` + an
// optional glowing accent). The barrel is a cylinder whose axis is rotated to
// +Z via `rotation.x = PI/2` (local +Y -> world +Z, so its forward direction is
// exactly (0,0,1)); the barrel's centre is placed at the mount + a +Z offset so
// it extends forward from the mount.
//
// Not instanced (was): the multi-part, multi-style, multi-material families do
// not batch into InstancedMesh the way the old single mount + barrel did, and
// the +Z-alignment correctness + per-style distinctness matter more than the
// draw-call win (see MODULE_SPECS).
function buildWeapon(rng, ctx) {
  const { hull, fore, bottom, surface, color, accent } = ctx
  const cfg = ctx.params.weapons
  let position = WEAPON_POSITIONS.includes(cfg.position) ? cfg.position : 'top'
  // Weapons get their OWN material, derived from the palette's ACCENT colour
  // (palette[2] passed in as `accent`) — the saturated, identity colour of each
  // aesthetic. The base colour (palette[0]) is deliberately desaturated, so
  // deriving the weapon tone from it produces a neutral grey that loses the
  // ship's colour identity. The accent is the colourful "pop" of the palette
  // (blue for hardpoint, purple for gothic, green for biopunk, orange for
  // blocky, etc.), so darkening it gives a distinct gun-emplacment tone that
  // clearly belongs to the ship's design language.
  //
  // This is a fresh MeshStandardMaterial — NOT a clone of the shared hull mat
  // — so it can never be affected by (or affect) the hull material's state.
  //
  // The accent is darkened by reducing lightness (-0.25) and keeping its
  // saturation, so the weapons read as a darker, richer version of the ship's
  // accent colour. Metalness is moderate (0.35): the scene has no environment
  // map, so a highly metallic surface would reflect nothing and render black.
  const accentHex = accent ?? color ?? DEFAULT_PALETTE[1]
  const weaponBaseColor = new THREE.Color(accentHex)
  const weaponMat = new THREE.MeshStandardMaterial({
    color: weaponBaseColor,
    metalness: 0.35,
    roughness: 0.5,
  })
  // Chin and nose mounts are tight, single-point zones (under-nose / the very
  // tip), so a high count degenerates into overlapping guns. Cap those at 2.
  // Disc hulls have a thin keel edge (not a broad flat bottom), so multiple
  // belly weapons read as cluttered — cap belly at 1 for disc archetypes.
  // Top/belly on other archetypes spread along a line and tolerate the full count.
  const isDisc = ctx.hull?.archetype === 'disc'
  const maxForPos =
    position === 'chin' || position === 'nose' ? 2
    : position === 'belly' && isDisc ? 1
    : 8
  const n = Math.min(cfg.count || 3, maxForPos)
  const s = cfg.size ?? 1
  const i = ctx.i
  const t = ctx.t
  // `nose` mounts at the very tip of the hull (a fixed fore position) rather than
  // spreading fore/aft with `t` — the nose is a single point, not a line.
  // `belly` on a disc: the disc's belly is a single point at the center (z=0),
  // not a line along the length. Force z=0 so the weapon mounts at the disc's
  // centre rather than 40% toward the nose.
  const isDiscBelly = position === 'belly' && isDisc
  const isTwin = hull.archetype === 'twin'
  // Twin hull constraints:
  //   - Single nose / chin mounts are forbidden → reposition to top / bottom
  //     (centre of the crossbeam).
  //   - Single top / bottom → centre of the crossbeam's upper / lower surface.
  //   - Paired top → tube tops (Y along +Y), paired bottom → tube bottoms
  //     (Y along -Y).
  if (isTwin) {
    if (position === 'nose' && n === 1) position = 'top'
    else if (position === 'chin' && n === 1) position = 'belly'
  }
  const z = position === 'nose' ? fore.z * 0.94
    : isDiscBelly || (isTwin && position === 'belly') ? 0
    : lerp(0, fore.z, t * 0.8)
  // Halved from 0.6 -> 0.3 so weapons read as compact gun emplacements, not
  // bulky blocks. The len factor is halved proportionally (0.55 -> 0.275).
  const R = Math.min(hull.beam, hull.height) * 0.3 * s
  const len = Math.min(hull.beam, hull.height) * 0.275 * s

  // `dirY` flips the weapon's vertical orientation: +1 for top/nose (hull below,
  // features face up), -1 for chin/belly (hull above, features face down).
  const dirY = (position === 'chin' || position === 'belly') ? -1 : 1

  let mountX
  let mountY
  let barrelY
  // Outward surface normal at the mount point, in the X-Y plane (Z-free). Used
  // to rotate top/belly weapons so their local +Y (up) is normal to the hull.
  let surfaceNormal = null
  if (position === 'nose') {
    // Nose: a row of weapons across the very tip (fixed z). Centred on the
    // centreline and spread in X so each instance is distinct; flagged
    // isCentreline below so the mirror does not double them.
    const topExt = surface.surfaceAt('top', z)
    mountX = (ctx.i - (ctx.n - 1) / 2) * R * 0.7
    mountY = topExt * 0.55
    barrelY = mountY + dirY * R * 0.2
  } else if (position === 'chin') {
    // Chin / forward-bottom: mounted under the nose, on the hull's lower-forward
    // surface. `top` is a single instance (its own mirror); `side` pairs port/stbd.
    const side = n > 1 ? (i % 2 === 0 ? -1 : 1) : 0
    const sideExt = surface.surfaceAt('side', z)
    const bottomExt = surface.surfaceAt('bottom', z)
    // Aim direction: the heuristic chin spot (outboard + below). Project it onto
    // the hull's ACTUAL surface via the origin-ray sector query — seating at the
    // raw heuristic point lands the mount INSIDE the hull volume on many
    // cross-sections (measured: hex/disc/insect chins 100% buried). The embed
    // pulls the seat point slightly inward so the housing sits flush.
    const aimX = side * Math.min(R * 0.8, sideExt * 0.4)
    const aimY = bottomExt * 0.55
    const theta = Math.atan2(aimY, aimX)
    const rSurf = surface.surfaceRadiusAt(theta, z)
    const k = 1 - WEAPON_EMBED * 0.5
    mountX = Math.cos(theta) * rSurf * k
    mountY = Math.sin(theta) * rSurf * k
    barrelY = mountY + dirY * R * 0.2
  } else if (position === 'belly') {
    if (isTwin) {
      // Twin belly: single → centre of the crossbeam's lower surface; paired →
      // tube bottoms (Y along -Y). The tube surface height at this Z is the
      // overall envelope bottom scaled by the tube height fraction, so the
      // mount follows the hull's taper.
      const tubeOffset = hull.beam * TWIN_TUBE_OFFSET
      // Query the actual geometry for the tube bottom at this Z (the bins
      // capture the tube vertices, so minY is the tube's lower surface, not
      // the crossbeam). Falls back to the anchor if no geometry is available.
      const tubeBottom = surface.tubeSurfaceAt('bottom', z)
      const crossbeamBottom = -(hull.height * TWIN_CROSSBEAM_H) / 2
      if (n === 1) {
        mountX = 0
        mountY = crossbeamBottom - R * WEAPON_EMBED
      } else {
        mountX = (i % 2 === 0 ? -1 : 1) * tubeOffset
        mountY = tubeBottom - R * WEAPON_EMBED
      }
      barrelY = mountY + dirY * R * 0.2
      surfaceNormal = new THREE.Vector3(0, 1, 0)
    } else {
      // Belly / ventral: a line of weapons down the keel (bottom surface),
      // spread fore/aft along the lower hull.
      const bottomExt = surface.surfaceAt('bottom', z)
      const keelY = bottom?.y ?? -hull.height * 0.5
      mountX = 0
      mountY = Math.min(bottomExt, keelY) - R * WEAPON_EMBED
      barrelY = mountY + dirY * R * 0.2
      surfaceNormal = new THREE.Vector3(0, 1, 0)
    }
  } else {
    // Top (default): the classic upper girdle ring, spread around the deck.
    if (isTwin) {
      // Twin top: single → centre of the crossbeam's upper surface; paired →
      // tube tops (Y along +Y). The tube surface height at this Z is the
      // overall envelope top scaled by the tube height fraction, so the
      // mount follows the hull's taper.
      const tubeOffset = hull.beam * TWIN_TUBE_OFFSET
      // Query the actual geometry for the tube top at this Z (the bins capture
      // the tube vertices, so maxY is the tube's upper surface, not the
      // crossbeam). Falls back to the anchor if no geometry is available.
      const tubeTop = surface.tubeSurfaceAt('top', z)
      const crossbeamTop = (hull.height * TWIN_CROSSBEAM_H) / 2
      if (n === 1) {
        mountX = 0
        mountY = crossbeamTop + R * WEAPON_EMBED
      } else {
        mountX = (i % 2 === 0 ? -1 : 1) * tubeOffset
        mountY = tubeTop + R * WEAPON_EMBED
      }
      barrelY = mountY + dirY * R * 0.25
      // Y axis along +Y (no rotation needed — the weapon is already built with
      // its up-axis along +Y).
      surfaceNormal = new THREE.Vector3(0, 1, 0)
    } else {
      // Top: weapons mounted on the hull's TOP surface, spread across the
      // beam (port to starboard) at the deck height. A single weapon sits at
      // the centreline top; multiple spread in X. Each seats on the actual
      // surface at the top, embedded slightly inward so the housing sits flush
      // on (or just inside) the deck rather than floating above it.
      const topY = surface.surfaceAt('top', z)
      const embed = R * WEAPON_EMBED
      // Spread in X: a single weapon at the centreline (x=0); multiple weapons
      // spread across the beam from port to starboard. The spread is a fraction
      // of the beam so weapons stay on the deck (not at the extreme flanks).
      const spread = n === 1 ? 0 : (i / (n - 1) - 0.5) * (hull.beam * 0.7)
      mountX = spread
      mountY = topY - embed
      barrelY = mountY + dirY * R * 0.25
      // Outward normal: straight up (+Y) for the top surface. On a curved hull
      // the true normal at an off-centre mount point tilts slightly, but for a
      // top mount the +Y normal keeps the housing upright and the barrel
      // pointing forward, which reads correctly at a glance.
      surfaceNormal = new THREE.Vector3(0, 1, 0)
    }
  }

  // MODULAR COMPOSITION: every weapon rolls a fresh open assortment from the
  // rng (any mount, 1-3 barrels, any barrel family, any thickness/length, any
  // tip). Each weapon is: a MOUNT (housing, sized to enclose the barrels), 1-3
  // IDENTICAL BARRELS (the barrel spec is rolled once per weapon and shared by
  // every barrel, so a multi-barrel weapon reads as a uniform gun mount), and
  // the SAME TIP on every barrel.
  const preset = rollWeaponSpec(rng)
  // Barrel count within the preset's range (1-3).
  const barrelCount = Math.round(lerp(preset.count[0], preset.count[1], rng.next()))
  // The tip, resolved AFTER the barrel count so a dish-like reflector (which
  // doesn't read on a multi-barrel mount) can be re-rolled to another tip when
  // there's more than one barrel. The re-roll draws from the rng, so it stays
  // deterministic in the seed.
  let tip = TIP_STYLES.includes(preset.tip) ? preset.tip : 'none'
  if (barrelCount > 1 && SINGLE_BARREL_TIPS.has(tip)) {
    const allowed = TIP_STYLES.filter((t) => !SINGLE_BARREL_TIPS.has(t))
    tip = allowed[Math.floor(rng.next() * allowed.length)]
  }
  // Round-only tips (the brake's double-frustum) don't fit a rectangular barrel
  // cross-section (rail/boxed): re-roll to another tip in that case.
  if (RECT_BARRELS.has(preset.barrel) && ROUND_ONLY_TIPS.has(tip)) {
    const allowed = TIP_STYLES.filter((t) => !ROUND_ONLY_TIPS.has(t))
    tip = allowed[Math.floor(rng.next() * allowed.length)]
  }
  const glowMat = tipGlowMat(tip, ctx.glowMat)
  // ONE shared barrel spec per weapon (rolled once from the rng): every barrel
  // on this weapon has the same thickness and length, so the mount reads as a
  // uniform set of identical guns rather than a mixed assortment. Thickness is
  // biased toward the narrow end (see THICKNESS_NARROW_BIAS) so most weapons
  // get thin barrels.
  const barrelThickness = biasedThickness(preset.thickness[0], preset.thickness[1], rng.next())
  // Length can roll down to near-zero (a recessed beam emitter, where the barrel
  // is flush with the mount and only the tip glows). A small floor keeps the
  // cylinder geometry from being exactly zero-height (degenerate) while still
  // reading as recessed.
  const barrelLengthMult = Math.max(lerp(preset.length[0], preset.length[1], rng.next()), BARREL_MIN_LENGTH_FRAC)
  const maxBarrelRadius = R * barrelThickness

  const g = new THREE.Group()
  g.name = `weapon:${preset.mount}`
  // 1. The mount (housing), sized to enclose the barrels so the breech sits
  //    fully inside. The mount's meshes are at absolute coords (the group origin
  //    is the hull origin).
  const mount = buildMount(preset.mount, weaponMat, { R, mountX, mountY, z, dirY, surface }, maxBarrelRadius)
  g.add(mount)
  // 2. The barrels, spread in X around the mount's centreline, all identical
  //    (same thickness/length). The breech of each starts at z + R*0.2 (forward
  //    of the mount) and the axis points +Z (the travel direction).
  const barrelSpread = R * 0.18
  const barrelZ = z + R * 0.2
  const br = R * barrelThickness
  const bl = len * barrelLengthMult
  for (let k = 0; k < barrelCount; k++) {
    const bx = barrelCount === 1 ? mountX : mountX + (k - (barrelCount - 1) / 2) * barrelSpread
    const barrel = buildBarrel(preset.barrel, weaponMat, { R, x: bx, y: barrelY, z: barrelZ, br, bl, nameSuffix: barrelCount > 1 ? String(k) : '' })
    g.add(barrel)
  }
  // 3. The tip (muzzle accent), placed on EVERY barrel so the whole weapon
  //    shares one uniform muzzle finish (not just the frontmost barrel).
  if (tip !== 'none') {
    for (let k = 0; k < barrelCount; k++) {
      const px = barrelCount === 1 ? mountX : mountX + (k - (barrelCount - 1) / 2) * barrelSpread
      const tipGroup = buildTip(tip, weaponMat, glowMat, { R, x: px, y: barrelY, z: barrelZ, br, bl, dirY })
      g.add(tipGroup)
    }
  }
  // Top and belly weapons: rotate the whole group about Z so its local +Y
  // (the "up" axis the geometry is built around) aligns with the outward hull
  // normal at the mount point. This keeps the housing's up-axis normal to the
  // deck/keel on curved sections, while the +Z barrel keeps its travel
  // direction (rotation is about Z, so it is untouched).
  if (surfaceNormal) {
    const pivot = new THREE.Vector3(mountX, mountY, z)
    g.position.copy(pivot)
    // Rotate so the weapon's local +Y maps to the outward surface normal. The
    // weapon's base (contact plate) is on the -normal side (toward the hull) and
    // the barrel on the +normal side (away), which is the correct orientation.
    // We need the SIGNED angle from up (0,1) to the normal — `angleTo` returns
    // only the magnitude, which rotates the wrong way for normals past 90°.
    const up = new THREE.Vector3(0, 1, 0)
    const theta = Math.atan2(
      up.x * surfaceNormal.y - up.y * surfaceNormal.x, // cross (z-component)
      up.x * surfaceNormal.x + up.y * surfaceNormal.y, // dot
    )
    g.rotateOnWorldAxis(new THREE.Vector3(0, 0, 1), theta)
    g.position.sub(pivot)
  }

  // `nose` (centred X row at a fixed z), `belly` (keel line, x=0), and `chin`
  // at count=1 (x=0) are centreline placements; exclude them from the
  // port/stbd mirror so they aren't doubled onto themselves.
  if (position === 'nose' || position === 'belly' || (position === 'chin' && mountX === 0)) g.userData.isCentreline = true
  return g
}

// --- modular weapon builders -------------------------------------------------
// The weapon is composed from three part families: a MOUNT (housing), one or
// more BARRELS (the gun tubes), and a TIP (muzzle accent). Each dispatcher
// resolves the style name to its concrete builder. All builders are pure in
// (style, mat, geometry params) — no Math.random (the variation comes from the
// seeded rng in buildWeapon, which picks the style/thickness/length).

// MOUNT: the housing/blister the barrels emerge from. `br` is the thickest
// barrel radius in the weapon; the housing is sized to enclose it so the breech
// sits fully inside. Returns a THREE.Group with meshes at absolute coords.
// Exported (additive) so the wings layer can compose wing-local weapon groups
// from the same part families (buildWeapon itself is NOT restructured).
export function buildMount(style, mat, base, br) {
  const { R, mountX, mountY, z, dirY, surface } = base
  switch (style) {
    case 'hex': return buildMountHex(mat, { R, mountX, mountY, z, dirY, surface }, br)
    case 'boxy': return buildMountBoxy(mat, { R, mountX, mountY, z, dirY }, br)
    case 'faceted': return buildMountFaceted(mat, { R, mountX, mountY, z, dirY }, br)
    case 'angular': return buildMountAngular(mat, { R, mountX, mountY, z, dirY }, br)
    case 'low': return buildMountLow(mat, { R, mountX, mountY, z, dirY, surface }, br)
    case 'dome':
    default: return buildMountDome(mat, { R, mountX, mountY, z, dirY }, br)
  }
}

// BARREL: a gun tube along +Z. The breech (rear) is at (x, y, z); the barrel
// extends forward (+Z) by `bl` with radius `br`. Returns a THREE.Group.
// Exported (additive) for the wings layer's wing-local weapon groups.
export function buildBarrel(style, mat, { x, y, z, br, bl, nameSuffix = '' }) {
  switch (style) {
    case 'lance': return buildBarrelLance(mat, { x, y, z, br, bl, nameSuffix })
    case 'fat': return buildBarrelFat(mat, { x, y, z, br, bl, nameSuffix })
    case 'tapered': return buildBarrelTapered(mat, { x, y, z, br, bl, nameSuffix })
    case 'rail': return buildBarrelRail(mat, { x, y, z, br, bl, nameSuffix })
    case 'boxed': return buildBarrelBoxed(mat, { x, y, z, br, bl, nameSuffix })
    case 'standard':
    default: return buildBarrelStandard(mat, { x, y, z, br, bl, nameSuffix })
  }
}

// TIP: the muzzle-end accent. Most are placed at the front of the barrel (the
// muzzle, z + bl); the 'rail' tip runs the full length of the barrel instead, so
// it also receives the breech Z and the barrel length. `dirY` (+1/-1) is the
// "away from the hull" direction, used by the rail tip to pick its side.
// Returns a THREE.Group. Exported (additive) for the wings layer.
export function buildTip(style, mat, glowMat, { R, x, y, z, br, bl, dirY = 1 }) {
  const muzzleZ = z + bl
  switch (style) {
    case 'glow': return buildTipGlow(glowMat, { x, y, z: muzzleZ, R, br })
    case 'dish': return buildTipDish(glowMat, { x, y, z: muzzleZ, R, br })
    case 'brake': return buildTipBrake(mat, { x, y, z: muzzleZ, R, br })
    case 'suppressor': return buildTipSuppressor(glowMat, { x, y, z: muzzleZ, R, br })
    case 'ring': return buildTipRing(glowMat, { x, y, z: muzzleZ, R, br })
    case 'rail': return buildTipRail(glowMat, { x, y, z, bl, br, dirY })
    case 'reflector': return buildTipReflector(glowMat, { x, y, z: muzzleZ, R, br })
    case 'none':
    default: return buildTipNone(mat, { x, y, z: muzzleZ, R, br })
  }
}

// --- mount builders (the housing/blister) ------------------------------------
// Each is built tall enough (by `br`, the thickest barrel radius) that the
// barrel's breech sits fully inside the housing. The base (contact plate) is
// anchored at (mountX, mountY, z); the housing grows in the +dirY direction.

// Dome: a rounded mat turret dome on a mount ring (the classic turret housing).
function buildMountDome(mat, base, br) {
  const { R, mountX, mountY, z, dirY } = base
  const group = new THREE.Group()
  group.name = 'weaponMount:dome'
  addContactPlate(group, mat, mountX, mountY, z, R, dirY)
  const mount = new THREE.Mesh(new THREE.CylinderGeometry(R * 0.42, R * 0.52, R * 0.32 + br, 16), mat)
  mount.name = 'weaponMountRing'
  mount.position.set(mountX, mountY + dirY * br / 2, z)
  group.add(mount)
  // Dome cap (equator at its centre, extending up to centre + radius): growing
  // the radius by br raises the top by br with the base anchored.
  const dome = new THREE.Mesh(new THREE.SphereGeometry(R * 0.36 + br, 16, 10, 0, PI2, 0, Math.PI * 0.55), mat)
  dome.name = 'weaponMountDomeCap'
  dome.position.set(mountX, mountY + dirY * R * 0.14, z)
  if (dirY === -1) dome.rotation.z = Math.PI
  group.add(dome)
  return group
}

// Hex: a hexagonal mat gunhouse (6-sided cylinder), the workhorse mount for
// multi-barrel and cannon weapons. Made taller by br so the breech is enclosed.
function buildMountHex(mat, base, br) {
  const { R, mountX, mountY, z, dirY, surface } = base
  const group = new THREE.Group()
  group.name = 'weaponMount:hex'
  addContactPlate(group, mat, mountX, mountY, z, R, dirY)
  const house = new THREE.Mesh(new THREE.CylinderGeometry(R * 0.38, R * 0.46, R * 0.44 + br, 6), mat)
  house.name = 'weaponMountHexHouse'
  house.position.set(mountX, mountY + dirY * (R * 0.06 + br / 2), z)
  group.add(house)
  addAftArm(group, mat, mountX, mountY, z, R, dirY, surface)
  return group
}

// Boxy: an angular, blocky mat gunhouse with a cheek guard.
function buildMountBoxy(mat, base, br) {
  const { R, mountX, mountY, z, dirY } = base
  const group = new THREE.Group()
  group.name = 'weaponMount:boxy'
  addContactPlate(group, mat, mountX, mountY, z, R, dirY)
  const house = new THREE.Mesh(new THREE.BoxGeometry(R * 0.62, R * 0.52 + br, R * 0.72), mat)
  house.name = 'weaponMountBoxyHouse'
  house.position.set(mountX, mountY + dirY * (R * 0.06 + br / 2), z)
  group.add(house)
  const cheek = new THREE.Mesh(new THREE.BoxGeometry(R * 0.4, R * 0.16, R * 0.45), mat)
  cheek.name = 'weaponMountBoxyCheek'
  cheek.position.set(mountX, mountY + dirY * (R * 0.3 + br / 2), z + R * 0.22)
  group.add(cheek)
  return group
}

// Faceted: a rounded, faceted (icosahedron) mat blister.
function buildMountFaceted(mat, base, br) {
  const { R, mountX, mountY, z, dirY } = base
  const group = new THREE.Group()
  group.name = 'weaponMount:faceted'
  addContactPlate(group, mat, mountX, mountY, z, R, dirY)
  // Y-scale grows by br/r so the top rises by br; the centre shifts up by br/2
  // to keep the base anchored.
  const dome = new THREE.Mesh(new THREE.IcosahedronGeometry(R * 0.42, 1), mat)
  dome.name = 'weaponMountFacetedHouse'
  dome.scale.set(1, 0.72 + br / (R * 0.42), 1.1)
  dome.position.set(mountX, mountY + dirY * (R * 0.12 + br / 2), z)
  group.add(dome)
  return group
}

// Angular: a chamfered hexagonal mat housing (6-sided cylinder, X-rotated) with
// a flat deck plate.
function buildMountAngular(mat, base, br) {
  const { R, mountX, mountY, z, dirY } = base
  const group = new THREE.Group()
  group.name = 'weaponMount:angular'
  addContactPlate(group, mat, mountX, mountY, z, R, dirY)
  const wedge = new THREE.Mesh(new THREE.CylinderGeometry(R * 0.38, R * 0.48, R * 0.55 + br, 6, 1), mat)
  wedge.name = 'weaponMountAngularHouse'
  wedge.rotation.x = Math.PI / 2
  wedge.position.set(mountX, mountY + dirY * (R * 0.08 + br / 2), z)
  group.add(wedge)
  const deck = new THREE.Mesh(new THREE.BoxGeometry(R * 0.4, R * 0.1, R * 0.45), mat)
  deck.name = 'weaponMountAngularDeck'
  deck.position.set(mountX, mountY + dirY * (R * 0.28 + br), z + R * 0.05)
  group.add(deck)
  return group
}

// Low: a sleek low hexagonal profile (the railgun housing).
function buildMountLow(mat, base, br) {
  const { R, mountX, mountY, z, dirY, surface } = base
  const group = new THREE.Group()
  group.name = 'weaponMount:low'
  addContactPlate(group, mat, mountX, mountY, z, R, dirY)
  const profile = new THREE.Mesh(new THREE.CylinderGeometry(R * 0.24, R * 0.3, R * 0.36 + br, 6), mat)
  profile.name = 'weaponMountLowProfile'
  profile.position.set(mountX, mountY + dirY * (R * 0.04 + br / 2), z)
  group.add(profile)
  addAftArm(group, mat, mountX, mountY, z, R, dirY, surface)
  return group
}

// --- barrel builders (the gun tubes along +Z) --------------------------------
// Each is a multi-part mat barrel: the breech (rear) is at (x, y, z) and the
// tube extends forward (+Z) by `bl` with radius `br`. `nameSuffix` disambiguates
// multi-barrel weapons.

// Standard: a smooth mat cylinder with ring bands + a muzzle step.
function buildBarrelStandard(mat, { x, y, z, br, bl, nameSuffix }) {
  const group = new THREE.Group()
  group.name = `weaponBarrel:standard${nameSuffix}`
  addBarrel(group, mat, x, y, z, br, bl, `weaponBarrel${nameSuffix}`)
  addBarrelBands(group, mat, x, y, z, br, bl, 2)
  addMuzzleStep(group, mat, x, y, z + bl, br)
  return group
}

// Lance: a very thin, long barrel (the classic "lance") with extra bands.
function buildBarrelLance(mat, { x, y, z, br, bl, nameSuffix }) {
  const group = new THREE.Group()
  group.name = `weaponBarrel:lance${nameSuffix}`
  addBarrel(group, mat, x, y, z, br, bl, `weaponLanceBarrel${nameSuffix}`)
  addBarrelBands(group, mat, x, y, z, br, bl, 3)
  addMuzzleStep(group, mat, x, y, z + bl, br)
  return group
}

// Fat: a thick, stocky barrel with a wider muzzle step.
function buildBarrelFat(mat, { x, y, z, br, bl, nameSuffix }) {
  const group = new THREE.Group()
  group.name = `weaponBarrel:fat${nameSuffix}`
  addBarrel(group, mat, x, y, z, br, bl, `weaponFatBarrel${nameSuffix}`)
  addBarrelBands(group, mat, x, y, z, br, bl, 2)
  addMuzzleStep(group, mat, x, y, z + bl, br)
  return group
}

// Tapered: a cone that narrows from the breech (wide) to the muzzle (narrow).
function buildBarrelTapered(mat, { x, y, z, br, bl, nameSuffix }) {
  const group = new THREE.Group()
  group.name = `weaponBarrel:tapered${nameSuffix}`
  const barrel = new THREE.Mesh(new THREE.CylinderGeometry(br * 0.5, br, bl, 16), mat)
  barrel.name = `weaponTaperedBarrel${nameSuffix}`
  barrel.rotation.x = Math.PI / 2
  barrel.position.set(x, y, z + bl * 0.5)
  group.add(barrel)
  addBarrelBands(group, mat, x, y, z, br, bl, 2)
  return group
}

// Rail: a boxy rail (box) with a glowing-free mat channel groove, for the
// railgun look. The barrel is a flat box rather than a round tube.
function buildBarrelRail(mat, { x, y, z, br, bl, nameSuffix }) {
  const group = new THREE.Group()
  group.name = `weaponBarrel:rail${nameSuffix}`
  const rail = new THREE.Mesh(new THREE.BoxGeometry(br * 2, br * 2.8, bl), mat)
  rail.name = `weaponRailTube${nameSuffix}`
  rail.position.set(x, y, z + bl * 0.5)
  group.add(rail)
  addBarrelBands(group, mat, x, y, z, br * 0.5, bl, 2)
  addMuzzleStep(group, mat, x, y, z + bl, br * 0.5)
  return group
}

// Boxed: a boxy, angular barrel (a stretched box) for a hard-edged look.
function buildBarrelBoxed(mat, { x, y, z, br, bl, nameSuffix }) {
  const group = new THREE.Group()
  group.name = `weaponBarrel:boxed${nameSuffix}`
  const tube = new THREE.Mesh(new THREE.BoxGeometry(br * 1.8, br * 1.8, bl), mat)
  tube.name = `weaponBoxedTube${nameSuffix}`
  tube.position.set(x, y, z + bl * 0.5)
  group.add(tube)
  addMuzzleStep(group, mat, x, y, z + bl, br * 0.9)
  return group
}

// --- tip builders (the muzzle-end accent) ------------------------------------
// Each is placed at the barrel's muzzle (x, y, z + bl). Mat-only tips use `mat`;
// glowing tips use `glowMat` (the ship's single emissive accent).

// None: a plain mat muzzle step (no glow) — the default muzzle finish.
function buildTipNone(mat, { x, y, z, br }) {
  const group = new THREE.Group()
  group.name = 'weaponTip:none'
  addMuzzleStep(group, mat, x, y, z, br)
  return group
}

// Glow: a bright emissive cone at the muzzle (a "charged" tip).
function buildTipGlow(glowMat, { x, y, z, R, br }) {
  const group = new THREE.Group()
  group.name = 'weaponTip:glow'
  const tip = new THREE.Mesh(new THREE.ConeGeometry(br * 1.1, R * 0.2, 12), glowMat)
  tip.name = 'weaponGlowTip'
  tip.rotation.x = Math.PI / 2
  tip.position.set(x, y, z + R * 0.1)
  group.add(tip)
  return group
}

// Dish: a parabolic energy dish (concave toward +Z) with a feed node at focus.
function buildTipDish(glowMat, { x, y, z, R }) {
  const group = new THREE.Group()
  group.name = 'weaponTip:dish'
  // The dish is a sphere cap seen from the concave side: the shared glowMat is
  // single-sided (backfaces culled), so the inner face of the cap would be
  // invisible. Clone it double-sided for this mesh only (don't mutate the ship's
  // shared glow material).
  const dishMat = glowMat.clone()
  dishMat.side = THREE.DoubleSide
  const dish = new THREE.Mesh(new THREE.SphereGeometry(R * 0.18, 16, 10, 0, PI2, 0, Math.PI * 0.42), dishMat)
  dish.name = 'weaponDish'
  dish.rotation.x = -Math.PI / 2
  dish.position.set(x, y, z + R * 0.08)
  group.add(dish)
  const feed = new THREE.Mesh(new THREE.SphereGeometry(R * 0.05, 8, 6), glowMat)
  feed.name = 'weaponDishFeed'
  feed.position.set(x, y, z + R * 0.14)
  group.add(feed)
  return group
}

// Brake (muzzle break): two cone frustums stuck together on their LARGE faces,
// forming a double-frustum (stretched bicone) whose shared axis runs along the
// barrel centerline (+Z). The wide "waist" sits at the join; each frustum tapers
// to a mouth whose diameter MATCHES the barrel's diameter (rSmall = br) toward
// the breech (-Z) and the muzzle (+Z). Mat-only (no glow). Forbidden on barrels
// with a rectangular cross-section (rail/boxed) — see the composer.
function buildTipBrake(mat, { x, y, z, R, br }) {
  const group = new THREE.Group()
  group.name = 'weaponTip:brake'
  // Each frustum: large radius at the join (rBig), small radius at the mouth
  // (rSmall = br, so the mouth diameter = the barrel diameter), length `fh`.
  // The two are joined base-to-base at z + R*0.12. `fh` is long so the double-
  // frustum reads as a substantial muzzle break.
  const rBig = br * 1.5
  const rSmall = br
  const fh = R * 0.28
  const joinZ = z + R * 0.12
  // Frustum toward the breech (-Z): large face at joinZ, tapering to -Z.
  // CylinderGeometry(rTop, rBottom) with axis along Y; rotate so +Y (top) -> -Z.
  const back = new THREE.Mesh(new THREE.CylinderGeometry(rSmall, rBig, fh, 12), mat)
  back.name = 'weaponBrakeBack'
  back.rotation.x = -Math.PI / 2 // +Y -> -Z (top faces the breech)
  back.position.set(x, y, joinZ - fh * 0.5)
  group.add(back)
  // Frustum toward the muzzle (+Z): large face at joinZ, tapering to +Z.
  const front = new THREE.Mesh(new THREE.CylinderGeometry(rSmall, rBig, fh, 12), mat)
  front.name = 'weaponBrakeFront'
  front.rotation.x = Math.PI / 2 // +Y -> +Z (top faces the muzzle)
  front.position.set(x, y, joinZ + fh * 0.5)
  group.add(front)
  return group
}

// Suppressor: a long glowing suppressor shroud at the muzzle.
function buildTipSuppressor(glowMat, { x, y, z, R, br }) {
  const group = new THREE.Group()
  group.name = 'weaponTip:suppressor'
  const sup = new THREE.Mesh(new THREE.CylinderGeometry(br * 1.3, br * 1.3, R * 0.3, 12), glowMat)
  sup.name = 'weaponSuppressor'
  sup.rotation.x = Math.PI / 2
  sup.position.set(x, y, z + R * 0.15)
  group.add(sup)
  return group
}

// Ring: a glowing torus ring at the muzzle (a muzzle-flash accent).
function buildTipRing(glowMat, { x, y, z, R, br }) {
  const group = new THREE.Group()
  group.name = 'weaponTip:ring'
  const ring = new THREE.Mesh(new THREE.TorusGeometry(br * 1.2, br * 0.3, 8, 16), glowMat)
  ring.name = 'weaponMuzzleRing'
  ring.position.set(x, y, z + R * 0.06)
  group.add(ring)
  return group
}

// Rail: a glowing energy rail (the classic railgun channel) running the full
// length of the barrel, on the side facing AWAY from the hull (+dirY). It's a
// thin box strip slightly proud of the barrel's outer surface, so it reads as a
// luminous rail the shot travels down. `z` is the breech; the strip spans z..z+bl.
function buildTipRail(glowMat, { x, y, z, bl, br, dirY }) {
  const group = new THREE.Group()
  group.name = 'weaponTip:rail'
  // Sits just outside the barrel radius on the +dirY (away-from-hull) face.
  const railW = br * 0.5
  const railH = br * 0.28
  const rail = new THREE.Mesh(new THREE.BoxGeometry(railW, railH, bl), glowMat)
  rail.name = 'weaponRailChannel'
  rail.position.set(x, y + dirY * (br + railH * 0.5), z + bl * 0.5)
  group.add(rail)
  return group
}

// Reflector: a dish-like emitter using a HALF-CYLINDER reflector (concave
// toward +Z) rather than the sphere-cap dish. The half-cylinder's flat face is
// cut along the barrel axis; the curved face is the reflecting surface. Double-
// sided so the concave inner face is visible (the shared glowMat is single-sided).
function buildTipReflector(glowMat, { x, y, z, R }) {
  const group = new THREE.Group()
  group.name = 'weaponTip:reflector'
  const reflectorMat = glowMat.clone()
  reflectorMat.side = THREE.DoubleSide
  // Half-cylinder: a cylinder with thetaLength = PI (a semicircular cross-
  // section). Its axis (the cylinder height) stays aligned with the weapon's
  // local Y (up) direction — no Z-rotation. The half spans theta 0..PI (the +X
  // half, flat cut faces in the Y-Z plane), so the curved surface bulges +X and
  // the concave (inner) face points -X. Rotating about Y by PI/2 turns the
  // concave face toward +Z (the muzzle), giving a dish-like reflector aimed
  // forward while its axis stays upright along local Y.
  const reflector = new THREE.Mesh(
    new THREE.CylinderGeometry(R * 0.16, R * 0.16, R * 0.28, 16, 1, true, 0, Math.PI),
    reflectorMat,
  )
  reflector.name = 'weaponReflector'
  reflector.rotation.y = Math.PI / 2 // concave face -> +Z (muzzle); axis stays along Y
  reflector.position.set(x, y, z + R * 0.08)
  group.add(reflector)
  // A feed node at the reflector's focal line.
  const feed = new THREE.Mesh(new THREE.SphereGeometry(R * 0.05, 8, 6), glowMat)
  feed.name = 'weaponReflectorFeed'
  feed.position.set(x, y, z + R * 0.14)
  group.add(feed)
  return group
}

// Build a SINGLE weapon mounted on the flat top of a rectangular block — a
// deterministic test fixture for the weapons harness. The block is described by
// `block = { width, height, depth }`; the weapon sits on its top face (y =
// height/2) at the centreline, barrel pointing +Z. Reuses `buildWeapon` with a
// synthetic flat "hull" (a box HullInfo) so the weapon's own geometry is
// identical to a ship-mounted one. Returns the weapon THREE.Group (unpositioned
// relative to the block's origin, i.e. the block is centred at the origin).
export function buildWeaponOnBlock(rng, weaponCfg, block) {
  const { width, height, depth } = block
  const hullInfo = {
    length: depth,
    beam: width,
    height,
    noseZ: depth / 2,
    sternZ: -depth / 2,
    archetype: 'blocky',
    body: 'blocky',
    anchors: {
      top: new THREE.Vector3(0, height / 2, 0),
      bottom: new THREE.Vector3(0, -height / 2, 0),
      port: new THREE.Vector3(-width / 2, 0, 0),
      starboard: new THREE.Vector3(width / 2, 0, 0),
      fore: new THREE.Vector3(0, height / 2, depth / 2),
      aft: new THREE.Vector3(0, 0, -depth / 2),
    },
  }
  // A flat-top surface query: every point on the top face is at y = height/2.
  const flatTop = height / 2
  const surface = {
    surfaceAt: (dir) => (dir === 'top' ? flatTop : dir === 'bottom' ? -flatTop : width / 2),
    tubeSurfaceAt: (dir, _z) => surface.surfaceAt(dir, _z),
    girthAt: () => Math.min(width, height),
    surfaceRadiusAt: (angle) => Math.max(Math.abs(Math.cos(angle)) * (width / 2), Math.abs(Math.sin(angle)) * (height / 2)),
    bestGirthZ: () => 0,
    maxSideAt: () => width / 2,
    hasGeometry: true,
  }
  const glowMat = makeGlowMaterial(null)
  const params = { weapons: { ...weaponCfg, count: 1 } }
  const ctx = {
    mat: defaultMaterial(),
    glowMat,
    hull: hullInfo,
    top: hullInfo.anchors.top,
    bottom: hullInfo.anchors.bottom,
    port: hullInfo.anchors.port,
    starboard: hullInfo.anchors.starboard,
    fore: hullInfo.anchors.fore,
    aft: hullInfo.anchors.aft,
    params,
    surface,
    glowColor: null,
    color: DEFAULT_PALETTE[0],
    accent: DEFAULT_PALETTE[2],
    i: 0,
    t: 0.5,
    n: 1,
  }
  const g = buildWeapon(rng, ctx)
  // `buildWeapon` places the weapon relative to the hull origin with the barrel
  // pointing +Z; the flat-top mount already sits on y = height/2 (the top face),
  // so the returned group is ready to add to a scene where the block is centred
  // at the origin.
  return g
}

// --- weapon geometry helpers -------------------------------------------------
// A +Z-aligned barrel: cylinder rotated so its axis points +Z (direction of
// travel). Centred at (x, y, z + len*0.5) so its base sits at z and extends
// forward. 16 radial segments for a smooth profile.
function addBarrel(group, mat, x, y, z, r, len, name = 'weaponBarrel') {
  const barrel = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.85, r, len, 16), mat)
  barrel.name = name
  barrel.rotation.x = Math.PI / 2
  barrel.position.set(x, y, z + len * 0.5)
  group.add(barrel)
  return barrel
}

// Thin ring bands spaced along the barrel to break up the smooth tube.
function addBarrelBands(group, mat, x, y, z, r, len, count = 2) {
  for (let k = 0; k < count; k++) {
    const t = (k + 1) / (count + 1)
    const band = new THREE.Mesh(
      new THREE.CylinderGeometry(r * 1.18, r * 1.18, r * 0.045, 16),
      mat,
    )
    band.name = `weaponBand${k}`
    band.rotation.x = Math.PI / 2
    band.position.set(x, y, z + len * t)
    group.add(band)
  }
}

// A short, slightly wider cylinder at the barrel tip to define the muzzle.
function addMuzzleStep(group, mat, x, y, z, r) {
  const step = new THREE.Mesh(
    new THREE.CylinderGeometry(r * 0.85, r * 1.25, r * 0.18, 16),
    mat,
  )
  step.name = 'weaponMuzzleStep'
  step.rotation.x = Math.PI / 2
  step.position.set(x, y, z + r * 0.09)
  group.add(step)
  return step
}

// Narrow flange + hemisphere on the hull-facing side. The dome buffers visual
// gaps between the flat mount base and the curved hull surface.
// `dirY` = +1 (hull below) or -1 (hull above).
function addContactPlate(group, mat, x, y, z, r, dirY = 1) {
  const flange = new THREE.Mesh(
    new THREE.CylinderGeometry(r * 0.42, r * 0.48, r * 0.05, 16),
    mat,
  )
  flange.name = 'weaponContactPlate'
  flange.position.set(x, y - dirY * r * 0.025, z)
  group.add(flange)

  // Hemisphere curving toward the hull (bottom half for dirY=+1, top for -1).
  const thetaStart = dirY === 1 ? Math.PI * 0.5 : 0
  const dome = new THREE.Mesh(
    new THREE.SphereGeometry(r * 0.44, 12, 6, 0, PI2, thetaStart, Math.PI * 0.5),
    mat,
  )
  dome.name = 'weaponContactDome'
  dome.position.set(x, y - dirY * r * 0.05, z)
  group.add(dome)
}

// A thin box going aft from the mount toward the hull (structural trail).
// `dirY` = +1 (hull below) or -1 (hull above); the arm points toward the hull.
// When a surface query is available the trail is seated ON the hull at the
// arm's own z: the mount's y is embedded below the deck (fit guard), so a
// trail at mount level sinks entirely inside the hull and disappears. The
// trail straddles the surface (a thin edge stays proud) so it reads as
// connecting the weapon to the hull behind it.
function addAftArm(group, mat, x, y, z, r, dirY = 1, surface = null) {
  const arm = new THREE.Mesh(new THREE.BoxGeometry(r * 0.12, r * 0.1, r * 0.45), mat)
  arm.name = 'weaponAftArm'
  let armY = y - dirY * r * 0.06
  if (surface) {
    const armZ = z - r * 0.28
    const surfY = surface.surfaceAt(dirY === 1 ? 'top' : 'bottom', armZ)
    armY = surfY - dirY * r * 0.02
  }
  arm.position.set(x, armY, z - r * 0.28)
  group.add(arm)
  return arm
}

// Sensor mast: slender mast + sensor head, rising from the top deck. `count`
// masts are placed at staggered z along the deck. A family of three distinct
// silhouettes, each multi-part and multi-material (hull `mat` + the sensor-mast
// violet glow accent):
//   mast (default): the existing mast + glowing sensor head.
//   pole:           a thin lattice pole with a glowing sensor pod mid-height.
//   ring:           a mast topped by a glowing horizontal sensor ring + supports.
//
// Not instanced (was): the multi-part, multi-material styles do not batch into
// InstancedMesh the way the old single-mast + head did, and distinctness matters
// more than the draw-call win here (see MODULE_SPECS).
function buildSensorMast(rng, ctx) {
  const { mat, hull, fore, surface } = ctx
  const cfg = ctx.params.sensorMast
  const style = SENSOR_MAST_STYLES.includes(cfg.style) ? cfg.style : 'mast'
  const glowMat = ctx.glowMat
  const h = hull.height * 0.9 * (cfg.height / 4)
  // Centreline deck features: placed on x=0 and staggered fore/aft via ctx.t
  // (not mirrored — see PAIRED). No per-instance jitter, so the set is symmetric.
  const z = lerp(hull.length * 0.05, fore.z * 0.9, ctx.t)
  const x = 0
  // FIT GUARD: seat the mast base on the real deck height at this z, embedding
  // by a fraction of its own height (guaranteed contact).
  const baseY = surface.surfaceAt('top', z) - Math.max(EMBED_FLOOR, h * EMBED_FRAC)
  const base = { mat, glowMat, hull, h, x, z, topY: baseY }

  let g
  switch (style) {
    case 'pole':
      g = buildSensorMastPole(base)
      break
    case 'ring':
      g = buildSensorMastRing(base)
      break
    case 'mast':
    default:
      g = buildSensorMastMast(base)
      break
  }
  g.userData.isCentreline = true
  return g
}

// Mast (default): the existing slender mast + glowing sensor head.
function buildSensorMastMast(b) {
  const { mat, glowMat, h, x, z, topY } = b
  const group = new THREE.Group()
  group.name = 'sensorMast:mast'

  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.2, h, 6), mat)
  mast.name = 'mast'
  mast.position.set(x, topY + h / 2, z)
  group.add(mast)

  const head = new THREE.Mesh(new THREE.SphereGeometry(0.3, 8, 6), glowMat)
  head.name = 'sensorHead'
  head.position.set(x, topY + h, z)
  group.add(head)

  return group
}

// Pole: a thin lattice pole (mat) with a glowing sensor pod (glow) mid-height.
function buildSensorMastPole(b) {
  const { mat, glowMat, h, x, z, topY } = b
  const group = new THREE.Group()
  group.name = 'sensorMast:pole'

  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.1, h, 5), mat)
  pole.name = 'pole'
  pole.position.set(x, topY + h / 2, z)
  group.add(pole)

  const pod = new THREE.Mesh(new THREE.OctahedronGeometry(0.35, 0), glowMat)
  pod.name = 'polePod'
  pod.scale.set(0.8, 1.3, 0.8)
  pod.position.set(x, topY + h * 0.55, z)
  group.add(pod)

  return group
}

// Ring: a mast (mat) topped by a glowing horizontal sensor ring (glow torus) +
// two mat supports.
function buildSensorMastRing(b) {
  const { mat, glowMat, h, x, z, topY } = b
  const group = new THREE.Group()
  group.name = 'sensorMast:ring'

  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.18, h, 6), mat)
  mast.name = 'ringMast'
  mast.position.set(x, topY + h / 2, z)
  group.add(mast)

  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.5, 0.08, 8, 20), glowMat)
  ring.name = 'sensorRing'
  ring.rotation.x = Math.PI / 2
  ring.position.set(x, topY + h, z)
  group.add(ring)

  const supportGeo = new THREE.CylinderGeometry(0.05, 0.05, 0.5, 4)
  for (const sgn of [-1, 1]) {
    const sup = new THREE.Mesh(supportGeo, mat)
    sup.name = 'ringSupport'
    sup.position.set(x + sgn * 0.45, topY + h - 0.2, z)
    group.add(sup)
  }

  return group
}

// Antenna: whip/element cluster mounted on the top deck near the fore. `count`
// clusters at staggered z. A family of three distinct silhouettes, each
// multi-part and multi-material (hull `mat` + the antenna magenta glow accent):
//   whip (default): the existing thin whip + tip (tip now glows).
//   array:          a small mast with 2-3 short glowing whip elements fanned out.
//   dish:           a thin mast with a glowing micro-dish at the top.
//
// Not instanced (was): the multi-part, multi-material styles do not batch into
// InstancedMesh the way the old single whip + tip did, and distinctness matters
// more than the draw-call win here (see MODULE_SPECS).
function buildAntenna(rng, ctx) {
  const { mat, hull, fore, surface } = ctx
  const cfg = ctx.params.antenna
  const style = ANTENNA_STYLES.includes(cfg.style) ? cfg.style : 'whip'
  const glowMat = ctx.glowMat
  const h = hull.height * 0.7
  // Centreline deck features: placed on x=0 and staggered fore/aft via ctx.t
  // (not mirrored — see PAIRED).
  const z = lerp(hull.length * 0.1, fore.z * 0.95, ctx.t)
  const x = 0
  // FIT GUARD: seat the whip base on the real deck height at this z, embedding
  // by a fraction of its own height (guaranteed contact).
  const baseY = surface.surfaceAt('top', z) - Math.max(EMBED_FLOOR, h * EMBED_FRAC)
  const base = { mat, glowMat, hull, h, x, z, topY: baseY }

  let g
  switch (style) {
    case 'array':
      g = buildAntennaArray(base)
      break
    case 'dish':
      g = buildAntennaDish(base)
      break
    case 'whip':
    default:
      g = buildAntennaWhip(base)
      break
  }
  g.userData.isCentreline = true
  return g
}

// Whip (default): the existing thin whip + tip; the tip now glows.
function buildAntennaWhip(b) {
  const { mat, glowMat, h, x, z, topY } = b
  const group = new THREE.Group()
  group.name = 'antenna:whip'

  const whip = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.1, h, 4), mat)
  whip.name = 'antennaWhip'
  whip.position.set(x, topY + h / 2, z)
  group.add(whip)

  const tip = new THREE.Mesh(new THREE.SphereGeometry(0.1, 6, 4), glowMat)
  tip.name = 'antennaTip'
  tip.position.set(x, topY + h, z)
  group.add(tip)

  return group
}

// Array: a small mast (mat) with three short glowing whip elements (glow)
// fanned out around the top.
function buildAntennaArray(b) {
  const { mat, glowMat, h, x, z, topY } = b
  const group = new THREE.Group()
  group.name = 'antenna:array'

  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.08, h, 5), mat)
  mast.name = 'arrayMast'
  mast.position.set(x, topY + h / 2, z)
  group.add(mast)

  const elH = h * 0.4
  const elGeo = new THREE.CylinderGeometry(0.03, 0.05, elH, 4)
  const elR = 0.45
  for (let k = 0; k < 3; k++) {
    const a = (k / 3) * PI2
    const el = new THREE.Mesh(elGeo, glowMat)
    el.name = 'arrayElement'
    el.rotation.z = Math.cos(a) * 0.45
    el.rotation.x = -Math.sin(a) * 0.45
    el.position.set(x + Math.cos(a) * elR, topY + h * 0.78 + (elH / 2) * 0.4, z + Math.sin(a) * elR)
    group.add(el)
  }

  return group
}

// Dish: a thin mast (mat) with a glowing micro-dish (glow) at the top + a small
// mat feed node.
function buildAntennaDish(b) {
  const { mat, glowMat, h, x, z, topY } = b
  const group = new THREE.Group()
  group.name = 'antenna:dish'

  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.07, h, 5), mat)
  mast.name = 'dishMast'
  mast.position.set(x, topY + h / 2, z)
  group.add(mast)

  const dish = new THREE.Mesh(
    new THREE.SphereGeometry(0.22, 12, 6, 0, PI2, 0, Math.PI * 0.5),
    glowMat
  )
  dish.name = 'microDish'
  dish.position.set(x, topY + h, z)
  group.add(dish)

  const feed = new THREE.Mesh(new THREE.SphereGeometry(0.06, 6, 4), mat)
  feed.name = 'dishFeed'
  feed.position.set(x, topY + h + 0.16, z)
  group.add(feed)

  return group
}

// Hangar: large bay on the port/starboard side. `count` is 1 or 2 (one per
// side when 2). A family of three distinct silhouettes, each multi-part and
// Fog-like emissive fill for hangar interiors: a semi-transparent volume that
// sits inside the cavity and gives the "interior" a soft, volumetric glow
// rather than a flat emissive panel. Uses MeshBasicMaterial (unlit) with low
// opacity + BackSide so it reads as a glowing mist from outside the opening.
function makeHangarFog(glowMat) {
  const color = glowMat.emissive
    ? new THREE.Color(glowMat.emissive)
    : new THREE.Color(0x36c8ff)
  return new THREE.MeshBasicMaterial({
    color,
    transparent: true,
    opacity: 0.25,
    side: THREE.BackSide,
    depthWrite: false,
  })
}

// multi-material (hull `mat` + the hangar amber glow accent):
//   bay (default): the existing boxy bay + inset door.
//   pod:           a rounded hangar pod with a glowing docking-ring door.
//   dock:          an open docking gantry with glowing guide-lights at the mouth.
function buildHangar(rng, ctx) {
  const { mat, hull, surface, fore, t, hullGroup } = ctx
  const cfg = ctx.params.hangar
  const style = HANGAR_STYLES.includes(cfg.style) ? cfg.style : 'bay'
  const position = HANGAR_POSITIONS.includes(cfg.position) ? cfg.position : 'side'
  const glowMat = ctx.glowMat
  const n = cfg.count || 1
  const i = ctx.i
  const side = n > 1 ? (i % 2 === 0 ? -1 : 1) : 1

  // Shallow cavity: the hangar protrudes only slightly from the hull surface
  // (0.25 of beam) so it reads as a recessed bay rather than a bulky box.
  const w = hull.beam * 0.25
  const h = hull.height * 0.42
  const d = hull.length * 0.18

  // Seat the bay's CENTRE on the hull surface so the opening (built along local
  // +X, the outboard face) is flush with the hull and the cavity recesses
  // INTO the hull — the side-position convention. For the centreline positions
  // (belly, chin) the opening face is the plane w/2 from the centre along the
  // outboard direction, so the centre sits w/2 ABOVE the hull surface (the
  // opening face lands exactly on it, flush). The old `botY - h*0.15` /
  // `botY - h*0.3` seats placed the centre BELOW the surface, burying most of
  // the box and leaving the opening face floating under the hull — the
  // degenerate belly placement.
  let cx, cy, cz, rotY = 0, rotX = 0
  // Centreline positions (chin, belly, nose) sit on the hull's bottom/fore
  // centreline. They must NOT be mirrored: the half-group mirror would
  // duplicate them at the same position with a flipped X, causing overlapping
  // geometry that can appear to float outside the hull. `isCentreline` flags
  // these so the caller can skip the mirror.
  const isCentreline = position === 'chin' || position === 'belly' || position === 'nose'
  // Real surface Y at the centreline column (x=0) near a given z: the geometry's
  // min/max Y for |x| <= 3 within [z - halfSpan, z + halfSpan]. surfaceAt's
  // 'bottom' is the CROSSBEAM anchor on twin hulls (the centreline waist), not
  // the tube belly — a centreline bay seated on it floats in the inter-tube
  // gap. The geometry sample answers the real bottom/top for every archetype
  // (and degrades to the anchor when the hull has no geometry). The seat uses
  // the bay's CENTRE z (the most visible point): the bay is a rigid box, so on
  // a curved belly (disc/saucer) its flat opening face cannot be flush along
  // the whole z-span — the centre is seated flush and the ends may slightly
  // interpenetrate or clear the hull.
  const centreYRange = (z, halfSpan, dir) => {
    if (!surface.hasGeometry) return surface.surfaceAt(dir, z)
    let minY = Infinity
    let maxY = -Infinity
    const v = new THREE.Vector3()
    hullGroup.traverse((o) => {
      if (!o.isMesh) return
      const g = o.geometry
      if (!g || !g.attributes?.position) return
      const pos = g.attributes.position
      const m = new THREE.Matrix4().copy(o.matrixWorld)
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(m)
        if (Math.abs(v.z - z) > halfSpan || Math.abs(v.x) > 3) continue
        if (v.y < minY) minY = v.y
        if (v.y > maxY) maxY = v.y
      }
    })
    if (dir === 'bottom') return Number.isFinite(minY) ? minY : surface.surfaceAt('bottom', z)
    return Number.isFinite(maxY) ? maxY : surface.surfaceAt('top', z)
  }
  // Seat the bay's centre on the hull surface sampled at the bay's centre z
  // (tight window — see centreYRange above).
  const seatY = (z, dir) => centreYRange(z, Math.max(0.5, hull.length * 0.02), dir)
  // Real fore-tip Z of the hull geometry (the nose seat must sit ON the tip,
  // not on the fixed fore anchor, which under-reads tapered/short noses —
  // measured: a disc nose hangs 5 units clear of the hull when seated on the
  // anchor). Falls back to the anchor when the hull has no geometry.
  const noseZ = (() => {
    if (!surface.hasGeometry) return surface.surfaceAt('fore', 0)
    let zMax = -Infinity
    const v = new THREE.Vector3()
    hullGroup.traverse((o) => {
      if (!o.isMesh) return
      const g = o.geometry
      if (!g || !g.attributes?.position) return
      const pos = g.attributes.position
      const m = new THREE.Matrix4().copy(o.matrixWorld)
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(m)
        if (v.z > zMax) zMax = v.z
      }
    })
    return Number.isFinite(zMax) ? zMax : surface.surfaceAt('fore', 0)
  })()
  if (position === 'side') {
    cz = -hull.length * 0.08
    const sideExt = surface.surfaceAt('side', cz)
    cx = side * (sideExt + w * 0.1)
    cy = 0
  } else if (position === 'nose') {
    // Mounted on the hull's nose, opening forward (+Z): the centre sits just
    // clear of the real tip so the bay projects forward from it.
    cz = noseZ + d * 0.25
    cx = 0
    cy = hull.height * 0.1
  } else if (position === 'chin') {
    // Under the nose, opening forward-and-down. The bay's OUTBOARD face (local
    // +X, the opening) maps to the down-forward direction after rotation, so
    // the centre sits w/2 along the opening direction from the hull surface —
    // the opening face is flush with the hull at the seat point and the cavity
    // recesses into it.
    const zChin = lerp(-hull.length * 0.1, fore.z, 0.6)
    const botY = seatY(zChin, 'bottom')
    cz = zChin
    cx = 0
    cy = botY + w * 0.5
    rotX = Math.PI * 0.35
  } else {
    // belly: on the hull's bottom, midship, opening downward. The bay's
    // OUTBOARD face (local +X, the opening) maps to world -Y after the belly
    // rotation, so the centre sits w/2 ABOVE the hull bottom — the opening
    // face is flush with the hull at the seat point and the cavity recesses
    // into it. (Seating the centre AT the hull bottom would leave the opening
    // face w/2 below the hull — the degenerate floating-bay placement.) The
    // seat samples the hull bottom at the bay's centre z: the bay is a rigid
    // box, so it cannot be flush along its whole z-span on a curved belly
    // (disc/saucer) — the centre is the most visible point and the ends may
    // slightly interpenetrate or clear the hull.
    cz = lerp(-hull.length * 0.3, hull.length * 0.1, t)
    const botY = seatY(cz, 'bottom')
    cx = 0
    cy = botY + w * 0.5
  }

  // For centreline positions, the hangar's "outboard" face should point down
  // (belly/chin) or forward (nose), not along X. The inner builders build the
  // outboard face along +X; for centreline hangars we use side=1 (outboard =
  // +X in local space) and then rotate the whole group so +X maps to the
  // desired world direction:
  //   nose: +X -> +Z (rotY = -PI/2)
  //   chin: +X -> down-and-forward (rotY = -PI/2, then rotX = PI*0.35)
  //   belly: +X -> -Y (rotZ = -PI/2, on the inner wrapper)
  if (position === 'nose') rotY = -Math.PI / 2
  else if (position === 'chin') rotY = -Math.PI / 2

  // Inner geometry is built at the local origin (cx=0, cy=0, z=0) with the
  // outboard face along +X. The outer group handles world positioning and
  // rotation, so the inner builders just need the dimensions + side=1.
  const base = { mat, glowMat, hull, w, h, d, z: 0, cx: 0, cy: 0, side: 1 }

  const group = new THREE.Group()
  group.name = 'hangar'
  let inner
  switch (style) {
    case 'pod':
      inner = buildHangarPod(base)
      break
    case 'dock':
      inner = buildHangarDock(base)
      break
    case 'bay':
    default:
      inner = buildHangarBay(base)
      break
  }
  // For belly, the outboard face (local +X) must point straight down (-Y).
  // Mapping +X to -Y requires a rotation about Z, which the group's Y/X
  // rotation (order 'YXZ', used by nose/chin) cannot express. So we wrap the
  // inner geometry in a dedicated group rotated -90° about Z: this maps +X
  // -> -Y (outboard face down) and keeps +Z (depth) along the hull's fore-aft
  // axis, so the bay's length runs fore-to-aft and the opening faces down.
  // The wrapper MUST declare rotation.order = 'YXZ' before setting the Z
  // angle: the default 'XYZ' applies Z FIRST (innermost), and since the
  // wrapper has no other rotation the Z angle would be a no-op — the opening
  // would keep facing +X (sideways) instead of down.
  let content = inner
  if (position === 'belly') {
    const zRot = new THREE.Group()
    zRot.name = 'hangar:bellyZ'
    zRot.rotation.order = 'YXZ'
    zRot.rotation.z = -Math.PI / 2
    zRot.add(inner)
    content = zRot
  }
  group.add(content)
  group.position.set(cx, cy, cz)
  group.rotation.order = 'YXZ'
  group.rotation.y = rotY
  group.rotation.x = rotX
  group.userData.isCentreline = isCentreline
  return group
}

// Bay (default): an OPEN hangar bay — a concave void on the hull's side, not a
// closed box with a door. The outboard face is a recessed opening framed by four
// matte walls (top, bottom, fore, aft); the BACK of the bay (recessed inboard)
// is a single emissive panel, so the opening reads as a dark cavity glowing from
// within. `side` is +1 (starboard) or -1 (port); the opening faces outboard
// (the +X side for starboard, -X for port).
function buildHangarBay(b) {
  const { mat, glowMat, w, h, d, z, cx, cy, side } = b
  const group = new THREE.Group()
  group.name = 'hangar:bay'

  // Wall thickness and recess depth: the opening is set in from the outboard
  // face, so the back wall (emissive) sits recessed, creating the concave void.
  const t = Math.min(w, h) * 0.12 // wall thickness
  const recess = w * 0.32 // how deep the cavity is (inboard from the outboard face)

  // The four framing walls (mat). Each is a box spanning the full bay height/depth
  // minus the opening, positioned to leave a rectangular void on the outboard face.
  // Top and bottom walls: span the bay's X (outboard) and Z (fore-aft), thin in Y.
  const topWall = new THREE.Mesh(new THREE.BoxGeometry(w, t, d), mat)
  topWall.name = 'hangarWallTop'
  topWall.position.set(cx, cy + h * 0.5 - t * 0.5, z)
  group.add(topWall)
  const botWall = new THREE.Mesh(new THREE.BoxGeometry(w, t, d), mat)
  botWall.name = 'hangarWallBottom'
  botWall.position.set(cx, cy - h * 0.5 + t * 0.5, z)
  group.add(botWall)
  // Fore and aft walls: span the bay's X and Y (between top/bottom walls), thin in Z.
  const innerH = h - t * 2 // height between the top and bottom walls
  const foreWall = new THREE.Mesh(new THREE.BoxGeometry(w, innerH, t), mat)
  foreWall.name = 'hangarWallFore'
  foreWall.position.set(cx, cy, z + d * 0.5 - t * 0.5)
  group.add(foreWall)
  const aftWall = new THREE.Mesh(new THREE.BoxGeometry(w, innerH, t), mat)
  aftWall.name = 'hangarWallAft'
  aftWall.position.set(cx, cy, z - d * 0.5 + t * 0.5)
  group.add(aftWall)

  // The BACK of the bay (emissive): a single panel recessed inboard from the
  // outboard face, spanning the opening's Y-Z rectangle. This is the glowing
  // "interior" seen through the open void.
  const openW = d - t * 2 // opening width along Z (between fore/aft walls)
  const openH = h - t * 2 // opening height along Y (between top/bottom walls)
  const back = new THREE.Mesh(new THREE.BoxGeometry(t * 0.5, openH, openW), glowMat)
  back.name = 'hangarBack'
  // Recessed inboard: the outboard face is at cx + side*(w/2); the back wall sits
  // `recess` inboard of that (toward the hull), at the cavity floor. `cx` is
  // already signed (positive for starboard, negative for port), so the inboard
  // direction is -side.
  const backX = cx - side * recess
  back.position.set(backX, cy, z)
  group.add(back)

  // Fog volume: a semi-transparent box filling the cavity interior, giving the
  // hangar a soft volumetric glow instead of a flat back panel.
  const fogMat = makeHangarFog(glowMat)
  const fog = new THREE.Mesh(
    new THREE.BoxGeometry(w * 0.8, openH * 0.9, openW * 0.9),
    fogMat,
  )
  fog.name = 'hangarFog'
  fog.position.set(cx - side * recess * 0.5, cy, z)
  group.add(fog)

  // A thin emissive rim lining the opening's inner edges (the void's lip), so the
  // cavity reads as a lit opening rather than a flat hole. Four thin bars framing
  // the outboard face of the opening.
  const rimT = t * 0.4
  const rimOutX = cx + side * (w * 0.5) // outboard face x (cx is already signed)
  const rimTop = new THREE.Mesh(new THREE.BoxGeometry(rimT, rimT, openW), glowMat)
  rimTop.name = 'hangarRimTop'
  rimTop.position.set(rimOutX, cy + h * 0.5 - rimT * 0.5, z)
  group.add(rimTop)
  const rimBot = new THREE.Mesh(new THREE.BoxGeometry(rimT, rimT, openW), glowMat)
  rimBot.name = 'hangarRimBottom'
  rimBot.position.set(rimOutX, cy - h * 0.5 + rimT * 0.5, z)
  group.add(rimBot)
  const rimFore = new THREE.Mesh(new THREE.BoxGeometry(rimT, openH - rimT * 2, rimT), glowMat)
  rimFore.name = 'hangarRimFore'
  rimFore.position.set(rimOutX, cy, z + d * 0.5 - rimT * 0.5)
  group.add(rimFore)
  const rimAft = new THREE.Mesh(new THREE.BoxGeometry(rimT, openH - rimT * 2, rimT), glowMat)
  rimAft.name = 'hangarRimAft'
  rimAft.position.set(rimOutX, cy, z - d * 0.5 + rimT * 0.5)
  group.add(rimAft)

  return group
}

// Pod: a rounded hangar pod (mat) with an OPEN circular void on its outboard
// face — a concave docking port. The interior back of the pod (recessed inboard)
// is a glowing disc, so the opening reads as a dark cavity lit from within. A
// glowing ring lines the opening's rim. `side` is +1 (starboard) or -1 (port);
// the opening faces outboard (the +X side for starboard, -X for port).
function buildHangarPod(b) {
  const { mat, glowMat, w, h, d, z, cx, cy, side } = b
  const group = new THREE.Group()
  group.name = 'hangar:pod'

  // The pod body: a rounded ellipsoid (mat). The outboard face is where the
  // opening is; the pod's interior back is recessed inboard.
  const pod = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), mat)
  pod.name = 'hangarPod'
  pod.scale.set(w * 0.5, h * 0.5, d * 0.5)
  pod.position.set(cx, cy, z)
  group.add(pod)

  // The opening's radius (the circular void on the outboard face).
  const openR = Math.min(h, d) * 0.32
  // The recess depth: how far inboard the glowing back sits from the outboard
  // face, creating the concave void.
  const recess = w * 0.25
  // The outboard face x (the pod's outermost point on the side axis).
  const outX = cx + side * (w * 0.5)
  // The back of the pod (emissive): a glowing disc recessed inboard, facing the
  // opening. This is the "interior" seen through the open void.
  const back = new THREE.Mesh(new THREE.CircleGeometry(openR, 24), glowMat)
  back.name = 'hangarPodBack'
  back.position.set(outX - side * recess, cy, z)
  // Face the back toward the opening (outboard): +X for starboard, -X for port.
  back.rotation.y = side === 1 ? Math.PI / 2 : -Math.PI / 2
  group.add(back)

  // Fog volume: a semi-transparent sphere filling the pod interior.
  const fogMat = makeHangarFog(glowMat)
  const fog = new THREE.Mesh(
    new THREE.SphereGeometry(openR * 0.9, 16, 12),
    fogMat,
  )
  fog.name = 'hangarPodFog'
  fog.scale.set(w * 0.4 / (openR * 0.9), 1, 1)
  fog.position.set(cx + side * (w * 0.1), cy, z)
  group.add(fog)

  // A glowing ring lining the opening's rim (the void's lip), so the cavity
  // reads as a lit port rather than a flat hole.
  const ring = new THREE.Mesh(new THREE.TorusGeometry(openR, Math.min(h, d) * 0.03, 10, 24), glowMat)
  ring.name = 'hangarPodRing'
  ring.position.set(outX, cy, z)
  // The ring faces outboard (its plane is perpendicular to the side/X axis).
  ring.rotation.y = Math.PI / 2
  group.add(ring)

  return group
}

// Dock: a docking gantry — an open frame structure that projects outboard from
// the hull. Two vertical posts at the fore and aft of the opening, a crossbeam
// spanning the top, a floor plate at the base, and glowing guide strips along
// the top edge and floor. A recessed emissive back panel fills the interior.
// `side` is +1 (starboard) or -1 (port); the opening faces outboard.
function buildHangarDock(b) {
  const { mat, glowMat, w, h, d, z, cx, cy, side } = b
  const group = new THREE.Group()
  group.name = 'hangar:dock'

  // Dimensions: the gantry frame is slightly larger than the hangar cavity so
  // it reads as a structural frame surrounding the opening.
  const postW = w * 0.12
  const postH = h * 1.1
  const beamH = h * 0.1
  const floorThick = w * 0.06
  const frameOut = w * 0.55 // how far the frame extends outboard from the hull
  const backRecess = w * 0.3

  // Two vertical posts at the fore (+Z) and aft (-Z) of the opening.
  for (const sz of [1, -1]) {
    const post = new THREE.Mesh(
      new THREE.BoxGeometry(frameOut, postH, postW),
      mat,
    )
    post.name = 'dockPost'
    post.position.set(
      cx + side * frameOut * 0.5,
      cy,
      z + sz * d * 0.48,
    )
    group.add(post)
  }

  // Crossbeam spanning the top of the opening.
  const beam = new THREE.Mesh(
    new THREE.BoxGeometry(frameOut, beamH, d + postW),
    mat,
  )
  beam.name = 'dockBeam'
  beam.position.set(
    cx + side * frameOut * 0.5,
    cy + postH * 0.5 + beamH * 0.5,
    z,
  )
  group.add(beam)

  // Floor plate at the base of the gantry.
  const floor = new THREE.Mesh(
    new THREE.BoxGeometry(frameOut, floorThick, d + postW),
    mat,
  )
  floor.name = 'dockFloor'
  floor.position.set(
    cx + side * frameOut * 0.5,
    cy - postH * 0.5 - floorThick * 0.5,
    z,
  )
  group.add(floor)

  // Glowing guide strip along the top beam (outboard edge).
  const topStrip = new THREE.Mesh(
    new THREE.BoxGeometry(frameOut * 0.15, beamH * 0.4, d * 0.85),
    glowMat,
  )
  topStrip.name = 'dockGuideTop'
  topStrip.position.set(
    cx + side * frameOut,
    cy + postH * 0.5 + beamH * 0.5,
    z,
  )
  group.add(topStrip)

  // Glowing guide strip along the floor (outboard edge).
  const botStrip = new THREE.Mesh(
    new THREE.BoxGeometry(frameOut * 0.15, floorThick * 0.4, d * 0.85),
    glowMat,
  )
  botStrip.name = 'dockGuideBot'
  botStrip.position.set(
    cx + side * frameOut,
    cy - postH * 0.5 - floorThick * 0.5,
    z,
  )
  group.add(botStrip)

  // Recessed emissive back panel (the glowing interior seen through the
  // gantry frame). Faces outboard.
  const back = new THREE.Mesh(
    new THREE.PlaneGeometry(d * 0.9, postH * 0.9),
    glowMat,
  )
  back.name = 'dockBack'
  back.position.set(
    cx + side * backRecess,
    cy,
    z,
  )
  back.rotation.y = side === 1 ? Math.PI / 2 : -Math.PI / 2
  group.add(back)

  // Fog volume: a semi-transparent box filling the gantry interior.
  const fogMat = makeHangarFog(glowMat)
  const fog = new THREE.Mesh(
    new THREE.BoxGeometry(frameOut * 0.8, postH * 0.8, d * 0.8),
    fogMat,
  )
  fog.name = 'dockFog'
  fog.position.set(
    cx + side * frameOut * 0.4,
    cy,
    z,
  )
  group.add(fog)

  return group
}

// --- catalog + placement -----------------------------------------------------

// Aft-mount pod fit. The aft pods wrap the FULL stern ring: `n` instances are
// built on one side (the half-group) and mirrored, giving `2n` pods evenly
// spaced around the full circumference 2*PI*girth. For `2n` pods of radius r to
// fit without overlapping, 2*PI*girth >= 2n * 2 * r * margin, i.e.
// PI*girth >= n * 2 * r * margin. `maxAftPodCount` returns the max total count
// (2n) that fits at a given radius; `aftPodRadius` returns the clamped radius
// that fits a given total count. Both are shared by generateModules (cap the
// count) and buildNacelle (size the pod) so they agree on the fit.
const AFT_POD_MARGIN = 1.25 // small gap between adjacent pods in the ring
// `n` pods are built in the half-group and mirrored, giving 2n total around the
// full ring (2*PI*girth). For 2n pods of radius r to fit without overlapping,
// (2r/girth) * margin <= PI/n  =>  r <= PI*girth / (2n * margin).
// `maxAftN` returns the max n (per-side count) that fits at a given radius;
// `aftPodRadius` returns the clamped radius that fits a given n. Both are shared
// by generateModules (cap count=n) and buildNacelle (size the pod) so they agree.
function maxAftN(sternGirth, radius) {
  const arc = Math.max(1, Math.PI * Math.max(1, sternGirth))
  const n = Math.floor(arc / (2 * Math.max(0.15, radius) * AFT_POD_MARGIN))
  return Math.max(1, n)
}
function aftPodRadius(sternGirth, n, requestedRadius) {
  const arc = Math.max(1, Math.PI * Math.max(1, sternGirth))
  return Math.max(0.15, Math.min(requestedRadius, arc / (2 * Math.max(1, n) * AFT_POD_MARGIN)))
}

// Per-module spec: builder, minimum density at which the module appears, and
// how its instance count scales with density (0..maxCount). No module is
// instanced now: every module type is a family of distinct multi-part,
// multi-material, multi-style geometries (see the build* builders), which do
// not batch into InstancedMesh the way the old single-geometry repeats did.
// Weapons and nacelles in particular are always built as individual groups —
// correctness + per-style distinctness matter more than the draw-call win here.
// --- hull features -----------------------------------------------------------
//
// Hull features are flavour equipment mounted on the hull (see
// HULL_FEATURE_STYLES). Unlike the other modules (built directly in hull/world
// coordinates), each feature is built in a LOCAL FRAME — base at the local
// origin, extending along local +Y — and then transformed (oriented +
// translated) to its mount point. The local-frame transform (orientLocalFrame)
// is the clean way to satisfy "normal to the surface": the feature's up-axis
// (local +Y) maps to the outward hull normal on the body, or to +Z on the nose.
//
// All randomness flows from a per-instance sub-rng (see buildHullFeature); no
// Math.random. Features are multi-part and not instanced (distinctness over the
// draw-call win), consistent with the rest of the module catalog.

// Small mesh helper for the hull-feature sub-builders: creates a mesh, names it,
// positions it, and adds it to the given group (returns the mesh so a caller can
// add children / rotate it). Keeps the 9 sub-builders DRY.
function hfMesh(group, geo, mat, name, x = 0, y = 0, z = 0) {
  const m = new THREE.Mesh(geo, mat)
  m.name = name
  m.position.set(x, y, z)
  group.add(m)
  return m
}

// Orient a local-frame group so its local +Y maps to the desired direction
// `dir` (the outward hull normal on the body, or +Z on the nose), while keeping
// its local +Z (fore-aft) aligned with the hull's travel axis as much as
// possible. Builds an orthonormal basis: y = dir; z = worldZ - (worldZ·y)y
// (fallback (0,1,0) when dir ≈ worldZ, i.e. the nose case); x = y × z. Then sets
// the group's quaternion from the basis matrix (columns = x, y, z).
function orientLocalFrame(group, dir) {
  const y = dir.clone().normalize()
  const worldZ = new THREE.Vector3(0, 0, 1)
  let z = worldZ.clone().addScaledVector(y, -worldZ.dot(y)).normalize()
  if (z.lengthSq() < 1e-6) z.set(0, 1, 0)
  const x = new THREE.Vector3().crossVectors(y, z)
  const m = new THREE.Matrix4().makeBasis(x, y, z)
  group.quaternion.setFromRotationMatrix(m)
}

// The outward surface normal (in the X-Y plane, z-free) at hull angle `theta`
// and station `z`, for orienting a body feature normal to the surface.
//   - Freeform (skin) and twin hulls: the radial direction (cosθ, sinθ, 0) — a
//     good normal approximation for roughly-convex skins / tubes.
//   - Lofted (elliptical) hulls: the ellipse normal (cosθ/halfX, sinθ/halfY, 0),
//     the same normal buildWeapon derives (its halfX/halfY are the surface's
//     side/top extents at z).
function hullFeatureNormal(theta, z, surface, hull) {
  if (hull.freeform || hull.archetype === 'twin') {
    return new THREE.Vector3(Math.cos(theta), Math.sin(theta), 0).normalize()
  }
  const halfX = Math.max(surface.surfaceAt('side', z), 1e-3)
  const halfY = Math.max(surface.surfaceAt('top', z), 1e-3)
  return new THREE.Vector3(Math.cos(theta) / halfX, Math.sin(theta) / halfY, 0).normalize()
}

// Resolve a hull-feature style: `mixed` draws a concrete type from the given
// rng; a concrete value passes through; a missing/invalid value falls back to
// 'greeble'.
function resolveHullFeatureStyle(style, rng) {
  if (style === 'mixed') return rng.pick(HULL_FEATURE_CONCRETE)
  return HULL_FEATURE_CONCRETE.includes(style) ? style : 'greeble'
}

// antennaCluster — a thin base plate + 3-6 thin STRAIGHT rods of varying heights
// (all vertical, no lean), 1-3 with small emissive tips no wider than the rod.
// Reads as a comm array.
function buildHullFeatureAntennaCluster(rng, b) {
  const { mat, glowMat, R } = b
  const group = new THREE.Group()
  group.name = 'hf:antennaCluster'
  const baseW = R * 0.3
  const baseH = R * 0.12
  hfMesh(group, new THREE.BoxGeometry(baseW, baseH, baseW), mat, 'hfAntennaBase', 0, baseH / 2, 0)
  const rods = 3 + rng.int(0, 3) // 3-6
  const tips = 1 + rng.int(0, 2) // 1-3
  for (let k = 0; k < rods; k++) {
    const hgt = R * (0.4 + rng.next() * 0.8)
    const r = R * 0.02
    const ox = (rng.next() - 0.5) * baseW * 0.8
    const oz = (rng.next() - 0.5) * baseW * 0.8
    const rod = hfMesh(group, new THREE.CylinderGeometry(r, r * 1.3, hgt, 6), mat, 'hfAntennaRod', ox, baseH + hgt / 2, oz)
    // Tip: a small emissive bulb at the rod's top, no wider than the rod itself.
    if (k < tips) hfMesh(rod, new THREE.SphereGeometry(r, 8, 6), glowMat, 'hfAntennaTip', 0, hgt / 2 + r * 0.5, 0)
  }
  return group
}

// dome — a mat collar + a faceted mat dome (sphere-cap / icosahedron / truncated
// icosahedron / ovoid), optional mat struts and an optional glowMat base ring.
// Reads as a shield/scanning emitter.
function buildHullFeatureDome(rng, b) {
  const { mat, glowMat, R } = b
  const group = new THREE.Group()
  group.name = 'hf:dome'
  const dR = R * 0.28
  const collarH = R * 0.1
  hfMesh(group, new THREE.CylinderGeometry(dR * 1.15, dR * 1.25, collarH, 16), mat, 'hfDomeCollar', 0, collarH / 2, 0)
  if (rng.chance(0.6)) {
    const ring = hfMesh(group, new THREE.TorusGeometry(dR * 1.15, R * 0.05, 6, 20), glowMat, 'hfDomeRing', 0, collarH, 0)
    ring.rotation.x = Math.PI / 2
  }
  const domeH = dR * (0.8 + rng.next() * 0.5)
  const style = rng.pick(['cap', 'ico', 'trunc', 'ovoid'])
  let geo
  if (style === 'cap') geo = new THREE.SphereGeometry(dR, 20, 10, 0, PI2, 0, Math.PI * 0.55)
  else if (style === 'ico') geo = new THREE.IcosahedronGeometry(dR, 0)
  else if (style === 'trunc') geo = makeTruncatedIcosahedron(dR)
  else geo = new THREE.SphereGeometry(dR, 16, 12)
  const dm = hfMesh(group, geo, mat, 'hfDome', 0, collarH + domeH * 0.4, 0)
  if (style === 'ovoid') dm.scale.set(1, 0.7, 1)
  if (rng.chance(0.5)) {
    const struts = 3 + rng.int(0, 2)
    for (let k = 0; k < struts; k++) {
      const a = (k / struts) * PI2
      hfMesh(group, new THREE.BoxGeometry(R * 0.02, domeH * 0.8, R * 0.02), mat, 'hfDomeStrut', Math.cos(a) * dR * 0.85, collarH + domeH * 0.4, Math.sin(a) * dR * 0.85)
    }
  }
  return group
}

// greeble — 6-10 shallow, low boxes + small cylinders clustered on a base
// plate, overlapping in the same low footprint. Reads as low-profile
// industrial equipment sitting on the hull.
function buildHullFeatureGreeble(rng, b) {
  const { mat, R } = b
  const group = new THREE.Group()
  group.name = 'hf:greeble'
  const baseW = R * 0.4
  const baseH = R * 0.05
  hfMesh(group, new THREE.BoxGeometry(baseW, baseH, baseW), mat, 'hfGreebleBase', 0, baseH / 2, 0)
  const n = 6 + rng.int(0, 5) // 6-10
  for (let k = 0; k < n; k++) {
    const w = R * (0.1 + rng.next() * 0.18)
    const h = R * (0.04 + rng.next() * 0.08)
    const d = R * (0.1 + rng.next() * 0.18)
    const ox = (rng.next() - 0.5) * baseW * 0.8
    const oz = (rng.next() - 0.5) * baseW * 0.8
    const y = baseH - h * 0.3
    if (rng.chance(0.7)) {
      hfMesh(group, new THREE.BoxGeometry(w, h, d), mat, 'hfGreebleBox', ox, y + h / 2, oz)
    } else {
      const cyl = hfMesh(group, new THREE.CylinderGeometry(w * 0.4, w * 0.4, h, 10), mat, 'hfGreebleCyl', ox, y + h / 2, oz)
      cyl.rotation.x = rng.next() < 0.5 ? Math.PI / 2 : 0
      cyl.rotation.z = rng.next() < 0.5 ? Math.PI / 2 : 0
    }
  }
  return group
}

// roundel — a mat bezel ring (torus) framing a flat emissive disc (glowMat, facing
// +Y), backed by a shallow mat hemisphere so it bulges out of the hull. Reads as
// an insignia/beacon.
function buildHullFeatureRoundel(rng, b) {
  const { mat, glowMat, R } = b
  const group = new THREE.Group()
  group.name = 'hf:roundel'
  const dR = R * 0.25
  const bulgeH = R * 0.09
  hfMesh(group, new THREE.SphereGeometry(dR * 1.1, 20, 8, 0, PI2, 0, Math.PI * 0.5), mat, 'hfRoundelBack', 0, bulgeH * 0.2, 0)
  const disc = hfMesh(group, new THREE.CircleGeometry(dR, 24), glowMat, 'hfRoundelDisc', 0, bulgeH + 0.001, 0)
  disc.rotation.x = -Math.PI / 2
  const bezel = hfMesh(group, new THREE.TorusGeometry(dR * 1.05, R * 0.03, 6, 24), mat, 'hfRoundelBezel', 0, bulgeH + 0.001, 0)
  bezel.rotation.x = Math.PI / 2
  return group
}

// rcsThrusters — a small mat manifold (box) with 3-4 small nozzle cones, 1-3 with
// emissive tips. Reads as attitude control.
function buildHullFeatureRcsThrusters(rng, b) {
  const { mat, glowMat, R } = b
  const group = new THREE.Group()
  group.name = 'hf:rcsThrusters'
  const mw = R * 0.24
  const mh = R * 0.14
  hfMesh(group, new THREE.BoxGeometry(mw, mh, mw), mat, 'hfRcsManifold', 0, mh / 2, 0)
  const n = 3 + rng.int(0, 2) // 3-4
  const tips = 1 + rng.int(0, 2) // 1-3
  for (let k = 0; k < n; k++) {
    const ox = (rng.next() - 0.5) * mw * 0.7
    const oz = (rng.next() - 0.5) * mw * 0.7
    const nh = R * (0.15 + rng.next() * 0.12)
    const nr = R * 0.05
    const nozzle = hfMesh(group, new THREE.CylinderGeometry(nr, nr * 0.5, nh, 8), mat, 'hfRcsNozzle', ox, mh + nh / 2, oz)
    if (k < tips) hfMesh(nozzle, new THREE.ConeGeometry(nr * 0.4, nh * 0.3, 8), glowMat, 'hfRcsTip', 0, nh / 2 + nh * 0.15, 0)
  }
  return group
}

// panelHatch — a recessed rectangular mat panel with a border frame, a small
// handle, and 4-6 rivets; optional single glowMat status light. Reads as an
// access door.
function buildHullFeaturePanelHatch(rng, b) {
  const { mat, glowMat, R } = b
  const group = new THREE.Group()
  group.name = 'hf:panelHatch'
  const w = R * 0.32
  const d = R * 0.28
  const h = R * 0.07
  const ft = R * 0.04
  // border frame (4 thin boxes on the top face)
  hfMesh(group, new THREE.BoxGeometry(w, ft, ft), mat, 'hfHatchFrameTop', 0, h + ft / 2, d / 2 - ft / 2)
  hfMesh(group, new THREE.BoxGeometry(w, ft, ft), mat, 'hfHatchFrameBottom', 0, h + ft / 2, -d / 2 + ft / 2)
  hfMesh(group, new THREE.BoxGeometry(ft, ft, d), mat, 'hfHatchFrameL', -w / 2 + ft / 2, h + ft / 2, 0)
  hfMesh(group, new THREE.BoxGeometry(ft, ft, d), mat, 'hfHatchFrameR', w / 2 - ft / 2, h + ft / 2, 0)
  // recessed panel (slightly below the frame)
  hfMesh(group, new THREE.BoxGeometry(w - ft, h * 0.5, d - ft), mat, 'hfHatchPanel', 0, h * 0.5, 0)
  // handle
  hfMesh(group, new THREE.BoxGeometry(w * 0.3, ft * 0.6, ft), mat, 'hfHatchHandle', 0, h + ft, 0)
  // rivets (4-6)
  const rivets = 4 + rng.int(0, 2)
  const spots = [
    [-w / 2 + ft, d / 2 - ft], [w / 2 - ft, d / 2 - ft],
    [-w / 2 + ft, -d / 2 + ft], [w / 2 - ft, -d / 2 + ft],
    [0, d / 2 - ft], [0, -d / 2 + ft],
  ]
  for (let k = 0; k < rivets; k++) {
    const [rx, rz] = spots[k]
    hfMesh(group, new THREE.SphereGeometry(R * 0.015, 6, 4), mat, 'hfHatchRivet', rx, h + ft * 0.5, rz)
  }
  if (rng.chance(0.5)) hfMesh(group, new THREE.BoxGeometry(R * 0.02, R * 0.02, R * 0.02), glowMat, 'hfHatchLight', w * 0.3, h + ft * 0.5, d * 0.3)
  // Recess the hatch into the hull by half its thickness.
  group.position.y -= h * 0.5
  return group
}

// lightBank — a thin mat bar with a row of 3-6 small glowMat lights. Reads as
// running lights.
function buildHullFeatureLightBank(rng, b) {
  const { mat, glowMat, R } = b
  const group = new THREE.Group()
  group.name = 'hf:lightBank'
  const barW = R * 0.4
  const barH = R * 0.06
  const barD = R * 0.1
  hfMesh(group, new THREE.BoxGeometry(barW, barH, barD), mat, 'hfLightBar', 0, barH / 2, 0)
  const n = 3 + rng.int(0, 4) // 3-6
  for (let k = 0; k < n; k++) {
    const lx = (k - (n - 1) / 2) * (barW / (n + 1))
    if (rng.chance(0.5)) {
      hfMesh(group, new THREE.SphereGeometry(barH * 0.4, 8, 6), glowMat, 'hfLight', lx, barH + barH * 0.2, 0)
    } else {
      hfMesh(group, new THREE.BoxGeometry(barW / (n * 2), barH * 0.5, barD * 0.8), glowMat, 'hfLight', lx, barH + barH * 0.25, 0)
    }
  }
  return group
}

// buildHullFeature — the MODULE_SPECS entry builder for hull features. Creates a
// per-instance sub-rng (seeded by ship seed + instance index) so instance i is
// fully determined by (seed, i) — independent of iteration order — and uses it
// for BOTH the style resolution (so `mixed` picks a reproducible type per
// instance, and the mirror twin matches) AND the geometry. Then orients + places
// the local-frame group: `nose` points +Z at the nose tip (centreline); `body`
// seats on the starboard flank normal to the surface (mirrored to port).
function buildHullFeature(rng, ctx) {
  const { mat, glowMat, hull, surface, fore } = ctx
  const cfg = ctx.params.hullFeatures
  const i = ctx.i
  const n = ctx.n ?? 1
  const t = ctx.t ?? 0.5
  const s = cfg.size ?? 1
  const irng = createRng((ctx.seed ?? 0) + i * HF_SEED_MULT)
  const style = resolveHullFeatureStyle(cfg.style, irng)
  const position = HULL_FEATURE_POSITIONS.includes(cfg.position) ? cfg.position : 'body'
  const R = Math.min(hull.beam, hull.height) * s
  const base = { mat, glowMat, hull, s, R }
  let g
  switch (style) {
    case 'antennaCluster': g = buildHullFeatureAntennaCluster(irng, base); break
    case 'dome': g = buildHullFeatureDome(irng, base); break
    case 'roundel': g = buildHullFeatureRoundel(irng, base); break
    case 'rcsThrusters': g = buildHullFeatureRcsThrusters(irng, base); break
    case 'panelHatch': g = buildHullFeaturePanelHatch(irng, base); break
    case 'lightBank': g = buildHullFeatureLightBank(irng, base); break
    case 'greeble':
    default: g = buildHullFeatureGreeble(irng, base); break
  }
  g.name = `hullFeature:${style}:${i}`
  // Clamp the embed to the feature's OWN outward extent: the raw formula
  // (up to ~0.5 for big beams) exceeds small flat features' height (panel
  // hatches / greebles are a few hundredths tall), swallowing them entirely
  // inside the hull. The feature is built with local +Y as its outward axis
  // (orientLocalFrame maps +Y -> the surface normal), so the bbox's +Y extent
  // is how far it protrudes when seated flush.
  g.updateMatrixWorld(true)
  const featBox = new THREE.Box3().setFromObject(g)
  const outward = featBox.isEmpty() ? 0 : Math.max(0, featBox.max.y)
  const rawEmbed = Math.max(0.1, 0.05 * s * Math.min(hull.beam, hull.height))
  const embed = Math.min(rawEmbed, Math.max(0.02, outward * 0.35))
  if (position === 'nose') {
    // Nose: orient local +Y -> +Z (forward); seat the base just inside the nose
    // tip so the feature protrudes forward. Centreline (excluded from the mirror).
    orientLocalFrame(g, new THREE.Vector3(0, 0, 1))
    g.position.set(0, 0, fore.z - embed)
    g.userData.isCentreline = true
  } else {
    // Body: a deterministic starboard-half angle spread by instance index (i) and
    // a z from the instance's t — both indexed by instance, giving a diagonal
    // stagger across the flank. The port mirror comes from generateModules.
    const thetaMin = -Math.PI / 2 + 0.15
    const thetaMax = Math.PI / 2 - 0.15
    const theta = n > 1 ? thetaMin + (thetaMax - thetaMin) * (i / (n - 1)) : 0
    const z = lerp(-hull.length * 0.45, fore.z * 0.9, t)
    const r = surface.surfaceRadiusAt(theta, z)
    const normal = hullFeatureNormal(theta, z, surface, hull)
    orientLocalFrame(g, normal)
    g.position.set(Math.cos(theta) * r, Math.sin(theta) * r, z).addScaledVector(normal, -embed)
  }
  return g
}

const MODULE_SPECS = [
  { key: 'bridge', build: buildBridge, min: 0 },
  // The other multi-style families (bridge / commandSpike / sensorMast /
  // antenna / hangar) are also always built as individual groups for the same
  // reason: their styles are distinct multi-part, multi-material geometries.
  { key: 'commandSpike', build: buildCommandSpike, min: 0.15 },
  // weapons is not instanced: its three styles are distinct multi-part,
  // multi-material groups (see buildWeapon*), which do not batch into
  // InstancedMesh — +Z-alignment correctness + distinctness over the draw-call
  // win.
  { key: 'weapons', build: buildWeapon, min: 0.3 },
  // Nacelles are the ship's propulsion (the unified nacelle/engine system) —
  // every ship has them, so they're essential (min 0): always present when
  // enabled, not density-ramped.
  { key: 'nacelles', build: buildNacelle, min: 0 },
  { key: 'sensorMast', build: buildSensorMast, min: 0.45 },
  { key: 'antenna', build: buildAntenna, min: 0.5 },
  { key: 'hangar', build: buildHangar, min: 0.6 },
  // Hull features: flavour equipment, not the silhouette. Ramped like the other
  // non-essential modules (min 0.3): present when enabled and density is high
  // enough, count scaling with density.
  { key: 'hullFeatures', build: buildHullFeature, min: 0.3 },
]

function moduleCount(key, p, density, maxCount) {
  if (!p.enabled) return 0
  const spec = MODULE_SPECS.find((s) => s.key === key)
  if (spec && density < spec.min) return 0
  if (maxCount <= 0) return 0
  // Essentials (min <= 0) are always present when enabled.
  if (spec && spec.min <= 0) return Math.max(1, Math.round(maxCount))
  // Others: ramp 0 -> maxCount as density rises from the module's min to 1.
  const span = Math.max(1e-6, 1 - spec.min)
  const frac = clamp((density - spec.min) / span, 0, 1)
  return Math.round(frac * maxCount)
}

// Deterministic normalized z (0..1, fore-ward) for the `count` instances of a
// module, spread across the hull length. No per-instance jitter: the
// strong-symmetry bias places instances on a symmetric grid (paired counts +
// mirrored placement, see generateModules) so jitter would break the mirror.
//
// The spread is COUNT-DEPENDENT: a single instance sits at midship (its own
// mirror), while 2+ instances spread across a range that SHRINKS as the count
// grows. This keeps the outermost instances away from the nose (t=1) and tail
// (t=0) so modules don't cluster at the tapered ends — the extreme positions
// are reserved for single instances (nose / back / belly, which the per-builder
// placement snaps to the tips).
function instanceTs(count, key, _rng) {
  const base = {
    commandSpike: [0.6, 0.85],
    // Nacelles are biased toward MIDSHIP, away from the nose and stern tapers.
    // The spread keeps pods on the full-girth flank rather than the tapered
    // ends (where the hull retreats and the flange can lose contact). The
    // pod-length clamp in buildNacelle reads this spread.
    nacelles: [0.2, 0.7],
    weapons: [0.2, 0.85],
    sensorMast: [0.3, 0.8],
    antenna: [0.25, 0.9],
    // Hull features span a wide band (the default would cluster them midship).
    hullFeatures: [0.08, 0.92],
  }
  const [a0, b0] = base[key] ?? [0.2, 0.8]
  // A single instance sits at midship. For 2+, shrink the spread so the
  // outermost instances stay off the nose/tail; the band narrows as the count
  // grows (the central band is where multiple instances live).
  let a = a0
  let b = b0
  if (count > 1) {
    const shrink = 1 / count
    const mid = (a0 + b0) / 2
    const half = ((b0 - a0) / 2) * (1 - shrink)
    a = mid - half
    b = mid + half
  }
  const ts = []
  for (let i = 0; i < count; i++) {
    const t = count === 1 ? (a + b) / 2 : a + ((b - a) * i) / (count - 1)
    ts.push(clamp(t, 0, 1))
  }
  return ts
}

export const MODULE_CATALOG = {
  bridge: buildBridge,
  commandSpike: buildCommandSpike,
  nacelles: buildNacelle,
  weapons: buildWeapon,
  sensorMast: buildSensorMast,
  antenna: buildAntenna,
  hangar: buildHangar,
  hullFeatures: buildHullFeature,
}

export function generateModules(
  params = {},
  hullInfo = {},
  { material = null, hullGroup = null, color = null, glowColor = null, accent = null, seed = 0 } = {}
) {
  const group = new THREE.Group()
  group.name = 'modules'

  const rng = createRng(seed)
  const beam = hullInfo.beam ?? DEFAULT_BEAM
  const height = hullInfo.height ?? DEFAULT_HEIGHT
  const length = hullInfo.length ?? DEFAULT_LENGTH
  const hull = {
    beam,
    height,
    length,
    noseZ: hullInfo.noseZ ?? length / 2,
    sternZ: hullInfo.sternZ ?? -length / 2,
    archetype: hullInfo.archetype ?? 'blocky',
    // Marks a freeform (skin) hull so buildHullFeature answers its surface
    // normal from the radial direction (see hullFeatureNormal).
    freeform: !!hullInfo.freeform,
  }

  // FIT GUARD: query the hull's real surface so module bases are seated on it
  // (not the envelope). `hullGroup` is optional — when absent (backward
  // compatible) the query falls back to the anchor/envelope estimates.
  const surface = makeSurfaceQuery(hullGroup, hullInfo)

  const mat = material ?? defaultMaterial()
  // The ship's single emissive colour (palette[3]) drives every glowing part:
  // the shared window glow, the per-module glows (command spike / sensor mast /
  // antenna / hangar), the engine glows, the weapon tips, and the glass tints.
  // One colour per ship = a coherent light signature.
  const glowMat = makeGlowMaterial(glowColor)
  // Component variant materials: 3 variants derived from the hull base colour
  // with distinct hue/saturation/brightness shifts. Module types are assigned
  // to variants by index so paired components (same type) share the same
  // variant. When no palette is provided, all modules use the shared mat.
  const variants = []
  if (color) {
    for (let vi = 0; vi < 3; vi++) {
      const v = mat.clone()
      v.color = new THREE.Color(varyModuleTone(rng, color, 0.25))
      variants.push(v)
    }
  }
  const variantFor = (idx) => (variants.length ? variants[idx % variants.length] : mat)

  const top = resolveAnchor(hullInfo.anchors, 'top', new THREE.Vector3(0, height / 2, 0))
  const bottom = resolveAnchor(hullInfo.anchors, 'bottom', new THREE.Vector3(0, -height / 2, 0))
  const port = resolveAnchor(hullInfo.anchors, 'port', new THREE.Vector3(-beam / 2, 0, 0))
  const starboard = resolveAnchor(hullInfo.anchors, 'starboard', new THREE.Vector3(beam / 2, 0, 0))
  const fore = resolveAnchor(
    hullInfo.anchors,
    'fore',
    new THREE.Vector3(0, height / 2, hull.noseZ)
  )
  const aft = resolveAnchor(
    hullInfo.anchors,
    'aft',
    new THREE.Vector3(0, height / 2, hull.sternZ)
  )

  const density = clamp(params.density ?? 0.5, 0, 1)
  const ctxBase = { mat, glowMat, hull, top, bottom, port, starboard, fore, aft, params, surface, glowColor, color, accent, seed, hullGroup, hullInfo }

  // Strong-symmetry bias: paired modules are built as a single "half" group and
  // then mirrored across the hull centreline (X) to their port twin. Modules
  // that sit on the centreline (bridge / command spike / sensor mast / antenna /
  // hangar) are flagged userData.isCentreline by their builder and are excluded
  // from the mirror. The per-builder placement is jitter-free (see instanceTs)
  // so the mirror is exact.
  // hullFeatures is paired (body features are mirrored across the centreline)
  // EXCEPT in the 'nose' special-case below, which forces a single centreline
  // feature (hfNose) so the nose feature is not doubled onto itself.
  const PAIRED = new Set(['nacelles', 'weapons', 'hullFeatures'])
  const moduleGroup = new THREE.Group()
  moduleGroup.name = 'modules:half'

  for (const spec of MODULE_SPECS) {
    const p = params[spec.key] ?? {}
    let maxCount =
      spec.key === 'bridge' || spec.key === 'commandSpike'
        ? Math.max(1, p.count ?? 1)
        : Math.max(0, p.count ?? 0)
    // Weapon count caps (reduce the INSTANCE count, not just per-instance
    // placement):
    //   chin/nose: tight single-point zones; cap at 2 so a high count doesn't
    //     degenerate into overlapping guns.
    //   disc belly: thin keel edge (not a broad flat bottom); cap at 1 so
    //     multiple weapons don't read as cluttered.
    if (spec.key === 'weapons') {
      if (p.position === 'chin' || p.position === 'nose') {
        maxCount = Math.min(maxCount, 2)
      } else if (p.position === 'belly' && hull.archetype === 'disc') {
        maxCount = Math.min(maxCount, 1)
      }
    }
    // Hull-feature nose: a single nose-tip feature (not a line of them). Cap the
    // instance count at 1; the placement is fixed at the nose tip in
    // buildHullFeature.
    const hfNose = spec.key === 'hullFeatures' && (p.position ?? 'body') === 'nose'
    if (hfNose) maxCount = 1
    let count = moduleCount(spec.key, p, density, maxCount)
    // The nose feature bypasses the 0->1 density ramp (which would only reach 1
    // near density ≈ 0.65): it is placed whenever enabled and above the min
    // density, so a nose feature is reliably present when asked for.
    if (hfNose) count = (p.enabled && density >= spec.min) ? 1 : 0
    if (count <= 0) continue

    // Nacelle count depends on the mount:
    //   waist -> a single pair (count 2) of LONG pods on the midship flank; the
    //            extra length comes from buildNacelle, not from more instances.
    //            The waist is NOT mirrored (it's a fixed pair, not a paired
    //            module), so count 2 gives exactly 2 world pods.
    //   aft   -> a ring of pods around the stern, whose NUMBER is capped by the
    //            real stern girth so the bank never overlaps (see aftPodRadius);
    //            the radius is clamped to the same fit in buildNacelle.
    let waistSingle = false
    if (spec.key === 'nacelles') {
      if (p.mount === 'waist') {
        // One pair: a single pod in the half-group (placed at +X by buildNacelle)
        // mirrored to the -X twin, giving exactly 2 world pods. Cap at 1 and skip
        // the paired even-count forcing (waistSingle) so buildCount stays 1.
        count = Math.min(count, 1)
        waistSingle = count > 0
      } else if (p.mount === 'aft') {
        const sternGirth = surface.girthAt(aft.z)
        const requestedRadius = Math.min(hull.beam, hull.height) * AFT_POD_RADIUS_FRAC * (p.size ?? 1)
        // Cap the per-side count (n) at 8 AND at the count that fits the stern
        // girth at the requested radius (the radius is clamped to the same fit in
        // buildNacelle), so the 2n-pod bank never overlaps.
        count = clamp(count, 1, 8)
        count = Math.min(count, maxAftN(sternGirth, requestedRadius))
      }
    }

    // Belly weapons sit on the centreline (not mirrored), so they don't need
    // the even-count forcing that paired modules use. Skip the pairing for belly
    // so count N yields exactly N instances (no doubling to the next even).
    const bellySingle = spec.key === 'weapons' && p.position === 'belly'
    // The waist nacelle is a single fixed pair (one pod per side), not a paired
    // module: skip the even-count forcing so count 1 yields buildCount 1 (one
    // pod in the half-group, mirrored to its twin).
    const paired = PAIRED.has(spec.key) && !waistSingle && !bellySingle && !hfNose
    // For paired modules, the config's `count` is the TOTAL number of instances
    // (e.g. 4 = 2 per side). The half-group holds one side, so divide by 2 to
    // get the per-side count. The mirror handles the symmetry — no even-count
    // forcing is needed (an odd per-side count is fine: 3 per side × 2 = 6).
    const perSide = paired ? Math.max(1, Math.ceil(count / 2)) : count
    // Centreline modules (non-paired, odd count) carry one instance on the
    // centreline (its own mirror) plus an even number off-centre.
    const centreline = !paired && count % 2 === 1
    const buildCount = centreline ? count - 1 : perSide
    const evenCount = buildCount

    const ts = instanceTs(evenCount, spec.key, rng)

    // Assign a variant material to this module type (by spec index).
    const modMat = variantFor(MODULE_SPECS.indexOf(spec))

    for (let i = 0; i < evenCount; i++) {
      // Pass the actual per-side instance count so ring mounts (aft) can spread
      // their slots across the built count, not the raw config count.
      const ctx = { ...ctxBase, mat: modMat, i, t: ts[i], n: evenCount }
      const g = spec.build(rng, ctx)
      if (g) moduleGroup.add(g)
    }

    if (centreline) {
      // A single instance on the centreline (t=0.5), which is its own mirror.
      const ctx = { ...ctxBase, mat: modMat, i: 0, t: 0.5 }
      const g = spec.build(rng, ctx)
      if (g) moduleGroup.add(g)
    }
  }

  // Mirror the half-group across the centreline to produce the symmetric pair.
  // Centreline modules (flagged via userData.isCentreline) are excluded from
  // the mirror: they sit on the hull's centreline and would overlap with their
  // own mirror twin.
  const mirrored = new THREE.Group()
  mirrored.name = 'modules:mirror'
  mirrored.scale.x = -1
  for (const child of moduleGroup.children) {
    if (child.userData?.isCentreline) {
      // Centreline module: add to the mirror group without flipping (it's
      // already symmetric). Actually, just skip it — it's already in
      // moduleGroup which is added to the ship.
      continue
    }
    const clone = child.clone()
    mirrored.add(clone)
  }
  group.add(moduleGroup)
  if (mirrored.children.length > 0) group.add(mirrored)

  return group
}
