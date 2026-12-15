import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { createRng } from '../generator/rng.js'

// COORDINATE CONVENTION (applies across the whole app):
//   - A ship's FORWARD direction is +Z.
//   - A ship's origin is its center.
//   - The default camera sits on the +Z side (in front of the nose), in a
//     forward three-quarter view: the ship's nose points toward the camera.
//
// createViewport(container, { preset, antialias, pixelRatio } = {}) ->
//   { scene, camera, controls,
//     setShip(group|null), setCameraPreset(name),
//     startLoop, stopLoop, resize, dispose }
//
// The viewport owns one ship at a time. setShip() disposes the previous
// group's geometries/materials, adds the new one, and frames the camera to
// its bounding sphere (with a margin) so the ship is visible at any scale.
// dispose() is idempotent: it stops the render loop, disposes the scene
// contents, releases the WebGL context, and removes the canvas.

// Camera presets: unit direction from the framed center toward the camera.
// 'three-quarter' (the default) sits on the +Z side (forward): in front,
// above, and to the starboard of the ship, so the nose points at the camera.
const CAMERA_PRESETS = {
  front: new THREE.Vector3(0, 0, 1),
  side: new THREE.Vector3(1, 0, 0),
  top: new THREE.Vector3(0, 1, 1e-4),
  'three-quarter': new THREE.Vector3(0.75, 0.5, 1).normalize(),
}

// Skybox: a deterministic point-sprite starfield on a distant spherical
// shell (replaces the old floor grid as the scene's spatial reference). The
// shell sits well beyond any framing distance, so it reads as a fixed backdrop
// while orbiting. Seeded, so the sky is identical across reloads.
const STAR_COUNT = 1500
const STAR_SHELL_MIN = 700
const STAR_SHELL_SPAN = 260
const STARFIELD_SEED = 0x51a23f

// Speed streaks: short additive line segments streaming past the ship along
// -Z (the ship's aft axis — the airflow direction when flying +Z forward).
// They live in a shell-shaped volume around the ship's bounding box (never
// intersecting the hull), wrap from aft to fore, and taper head-to-tail via
// vertex colours (near-black tail = invisible under additive blending).
const STREAK_COUNT = 120
const STREAK_SEED = 0x0c5e7
const STREAK_INNER_FRAC = 1.15
const STREAK_OUTER_FRAC = 2.7
const STREAK_Z_HALF_SPAN = 1.6
const STREAK_LENGTH_FRAC = 0.45
const STREAK_SPEED_FRAC = 1.1
const STREAK_MAX_DT = 0.05

function createStarfield() {
  const rng = createRng(STARFIELD_SEED)
  const positions = new Float32Array(STAR_COUNT * 3)
  const colors = new Float32Array(STAR_COUNT * 3)
  for (let i = 0; i < STAR_COUNT; i++) {
    // Uniform direction on the sphere (Marsaglia method), random shell radius.
    const u = rng.range(-1, 1)
    const theta = rng.range(0, Math.PI * 2)
    const s = Math.sqrt(1 - u * u)
    const r = rng.range(STAR_SHELL_MIN, STAR_SHELL_MIN + STAR_SHELL_SPAN)
    positions[i * 3] = Math.cos(theta) * s * r
    positions[i * 3 + 1] = u * r
    positions[i * 3 + 2] = Math.sin(theta) * s * r
    // Mostly white, with a minority of cool-blue / warm tints; varied brightness.
    const bright = rng.range(0.45, 1)
    const tint = rng.next()
    let cr = bright
    let cg = bright
    let cb = bright
    if (tint < 0.2) {
      cr *= 0.75
    } else if (tint < 0.35) {
      cg *= 0.85
    }
    colors[i * 3] = cr
    colors[i * 3 + 1] = cg
    colors[i * 3 + 2] = cb
  }
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  const mat = new THREE.PointsMaterial({
    size: 2,
    sizeAttenuation: false,
    vertexColors: true,
    transparent: true,
    opacity: 0.9,
    depthWrite: false,
  })
  const points = new THREE.Points(geo, mat)
  points.frustumCulled = false
  return points
}

function createStreaks() {
  const rng = createRng(STREAK_SEED)
  const positions = new Float32Array(STREAK_COUNT * 6)
  // Static per-streak vertex colours: bright head (leading -Z end), near-black
  // tail — the additive blend fades the tail out instead of drawing a hard end.
  const colors = new Float32Array(STREAK_COUNT * 6)
  for (let i = 0; i < STREAK_COUNT; i++) {
    const c = i * 6
    colors[c] = 0.62
    colors[c + 1] = 0.78
    colors[c + 2] = 0.95
    colors[c + 3] = 0.02
    colors[c + 4] = 0.03
    colors[c + 5] = 0.05
  }
  // Lateral offsets are relative to the layout centre; z is world-space.
  const ox = new Float32Array(STREAK_COUNT)
  const oy = new Float32Array(STREAK_COUNT)
  const oz = new Float32Array(STREAK_COUNT)
  const spd = new Float32Array(STREAK_COUNT)
  const layout = { cx: 0, cy: 0, cz: 0, radius: 12, length: 24 }
  let placed = false

  const relateral = (i) => {
    const ang = rng.range(0, Math.PI * 2)
    const rad = layout.radius * rng.range(STREAK_INNER_FRAC, STREAK_OUTER_FRAC)
    ox[i] = Math.cos(ang) * rad
    oy[i] = Math.sin(ang) * rad
  }

  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  const mat = new THREE.LineBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.5,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  })
  const object = new THREE.LineSegments(geo, mat)
  object.frustumCulled = false

  return {
    object,
    // Re-seat the volume around a (possibly new) ship's bounds; streaks are
    // re-drawn inside it on the next update.
    setFrame(center, radius, length) {
      layout.cx = center.x
      layout.cy = center.y
      layout.cz = center.z
      layout.radius = radius
      layout.length = length
      placed = false
    },
    update(dt) {
      if (!placed) {
        placed = true
        const halfSpan = layout.length * STREAK_Z_HALF_SPAN
        for (let i = 0; i < STREAK_COUNT; i++) {
          relateral(i)
          oz[i] = layout.cz + rng.range(-halfSpan, halfSpan)
          spd[i] = rng.range(0.75, 1.3)
        }
      }
      const halfSpan = layout.length * STREAK_Z_HALF_SPAN
      const zMin = layout.cz - halfSpan
      const span = halfSpan * 2
      const speed = layout.length * STREAK_SPEED_FRAC
      const len = Math.max(1.5, layout.radius * STREAK_LENGTH_FRAC)
      for (let i = 0; i < STREAK_COUNT; i++) {
        oz[i] -= speed * spd[i] * dt
        if (oz[i] < zMin) {
          // Wrapped past the tail: re-enter at the fore with a fresh lane.
          relateral(i)
          oz[i] += span
        }
        const c = i * 6
        const x = layout.cx + ox[i]
        const y = layout.cy + oy[i]
        positions[c] = x
        positions[c + 1] = y
        positions[c + 2] = oz[i]
        positions[c + 3] = x
        positions[c + 4] = y
        positions[c + 5] = oz[i] + len
      }
      geo.attributes.position.needsUpdate = true
    },
  }
}

// Consistent three-light rig for every scene: a hemisphere ambient with a DARK
// ground colour (so the underside falls into shade, not a bright floor bounce),
// a warm key from high above (the shadow-casting light, the dominant term), and
// a dim cool fill from the front/side (NOT from below) so the top stays clearly
// brighter than the bottom.
// The key light casts soft shadows; the shadow camera is sized generously so a
// frigate-to-dreadnought ship stays inside it, and the map is high-res for clean
// edges.
export function LIGHTING_RIG(scene) {
  // Sky colour lights the top; ground colour (very dark) barely lights the
  // underside, giving the top/bottom contrast.
  const hemi = new THREE.HemisphereLight(0xffffff, 0x0a0e16, 0.55)
  scene.add(hemi)

  const key = new THREE.DirectionalLight(0xffffff, 2.2)
  // Steep from above so the key hits the deck hard and the keel is in shadow.
  key.position.set(5, 14, -6)
  key.castShadow = true
  key.shadow.mapSize.set(2048, 2048)
  key.shadow.camera.near = 0.5
  key.shadow.camera.far = 200
  // Generous ortho shadow frustum (ships span up to ~150 units long).
  const s = 120
  key.shadow.camera.left = -s
  key.shadow.camera.right = s
  key.shadow.camera.top = s
  key.shadow.camera.bottom = -s
  // Slight bias to avoid shadow acne without peter-panning.
  key.shadow.bias = -0.0002
  key.shadow.normalBias = 0.02
  scene.add(key)

  // Fill from the front and to the side (roughly eye level), deliberately NOT
  // from below, so it doesn't wash out the underside.
  const fill = new THREE.DirectionalLight(0x88aaff, 0.35)
  fill.position.set(-8, 1, 8)
  scene.add(fill)

  return { hemi, key, fill }
}

// Mark every mesh in a group to cast and receive shadows (idempotent).
export function enableShadows(object) {
  object.traverse((o) => {
    if (o.isMesh) {
      o.castShadow = true
      o.receiveShadow = true
    }
  })
}

const _box = new THREE.Box3()
const _sphere = new THREE.Sphere()
const _dir = new THREE.Vector3()
const _sz = new THREE.Vector3()

/**
 * Frame the camera on `object`'s bounding sphere, padded by `margin`.
 * The camera keeps its current viewing direction (so it composes with the
 * current preset or the user's orbit) and moves along it to a distance where
 * the padded sphere fills the view vertically and horizontally. Also moves
 * the OrbitControls target to the sphere's center.
 * Returns { center, distance }, or null if the object has no bounds.
 */
export function frameToObject(camera, controls, object, margin = 1.12) {
  _box.setFromObject(object)
  if (_box.isEmpty()) return null
  _box.getBoundingSphere(_sphere)
  if (_sphere.radius <= 0) return null

  const vHalf = THREE.MathUtils.degToRad(camera.fov) / 2
  // Guard against a degenerate (unlaid-out) aspect ratio.
  const aspect = Number.isFinite(camera.aspect) && camera.aspect > 0.2 ? camera.aspect : 1
  const hHalf = Math.atan(Math.tan(vHalf) * aspect)
  const distance = Math.max(
    (_sphere.radius * margin) / Math.sin(vHalf),
    (_sphere.radius * margin) / Math.sin(hHalf),
  )

  _dir.subVectors(camera.position, controls.target)
  if (_dir.lengthSq() < 1e-12) _dir.set(0, 0.25, -1)
  _dir.normalize()

  controls.target.copy(_sphere.center)
  camera.position.copy(_sphere.center).addScaledVector(_dir, distance)
  controls.update()
  return { center: _sphere.center.clone(), distance }
}

function disposeObject(object) {
  object.traverse((o) => {
    o.geometry?.dispose?.()
    const m = o.material
    if (Array.isArray(m)) m.forEach((mm) => mm.dispose())
    else m?.dispose?.()
  })
}

export function createViewport(container, { preset = 'three-quarter', antialias = true, pixelRatio } = {}) {
  const scene = new THREE.Scene()
  scene.background = new THREE.Color(0x0b1020)

  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 2000)

  const renderer = new THREE.WebGLRenderer({ antialias })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, pixelRatio ?? 2))
  renderer.setSize(container.clientWidth || 1, container.clientHeight || 1)
  // PCF shadow mapping so the key light's shadows read as visible, soft-edged
  // rather than hard aliasing. (PCFSoftShadowMap was removed from three.js;
  // PCFShadowMap is the current equivalent.)
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = THREE.PCFShadowMap
  container.appendChild(renderer.domElement)

  LIGHTING_RIG(scene)

  // A large, mostly-invisible ground plane that receives the ship's shadow.
  // It sits just below the ship's origin (the ship floats above it) and is a
  // ShadowMaterial so only the shadow is drawn — the background shows through
  // everywhere else.
  const shadowPlane = new THREE.Mesh(
    new THREE.PlaneGeometry(800, 800),
    new THREE.ShadowMaterial({ opacity: 0.35 }),
  )
  shadowPlane.rotation.x = -Math.PI / 2
  shadowPlane.position.y = -60
  shadowPlane.receiveShadow = true
  scene.add(shadowPlane)

  const stars = createStarfield()
  scene.add(stars)

  const streaks = createStreaks()
  scene.add(streaks.object)

  // Explicit +Z "forward" arrow so the convention is visible at a glance.
  const zAxis = new THREE.ArrowHelper(
    new THREE.Vector3(0, 0, 1),
    new THREE.Vector3(0, 0, 0),
    6,
    0x22c55e,
    1,
    0.5,
  )
  scene.add(zAxis)

  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = true
  controls.dampingFactor = 0.08
  controls.target.set(0, 0, 0)

  let ship = null
  let frameCenter = new THREE.Vector3()
  let frameDistance = 12
  let framePending = false
  let raf = 0
  let running = false
  let disposed = false

  const doFrame = () => {
    if (!ship) return
    // The container may not be laid out yet (views are built before they are
    // mounted); defer framing until the ResizeObserver reports a real size.
    if (container.clientWidth < 2 || container.clientHeight < 2) {
      framePending = true
      return
    }
    framePending = false
    const result = frameToObject(camera, controls, ship, 1.12)
    if (result) {
      frameCenter.copy(result.center)
      frameDistance = result.distance
      // Seat the shadow-catcher just below the ship's lowest point and size it
      // to cover the ship's footprint, so the key light's shadow always lands
      // on it regardless of ship scale.
      _box.setFromObject(ship)
      const drop = Math.max(4, _box.getSize(_sz).y * 0.1 + 2)
      shadowPlane.position.set(frameCenter.x, _box.min.y - drop, frameCenter.z)
      const footprint = Math.max(20, _box.getSize(_sz).x, _box.getSize(_sz).z) * 2
      shadowPlane.scale.set(footprint / 800, footprint / 800, 1)
      // Seat the streak volume on the ship: shell radius from the largest
      // half-extent, streaming length from the hull length.
      _box.getSize(_sz)
      streaks.setFrame(
        frameCenter,
        Math.max(6, Math.max(_sz.x, _sz.y, _sz.z) * 0.5),
        Math.max(12, _sz.z),
      )
    }
  }

  const setShip = (group) => {
    if (disposed) return
    if (ship) {
      scene.remove(ship)
      disposeObject(ship)
    }
    ship = group ?? null
    if (ship) {
      enableShadows(ship)
      scene.add(ship)
      framePending = true
      doFrame()
    } else {
      frameCenter.set(0, 0, 0)
    }
  }

  const setCameraPreset = (name) => {
    const dir = CAMERA_PRESETS[name] ?? CAMERA_PRESETS['three-quarter']
    camera.position.copy(frameCenter).addScaledVector(dir, frameDistance)
    controls.target.copy(frameCenter)
    controls.update()
  }

  // Re-frame the camera on the current ship without disposing/re-adding it.
  // Use this when the ship's contents change in place (e.g. a harness swaps
  // children of a persistent group) instead of calling setShip again (which
  // disposes the group's geometries/materials).
  const reFrame = () => {
    if (ship) doFrame()
  }

  // Toggle the ship's transparency. When `on`, every ship material becomes
  // semi-transparent (opacity 0.5, depthWrite off) so the interior is visible;
  // when off, materials return to fully opaque. `opacity` is optional (default
  // 0.5). The change is applied live to the current ship without regenerating.
  const setTransparency = (on, opacity = 0.5) => {
    if (!ship) return
    ship.traverse((o) => {
      if (!o.isMesh) return
      const mats = Array.isArray(o.material) ? o.material : [o.material]
      for (const m of mats) {
        if (!m || typeof m.opacity !== 'number') continue
        m.transparent = on
        m.opacity = on ? opacity : 1
        m.depthWrite = !on // avoid self-sorting artifacts when transparent
        m.needsUpdate = true
      }
    })
  }

  // Apply the initial preset direction (framing replaces the distance once
  // a ship is set and the container is laid out).
  setCameraPreset(preset)

  const clock = new THREE.Clock()
  const loop = () => {
    controls.update()
    streaks.update(Math.min(clock.getDelta(), STREAK_MAX_DT))
    renderer.render(scene, camera)
    raf = requestAnimationFrame(loop)
  }
  const startLoop = () => {
    if (running || disposed) return
    running = true
    raf = requestAnimationFrame(loop)
  }
  const stopLoop = () => {
    if (!running) return
    running = false
    cancelAnimationFrame(raf)
  }

  const resize = () => {
    const w = container.clientWidth || 1
    const h = container.clientHeight || 1
    camera.aspect = w / h
    camera.updateProjectionMatrix()
    renderer.setSize(w, h)
    if (framePending) doFrame()
  }
  resize()
  const ro = new ResizeObserver(resize)
  ro.observe(container)

  const dispose = () => {
    if (disposed) return
    disposed = true
    stopLoop()
    ro.disconnect()
    controls.dispose()
    if (ship) {
      scene.remove(ship)
      disposeObject(ship)
      ship = null
    }
    scene.traverse((o) => {
      o.geometry?.dispose?.()
      const m = o.material
      if (Array.isArray(m)) m.forEach((mm) => mm.dispose())
      else m?.dispose?.()
    })
    renderer.dispose()
    renderer.forceContextLoss()
    if (renderer.domElement.parentNode) {
      renderer.domElement.parentNode.removeChild(renderer.domElement)
    }
  }

  return {
    scene,
    camera,
    controls,
    setShip,
    reFrame,
    setCameraPreset,
    setTransparency,
    startLoop,
    stopLoop,
    resize,
    dispose,
  }
}
