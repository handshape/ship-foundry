// SURFACE ROLES (layered hull system).
//
// A "surface role" is a named material identity: a set of texture-feature
// overrides + which height sources feed the normal map (`height`) + an emissive
// pattern (`emissive`) + PBR material scalars. Roles are assigned per hull layer
// (primary hull / secondary hulls / shell) and each layer's texture set is
// produced by the EXISTING generateTextures pipeline with the role's overrides
// and a salted variant seed — so no new rendering code is needed for variants.
//
// This module is a PURE LEAF: no imports (not even three). It is imported by
// BOTH config.js (for the SURFACE_ROLES choice enum, at module top level in a
// const initializer) and textures/index.js (for the data + helpers). Keeping it
// import-free avoids the TDZ trap that a config.js -> textures/index.js import
// would trigger (textures' top level reads DEFAULT_PALETTE from a partially
// evaluated config.js). All values here are plain JSON-serializable data plus
// pure string/number helpers — the `color` a role material uses is returned as
// a hex STRING; createShipMaterial (which imports three) turns it into a Color.

// Seed salts for the per-role / per-instance texture variant streams (the spine
// adds these to the effective seed when generating a non-primary role's set).
export const ROLE_VARIANT_SALT = 0x524f4c45 // 'ROLE'
export const ROLE_INSTANCE_SALT = 7919

// The role ids (the schema choice enum). Order matters: it is the index used to
// salt each role's variant seed, so keep it stable.
export const SURFACE_ROLES = [
  'full',
  'plating',
  'fairing',
  'armor',
  'raw',
  'organic',
  'porcelain',
  'thermal',
]

// Role definitions. Each is:
//   texture:    per-layer field overrides. A field value of { mul: n } multiplies
//               the base texture's field; anything else REPLACES it.
//   height:     which normal-map sources contribute relief. 'auto' = the normal
//               map's current enabled-gates (today's behavior); an array lists
//               the exact sources ('panels' | 'greebles' | 'scratches' | 'organic').
//   emissive:   the emissive-map pattern ('windows' | 'none' | 'strip' | 'organelles').
//   material:   createShipMaterial option subset (metalness / roughness /
//               clearcoat / clearcoatRoughness / normalScale / emissiveIntensity)
//               plus tint directives: tintSlot (palette slot index), tintLighten
//               (lerp toward white by this fraction), tintDarken (multiply by
//               1 - this fraction). The tint directives are consumed (not passed
//               to the material) by roleMaterialOptions, which folds them into a
//               `color` hex string.
export const SURFACE_ROLE_DEFS = {
  full: {
    texture: {},
    height: 'auto',
    emissive: 'windows',
    material: {},
  },
  plating: {
    texture: {
      windows: { enabled: false },
      emblem: { enabled: false },
      greebles: { density: { mul: 0.4 } },
      panelLines: { weight: { mul: 1.4 } },
    },
    height: ['panels', 'scratches'],
    emissive: 'none',
    material: { metalness: 0.8, normalScale: 0.7, tintSlot: 1, emissiveIntensity: 0.5 },
  },
  fairing: {
    texture: {
      greebles: { enabled: false },
      windows: { enabled: false },
      stripes: { enabled: false },
      emblem: { enabled: false },
      panelLines: { weight: { mul: 0.35 } },
      wear: { amount: { mul: 0.3 } },
    },
    height: ['panels'],
    emissive: 'none',
    material: { clearcoat: 0.9, clearcoatRoughness: 0.1, roughness: 0.4, normalScale: 0.2 },
  },
  armor: {
    texture: {
      windows: { enabled: false },
      emblem: { enabled: false },
      greebles: { density: { mul: 0.3 } },
      panelLines: { weight: { mul: 1.5 } },
      wear: { amount: { mul: 1.6 } },
    },
    height: ['panels', 'scratches'],
    emissive: 'none',
    material: { metalness: 0.9, roughness: 0.8, clearcoat: 0, tintSlot: 1, tintDarken: 0.25 },
  },
  raw: {
    texture: {
      greebles: { enabled: false },
      windows: { enabled: false },
      wear: { enabled: false },
      stripes: { enabled: false },
      emblem: { enabled: false },
      organic: { enabled: false },
      panelLines: { weight: { mul: 0.2 } },
    },
    height: [],
    emissive: 'none',
    material: { metalness: 0.95, roughness: 0.85, clearcoat: 0 },
  },
  organic: {
    texture: {
      organic: { enabled: true },
      panelLines: { enabled: false },
      greebles: { enabled: false },
      stripes: { enabled: false },
      emblem: { enabled: false },
    },
    height: ['organic'],
    emissive: 'organelles',
    material: { metalness: 0.2, roughness: 0.8, clearcoat: 0.15, tintSlot: 2, emissiveIntensity: 0.8 },
  },
  porcelain: {
    texture: {
      greebles: { enabled: false },
      stripes: { enabled: false },
      emblem: { enabled: false },
      panelLines: { weight: { mul: 0.15 } },
      wear: { amount: { mul: 0.2 } },
    },
    height: [],
    emissive: 'none',
    material: { metalness: 0.15, roughness: 0.3, clearcoat: 0.8, tintLighten: 0.5 },
  },
  thermal: {
    texture: {
      panelLines: { weight: { mul: 1.2 } },
      greebles: { density: { mul: 1.3 } },
      wear: { amount: { mul: 1.2 } },
    },
    height: ['panels', 'greebles'],
    emissive: 'strip',
    material: { metalness: 0.6, tintSlot: 2, tintDarken: 0.1, emissiveIntensity: 1.2 },
  },
}

// --- pure helpers --------------------------------------------------------------

// Parse a hex colour to an [r, g, b] (0..255) triple. Unparseable -> white.
function hexToRgb(hex) {
  const h = String(hex || '').replace('#', '').trim()
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h.padEnd(6, '0')
  const n = parseInt(full.slice(0, 6), 16)
  if (!Number.isFinite(n)) return [255, 255, 255]
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

// [r, g, b] (0..255) -> a '#rrggbb' hex string (clamped).
function rgbToHex(r, g, b) {
  const byte = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')
  return `#${byte(r)}${byte(g)}${byte(b)}`
}

// Deep-clone `base` (a plain texture params object), set `size`, apply `def.texture`
// (a field value `{ mul }` multiplies the base value, anything else replaces it),
// then set `height` and `emissivePattern` from the role def. Returns a fresh
// params object suitable for generateTextures (which normalizes it).
export function resolveRoleTexture(base, def, size) {
  const out = JSON.parse(JSON.stringify(base ?? {}))
  if (size !== undefined) out.size = size
  const tex = def?.texture
  if (tex && typeof tex === 'object') {
    for (const [layer, fields] of Object.entries(tex)) {
      if (!fields || typeof fields !== 'object') continue
      if (!out[layer] || typeof out[layer] !== 'object' || Array.isArray(out[layer])) out[layer] = {}
      for (const [field, val] of Object.entries(fields)) {
        if (val && typeof val === 'object' && 'mul' in val) {
          const cur = typeof out[layer][field] === 'number' ? out[layer][field] : 0
          out[layer][field] = cur * val.mul
        } else {
          out[layer][field] = val
        }
      }
    }
  }
  out.height = def?.height ?? 'auto'
  out.emissivePattern = def?.emissive ?? 'windows'
  return out
}

// Return the createShipMaterial option subset for a role: its PBR scalars plus a
// `color` hex string derived from the palette tint slot (lerped toward white by
// tintLighten, or multiplied by 1 - tintDarken). The tint directives are consumed
// here and omitted from the result. Returns {} for a role with no material scalars
// (e.g. `full`), so the primary hull keeps today's exact material call.
export function roleMaterialOptions(def, palette) {
  const mat = def?.material
  if (!mat || typeof mat !== 'object') return {}
  const out = {}
  for (const k of Object.keys(mat)) {
    if (k === 'tintSlot' || k === 'tintLighten' || k === 'tintDarken') continue
    out[k] = mat[k]
  }
  const { tintSlot, tintLighten, tintDarken } = mat
  const tinted = tintSlot !== undefined || tintLighten !== undefined || tintDarken !== undefined
  if (tinted) {
    const src = (palette && palette[tintSlot]) || (palette && palette[0]) || '#ffffff'
    const [r, g, b] = hexToRgb(src)
    if (tintLighten !== undefined) {
      out.color = rgbToHex(r + (255 - r) * tintLighten, g + (255 - g) * tintLighten, b + (255 - b) * tintLighten)
    } else if (tintDarken !== undefined) {
      out.color = rgbToHex(r * (1 - tintDarken), g * (1 - tintDarken), b * (1 - tintDarken))
    } else if (tintSlot !== undefined) {
      out.color = rgbToHex(r, g, b)
    }
  }
  return out
}
