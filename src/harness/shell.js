import { registerHarness } from './framework.js'
import { paramControls } from './controls.js'
import { SURFACE_ROLES } from '../core/textures/roles.js'

// Shell harness — the thin pattern from the modules/textures/secondary harnesses.
// The `shell` sub-object is FLAT (no nesting), so its keys match the schema keys
// directly and no flatten/unflatten is needed: each control emits a single key
// that is patched straight into the `shell` sub-object.

const SHELL_SCHEMA = [
  { key: 'enabled', label: 'Enable shell', type: 'toggle' },
  { key: 'type', label: 'Type', type: 'select', options: ['fairing', 'plate'] },
  { key: 'offset', label: 'Offset (fraction of girth)', type: 'slider', min: 0, max: 0.5, step: 0.01 },
  { key: 'smoothness', label: 'Smoothness', type: 'slider', min: 0, max: 1, step: 0.01 },
  { key: 'surfaceRole', label: 'Surface role', type: 'select', options: SURFACE_ROLES },
  {
    key: 'symmetry',
    label: 'Mirror symmetry',
    type: 'select',
    options: [
      { label: 'Port / starboard (YZ)', value: 'yz' },
      { label: 'Top / bottom (XZ)', value: 'xz' },
    ],
  },
  { key: 'zOffset', label: 'Z exposure (fraction of length)', type: 'slider', min: 0, max: 0.3, step: 0.01 },
  { key: 'yOffset', label: 'Y exposure (fraction of height)', type: 'slider', min: 0, max: 0.6, step: 0.01 },
]

registerHarness({
  id: 'shell',
  title: 'Shell',
  description: 'Add an optional outer fairing that wraps the hulls. The preview regenerates live from the working config.',
  build(controlsEl, api) {
    controlsEl.appendChild(
      paramControls(SHELL_SCHEMA, api.getConfig().shell ?? {}, {
        // Each control emits { [key]: value }; the shell sub-object is flat, so
        // that IS the patch. The shared deep-merge fills untouched fields.
        onPatch: (flat) => api.patchConfig({ shell: flat }),
      }),
    )
  },
})
