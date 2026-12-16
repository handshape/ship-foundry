import * as THREE from 'three'
import { normalizeConfig, randomFromSchema } from './config.js'
import { createRng } from './rng.js'
import { generateHull, SKIN_ARCHETYPES, groupEnvelope } from './hull.js'
import { generateSecondary } from './secondary.js'
import { generateShell } from './shell.js'
import { generateWings } from './wings.js'
import { generateModules } from './modules.js'
import { generateTextures, createShipMaterial } from '../textures/index.js'
import {
  SURFACE_ROLES,
  SURFACE_ROLE_DEFS,
  resolveRoleTexture,
  roleMaterialOptions,
  ROLE_VARIANT_SALT,
  ROLE_INSTANCE_SALT,
} from '../textures/roles.js'

// TOP-LEVEL SHIP GENERATOR — the deterministic spine (SP-02).
//
// Contract:
//   generateShip(config, seed?) -> { group: THREE.Group, config }
//     - `config` is a plain, JSON-serializable ShipConfig (see config.js).
//     - `seed` (optional) overrides `config.seed`; the effective seed drives the
//       seeded RNG. The returned `config` is the normalized, authoritative one.
//     - `group` is a THREE.Group; forward axis is +Z, origin at ship center.
//     - Deterministic: same config + seed -> identical node names, positions,
//       and material colors. All randomness flows from createRng(effectiveSeed).
//     - PURE: it renders the config it is given and never re-resolves the
//       aesthetic. Aesthetic range resolution is a one-time "new ship" step
//       (see applyAesthetic / randomConfig), so manual edits to the working
//       config survive regeneration.
//   randomConfig(seed) -> ShipConfig
//     - produce a complete, valid config from a seed (placeholder aesthetic).
//   disposeGroup(group) -> dispose geometries/materials (safe on shared mats).
//
// Composition: normalizeConfig -> generateHull -> generateTextures -> build
// shared MeshStandardMaterial -> generateModules (hull-local, shared material)
// -> assemble +Z-forward Group.

export function generateShip(config = {}, seed) {
  const effectiveSeed = seed !== undefined ? seed : config?.seed ?? 0
  const cfg = normalizeConfig({ ...config, seed: effectiveSeed })

  // Hull geometry + placement info (dimensions + surface anchors). The seed is
  // passed so the skin archetypes (pod/slug/cluster/twinSkin/insectSkin) can
  // derive their seeded wobble/meander/lobes; non-skin archetypes ignore it.
  const hull = generateHull(cfg.hull, { seed: effectiveSeed })

  // Procedural surface maps -> PBR materials, per SURFACE ROLE. `setFor(role,
  // idx)` returns a memoized { maps, hullMat } set for a (role, instance index):
  //   - The primary hull's `full` role reproduces today's EXACT generateTextures
  //     call (base texture params + the bare effectiveSeed) so the no-op default
  //     is byte-identical to before the layered system landed.
  //   - Every other (role, idx) uses a role-resolved texture set (the role's
  //     feature overrides + `variantSize`) on a SALTED variant seed, so layers
  //     with the same role but different instances get distinct-but-family
  //     detail. Phase B/C reuse this for secondary-hull and shell roles.
  // Two materials come from the primary set: hullMaterial (emissive map on) and
  // moduleMaterial (emissive map off), sharing the primary's maps.
  const glowColor = cfg.texture.palette?.[3] ?? null
  const setCache = new Map()
  function setFor(role, idx) {
    const key = `${role}:${idx}`
    if (setCache.has(key)) return setCache.get(key)
    const def = SURFACE_ROLE_DEFS[role] ?? SURFACE_ROLE_DEFS.full
    const isPrimaryFull = role === 'full' && idx === 0 && cfg.hull.surfaceRole === 'full'
    const base = { ...cfg.texture, color: cfg.texture.palette?.[0] }
    const params = isPrimaryFull
      ? { ...base, seed: effectiveSeed } // EXACTLY today's call
      : {
          ...resolveRoleTexture(base, def, idx === 0 && role === 'full' ? cfg.texture.size : cfg.texture.variantSize),
          seed: (effectiveSeed + ROLE_VARIANT_SALT + SURFACE_ROLES.indexOf(role) * 104729 + idx * ROLE_INSTANCE_SALT) >>> 0,
        }
    const maps = generateTextures(params)
    const hullMat = createShipMaterial(maps, { emissive: glowColor, ...roleMaterialOptions(def, cfg.texture.palette) })
    const entry = { maps, hullMat }
    setCache.set(key, entry)
    return entry
  }
  const primarySet = setFor(cfg.hull.surfaceRole ?? 'full', 0)
  const hullMaterial = primarySet.hullMat
  const moduleMaterial = createShipMaterial(primarySet.maps, { emissive: null })

  // Secondary hulls (layered system): real mini-hulls seated on the primary's
  // surface. Off by default -> empty (a no-op for existing ships). Each mini
  // inherits the primary's shape params (cfg.hull) so the set reads as one family.
  const secondary = generateSecondary(cfg.secondary, hull.info, cfg.hull, hull.group, {
    seed: effectiveSeed,
  })

  // Module placement target: the COMBINED hull group (primary + secondaries) when
  // secondaries exist, so superstructure seats against the full composition. A
  // twin primary keeps its own info/group — the twin surfaceRadiusAt derives tube
  // geometry from hullInfo.beam, which a combined beam would break (secondaries
  // still render; they just don't host module placement).
  let targetInfo = hull.info
  let targetGroup = null
  if (secondary.groups.length && hull.info.archetype !== 'twin') {
    const combined = new THREE.Group()
    combined.add(hull.group, ...secondary.groups)
    combined.updateWorldMatrix(true, true)
    const env = groupEnvelope(combined, {
      length: hull.info.length,
      beam: hull.info.beam,
      height: hull.info.height,
    })
    targetInfo = {
      length: env.foreZ - env.aftZ,
      beam: env.starX - env.portX,
      height: env.topY - env.bottomY,
      noseZ: env.foreZ,
      sternZ: env.aftZ,
      archetype: hull.info.archetype,
      body: 'combined',
      freeform: hull.info.freeform,
      anchors: env.anchors,
    }
    targetGroup = combined
  }

  // Shell (layered system): an optional outer fairing wrapping the combined
  // composition. Off by default -> null (a no-op for existing ships). It is built
  // from the combined envelope BEFORE the modules so superstructure can seat on
  // the shell surface (towers rise off the fairing). The seed drives the shell's
  // dedicated offset rng (the partial-envelopment Z/Y shift), independent of the
  // ship rng.
  const shell = generateShell(cfg.shell, {
    hullGroup: targetGroup ?? hull.group,
    info: targetInfo,
    seed: effectiveSeed,
  })

  // Wings (layered system): 0-2 mirror-symmetric wing pairs mounted on the
  // hull's flanks. Off by default -> empty (a no-op for existing ships). The
  // wings seat on the HULLS (the combined target, the same args the shell
  // receives), NOT the shell — the root always has solid hull to embed into,
  // and modules keep seating on the shell/hull as today (wings are thin
  // appendages, not a module seat target). The role material is computed ONLY
  // when enabled (a disabled wing never burns a texture set); one shared set
  // (idx 0) for all wing solids. The builder assigns materials itself (the
  // attachments carry their own glow/accent materials), so the spine never
  // traverses wing groups for materials.
  const wingRoleMat = cfg.wings.enabled ? setFor(cfg.wings.surfaceRole, 0).hullMat : null
  const wings = generateWings(cfg.wings, {
    hullGroup: targetGroup ?? hull.group,
    info: targetInfo,
    seed: effectiveSeed,
    roleMaterial: wingRoleMat,
    glowColor,
    accent: cfg.texture.palette?.[2] ?? null,
  })

  // Module placement target: when the shell is on, the UNION of the hulls and
  // the shell — modules seat against whichever surface is outermost. The shell
  // is offset from the hulls by design (partial envelopment), so the hull
  // protrudes past the fairing on one side; seating against the shell ALONE
  // buries modules in the protruding hull (measured: bridge cages 100% inside).
  // The union is a TEMPORARY group: the final group.add() calls reparent its
  // children out, so it never appears in the ship graph. Without a shell, the
  // target is the combined hulls (or the primary when there are no
  // secondaries). The shell's dense tessellation fills every z-bin, so the fit
  // guard's surface query is well-populated.
  let seatInfo = targetInfo
  let seatGroup = targetGroup ?? hull.group
  if (shell) {
    const union = new THREE.Group()
    union.add(targetGroup ?? hull.group, shell.group)
    union.updateWorldMatrix(true, true)
    const env = groupEnvelope(union, {
      length: targetInfo.length,
      beam: targetInfo.beam,
      height: targetInfo.height,
    })
    seatInfo = {
      length: env.foreZ - env.aftZ,
      beam: env.starX - env.portX,
      height: env.topY - env.bottomY,
      noseZ: env.foreZ,
      sternZ: env.aftZ,
      archetype: 'shell',
      body: shell.info.body,
      freeform: true,
      anchors: env.anchors,
    }
    seatGroup = union
  }

  // Modules in hull-local space, using the windowless material. The seat group
  // (shell, or the combined hulls, or the primary) is passed so the fit guard can
  // query the real surface and seat every module base on it; the hull base colour
  // is passed so each module type gets a mildly varied tone (same family, subtle
  // hue/sat/brightness). Backward compatible: if a caller omits them, the guard
  // falls back to anchor/envelope estimates.
  const moduleGroup = generateModules(cfg.modules, seatInfo, {
    material: moduleMaterial,
    hullGroup: seatGroup,
    color: cfg.texture.palette?.[0] ?? null,
    glowColor,
    accent: cfg.texture.palette?.[2] ?? null,
    seed: effectiveSeed,
  })

  // The hull is a Group of one or more body meshes (lofted, disc, wedge,
  // segmented, or a composite of tubes + crossbeam). Assign the hull material
  // (with the window emissive map) to every hull mesh.
  hull.group.traverse((o) => {
    if (o.isMesh) o.material = hullMaterial
  })
  hull.group.name = 'hull'

  // Assign each secondary wrapper its material. `inherit` reuses the primary's
  // maps with a material-only variant (zero extra texture generation); `variant`
  // uses the secondary role's own texture set (memoized per instance by setFor).
  const secRole = cfg.secondary.surfaceRole
  const inheritMat =
    cfg.secondary.textureMode === 'inherit' && secondary.groups.length
      ? createShipMaterial(primarySet.maps, {
          emissive: glowColor,
          metalness: 0.8,
          normalScale: 0.7,
          color: cfg.texture.palette?.[1] ?? '#5b6472',
        })
      : null
  secondary.groups.forEach((g, i) => {
    const mat = cfg.secondary.textureMode === 'inherit' ? inheritMat : setFor(secRole, i).hullMat
    g.traverse((o) => {
      if (o.isMesh) o.material = mat
    })
  })

  // Shell material: the shell's surface role (memoized per-role set).
  if (shell) {
    const shellMat = setFor(cfg.shell.surfaceRole ?? 'fairing', 0).hullMat
    shell.group.traverse((o) => {
      if (o.isMesh) o.material = shellMat
    })
  }

  const group = new THREE.Group()
  group.name = 'ship'
  group.add(hull.group)
  for (const g of secondary.groups) group.add(g)
  if (shell) group.add(shell.group)
  // Wing groups: the builder already assigned every material (solids -> the
  // role material, attachments -> their own glow/accent materials), so no
  // spine traverse here.
  for (const g of wings.groups) group.add(g)
  group.add(moduleGroup)

  // Re-center (layered system): when secondaries, a shell, or wings are present
  // the composition's bbox center drifts off the origin, so shift the assembled
  // ship so its visual center sits at the origin (a stable camera reframe).
  // Never applied at the default (all off) -> no shift, no-op.
  if (secondary.groups.length || shell || wings.groups.length) {
    group.updateWorldMatrix(true, true)
    const box = new THREE.Box3().setFromObject(group)
    if (!box.isEmpty()) {
      const center = box.getCenter(new THREE.Vector3())
      group.position.sub(center)
    }
  }

  if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('debug')) {
    const m = cfg.modules
    const t = cfg.texture
    console.group(`[ship] seed=${cfg.seed} aesthetic=${cfg.aesthetic}`)
    console.log(`hull: ${cfg.hull.archetype} ${cfg.hull.length}x${cfg.hull.beam}x${cfg.hull.height} ${cfg.hull.crossSection}`)
    const sc = cfg.secondary
    console.log(`secondary: enabled=${sc.enabled} count=${sc.count} layout=${sc.layout} mode=${sc.archetypeMode} scale=${sc.scale} role=${sc.surfaceRole} tex=${sc.textureMode}`)
    if (secondary.infos.length) {
      console.log(`  secondaries: ${secondary.infos.map((inf, i) => `#${i}:${inf.archetype}`).join(' ')}`)
    }
    const sh = cfg.shell
    console.log(`shell: enabled=${sh.enabled} type=${sh.type} offset=${sh.offset} smoothness=${sh.smoothness} sym=${sh.symmetry} zOff=${sh.zOffset} yOff=${sh.yOffset} role=${sh.surfaceRole}`)
    const wg = cfg.wings
    console.log(`wings: enabled=${wg.enabled} pairs=${wg.pairs} span=${wg.span} chord=${wg.rootChord}->${wg.tipChord} sweep=${wg.sweep} dihedral=${wg.dihedral} curve=${wg.curvature} thick=${wg.thickness} tipShape=${wg.tipShape} mount=${wg.mountZ}/${wg.mountY} surface=${wg.surface} role=${wg.surfaceRole} tip=${wg.tip}(${wg.tipSize}) pods=${wg.pods}/${wg.podSide}/${wg.podCount} guns=${wg.surfaceWeapons}`)
    if (SKIN_ARCHETYPES.includes(cfg.hull.archetype)) {
      console.log(`  skin: wobble=${cfg.hull.skinWobble} ripple=${cfg.hull.skinRipple} lobes=${cfg.hull.lobeCount} lobeSize=${cfg.hull.lobeSize}`)
    }
    console.log(`palette: ${t.palette?.join(' ')}`)
    // Bridge
    const b = m.bridge
    if (b) console.log(`  bridge: enabled=${b.enabled} size=${b.size} style=${b.style} pos=${b.position}`)
    // Nacelles
    const nc = m.nacelles
    if (nc) {
      const len = nc.mount === 'pylon' ? 'long' : nc.mount === 'aft' ? 'stubby' : 'waist-long'
      console.log(`  nacelles: enabled=${nc.enabled} mount=${nc.mount} (${len}) type=${nc.type} count=${nc.count} size=${nc.size} strut=${nc.strut} lift=${nc.lift} angle=${nc.angle} tail=${nc.tail}`)
    }
    // Other modules (generic)
    for (const k of ['commandSpike', 'weapons', 'sensorMast', 'antenna', 'hangar', 'hullFeatures']) {
      const v = m[k]
      if (!v || typeof v !== 'object') continue
      const parts = [`enabled=${v.enabled}`]
      if (v.count != null) parts.push(`count=${v.count}`)
      if (v.style != null) parts.push(`style=${v.style}`)
      if (v.position != null) parts.push(`pos=${v.position}`)
      if (v.size != null) parts.push(`size=${v.size}`)
      if (v.height != null) parts.push(`height=${v.height}`)
      console.log(`  ${k}: ${parts.join(' ')}`)
    }
    console.log(`texture: greebles=${t.greebles?.enabled}/${t.greebles?.density} wear=${t.wear?.enabled}/${t.wear?.amount} stripes=${t.stripes?.enabled}/${t.stripes?.count} emblem=${t.emblem?.style} windows=${t.windows?.enabled}/${t.windows?.density}`)
    console.groupEnd()
  }

  return { group, config: cfg }
}

export function randomConfig(seed = 0) {
  const rng = createRng(seed)
  // Draw every field from the schema, then pin the seed to the argument so the
  // returned config reproduces itself via generateShip(config, config.seed).
  const raw = randomFromSchema(rng)
  return normalizeConfig({ ...raw, seed })
}

// Dispose geometries + materials + material texture maps in a group. Safe to
// call on shared materials/maps (dispose is idempotent). Disposing the maps
// (previously leaked) matters now that per-role sets multiply the texture count.
export function disposeGroup(group) {
  group.traverse((o) => {
    o.geometry?.dispose?.()
    const m = o.material
    const mats = Array.isArray(m) ? m : m ? [m] : []
    for (const mm of mats) {
      for (const k of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap']) {
        mm[k]?.dispose?.()
      }
      mm.dispose?.()
    }
  })
}
