import { registerHarness } from './framework.js'
import { paramControls } from './controls.js'
import { SECONDARY_LAYOUTS } from '../core/generator/secondary.js'
import { SURFACE_ROLES } from '../core/textures/roles.js'

// Secondary-hull harness — the thin pattern from the modules/textures harnesses.
// The `secondary` sub-object is FLAT (no nesting), so its keys match the schema
// keys directly and no flatten/unflatten is needed: each control emits a single
// key that is patched straight into the `secondary` sub-object.

const SECONDARY_SCHEMA = [
  { key: 'enabled', label: 'Enable secondaries', type: 'toggle' },
  { key: 'count', label: 'Count (0–4)', type: 'number', min: 0, max: 4, step: 1, int: true },
  { key: 'layout', label: 'Layout', type: 'select', options: SECONDARY_LAYOUTS },
  { key: 'archetypeMode', label: 'Archetype mode', type: 'select', options: ['inherit', 'mixed'] },
  { key: 'scale', label: 'Scale', type: 'slider', min: 0.25, max: 1, step: 0.01 },
  { key: 'surfaceRole', label: 'Surface role', type: 'select', options: SURFACE_ROLES },
  { key: 'textureMode', label: 'Texture mode', type: 'select', options: ['inherit', 'variant'] },
]

registerHarness({
  id: 'secondary',
  title: 'Secondary hulls',
  description: 'Add 0–N layered mini-hulls seated on the primary hull. The preview regenerates live from the working config.',
  build(controlsEl, api) {
    controlsEl.appendChild(
      paramControls(SECONDARY_SCHEMA, api.getConfig().secondary ?? {}, {
        // Each control emits { [key]: value }; the secondary sub-object is flat,
        // so that IS the patch. The shared deep-merge fills untouched fields.
        onPatch: (flat) => api.patchConfig({ secondary: flat }),
      }),
    )
  },
})
