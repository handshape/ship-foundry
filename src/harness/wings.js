import { registerHarness } from './framework.js'
import { paramControls } from './controls.js'
import { SURFACE_ROLES } from '../core/textures/roles.js'

// Wings harness — the thin pattern from the shell/secondary harnesses. The
// `wings` sub-object is FLAT (no nesting), so its keys match the schema keys
// directly and no flatten/unflatten is needed: each control emits a single key
// that is patched straight into the `wings` sub-object. The wing choice enums
// are INLINE LITERALS (the shell.js pattern — no new imports).

const WINGS_SCHEMA = [
  { key: 'enabled', label: 'Enable wings', type: 'toggle' },
  { key: 'pairs', label: 'Pairs (1–2)', type: 'slider', min: 1, max: 2, step: 1, int: true },
  // --- shape (fractions of the hull's length, except where noted) ---
  { key: 'span', label: 'Span (fraction of length)', type: 'slider', min: 0.15, max: 1.2, step: 0.01 },
  { key: 'rootChord', label: 'Root chord (fraction of length)', type: 'slider', min: 0.12, max: 0.8, step: 0.01 },
  { key: 'tipChord', label: 'Tip chord (fraction of length)', type: 'slider', min: 0.02, max: 0.6, step: 0.01 },
  { key: 'sweep', label: 'Sweep (fraction of span, + = aft)', type: 'slider', min: -0.6, max: 0.6, step: 0.01 },
  { key: 'dihedral', label: 'Dihedral (fraction of span, + = up)', type: 'slider', min: -0.5, max: 0.5, step: 0.01 },
  { key: 'curvature', label: 'Curvature (spanwise bow)', type: 'slider', min: 0, max: 1, step: 0.01 },
  { key: 'thickness', label: 'Thickness (fraction of chord)', type: 'slider', min: 0.06, max: 0.5, step: 0.01 },
  {
    key: 'tipShape',
    label: 'Tip shape',
    type: 'select',
    options: ['blunt', 'point', 'swept', 'clipped', 'rounded'],
  },
  // --- mount ---
  { key: 'mountZ', label: 'Mount Z (fraction of length)', type: 'slider', min: -0.4, max: 0.45, step: 0.01 },
  {
    key: 'mountY',
    label: 'Mount Y',
    type: 'select',
    options: [
      { label: 'Level', value: 'level' },
      { label: 'Dorsal', value: 'dorsal' },
      { label: 'Ventral', value: 'ventral' },
    ],
  },
  // --- surface treatment ---
  {
    key: 'surface',
    label: 'Surface',
    type: 'select',
    options: [
      { label: 'Sharp (faceted)', value: 'sharp' },
      { label: 'Skinned (smooth)', value: 'skinned' },
    ],
  },
  { key: 'surfaceRole', label: 'Surface role', type: 'select', options: SURFACE_ROLES },
  // --- attachments ---
  {
    key: 'tip',
    label: 'Wingtip fixture',
    type: 'select',
    options: [
      { label: 'None', value: 'none' },
      { label: 'Nacelle', value: 'nacelle' },
      { label: 'Weapon', value: 'weapon' },
      { label: 'Blister', value: 'blister' },
    ],
  },
  { key: 'tipSize', label: 'Tip fixture size', type: 'slider', min: 0.4, max: 1.6, step: 0.01 },
  {
    key: 'pods',
    label: 'Mid-wing pods',
    type: 'select',
    options: [
      { label: 'None', value: 'none' },
      { label: 'Ovoid', value: 'ovoid' },
      { label: 'Nacelle', value: 'nacelle' },
      { label: 'Outrigger (float)', value: 'outrigger' },
      { label: 'Ram pylon', value: 'ram' },
    ],
  },
  {
    key: 'podSide',
    label: 'Pod side',
    type: 'select',
    options: [
      { label: 'Under', value: 'under' },
      { label: 'Over', value: 'over' },
      { label: 'Both', value: 'both' },
    ],
  },
  { key: 'podCount', label: 'Pods per wing', type: 'slider', min: 1, max: 2, step: 1, int: true },
  { key: 'surfaceWeapons', label: 'Surface weapons (0–3)', type: 'slider', min: 0, max: 3, step: 1, int: true },
  // --- angular bend (kink variant) ---
  { key: 'kink', label: 'Kinked (angular bend)', type: 'toggle' },
  { key: 'kinkPos', label: 'Kink position (fraction of span)', type: 'slider', min: 0.2, max: 0.8, step: 0.01 },
  { key: 'kinkRise', label: 'Kink rise (fraction of span, + = up)', type: 'slider', min: -0.6, max: 0.6, step: 0.01 },
]

registerHarness({
  id: 'wings',
  title: 'Wings',
  description:
    'Add 0–2 mirror-symmetric wing pairs on the hull flanks: sweep, dihedral, curvature, kink (angular dogleg), taper, tip fixtures, mid-wing pods, and wing guns. The preview regenerates live from the working config.',
  build(controlsEl, api) {
    controlsEl.appendChild(
      paramControls(WINGS_SCHEMA, api.getConfig().wings ?? {}, {
        // Each control emits { [key]: value }; the wings sub-object is flat, so
        // that IS the patch. The shared deep-merge fills untouched fields.
        onPatch: (flat) => api.patchConfig({ wings: flat }),
      }),
    )
  },
})