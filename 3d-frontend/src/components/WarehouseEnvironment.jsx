import React, { Component, Suspense, useEffect, useMemo } from 'react';
import { Environment, Text, useTexture } from '@react-three/drei';
import { EffectComposer, N8AO, Bloom } from '@react-three/postprocessing';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

const NO_RAYCAST = () => null;

const CONCRETE_TEXTURE_PATHS = {
  map: '/textures/concrete_albedo.jpg',
  normalMap: '/textures/concrete_normal.jpg',
  roughnessMap: '/textures/concrete_roughness.jpg',
};

/**
 * React ErrorBoundary to ensure missing HDRI, PBR textures, or WebGL postprocessing
 * passes gracefully degrade without breaking the 3D simulation.
 */
class AssetErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error) {
    if (this.props.label) {
      console.warn(`[WarehouseEnvironment] ${this.props.label} fallback activated:`, error?.message || error);
    }
  }

  render() {
    if (this.state.hasError) {
      return typeof this.props.fallback === 'function'
        ? this.props.fallback()
        : (this.props.fallback ?? null);
    }
    return this.props.children;
  }
}

/**
 * Deterministic pseudo-random helper for repeatable procedural PBR textures.
 */
function hash2D(x, y) {
  const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

/**
 * Generates 1024x1024 procedural PBR concrete textures (albedo, normal, roughness)
 * with roughness strictly in the 0.45-0.65 range for sealed industrial concrete.
 */
function createProceduralConcreteMaps() {
  const size = 1024;
  const albedoCanvas = document.createElement('canvas');
  albedoCanvas.width = size;
  albedoCanvas.height = size;
  const aCtx = albedoCanvas.getContext('2d');

  const normalCanvas = document.createElement('canvas');
  normalCanvas.width = size;
  normalCanvas.height = size;
  const nCtx = normalCanvas.getContext('2d');

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;
  const rCtx = roughCanvas.getContext('2d');

  const aImg = aCtx.createImageData(size, size);
  const nImg = nCtx.createImageData(size, size);
  const rImg = rCtx.createImageData(size, size);

  const heightField = new Float32Array(size * size);

  // Build height field + albedo + roughness at 1024x1024
  for (let y = 0; y < size; y++) {
    const seamY = y < 3 || y > size - 4 || Math.abs(y - size / 2) < 2;
    for (let x = 0; x < size; x++) {
      const idx = y * size + x;
      const pIdx = idx * 4;
      const seamX = x < 3 || x > size - 4 || Math.abs(x - size / 2) < 2;
      const isSeam = seamX || seamY;

      // Multi-scale trowel mottling + fine aggregate speckle
      const macro =
        Math.sin((x / size) * Math.PI * 4) * Math.cos((y / size) * Math.PI * 4) * 0.5 +
        Math.sin(((x + y) / size) * Math.PI * 6) * 0.5;
      const grain = hash2D(x, y) - 0.5;
      const coarse = hash2D(x >> 3, y >> 3) - 0.5;

      const h = isSeam ? 0.15 : 0.65 + macro * 0.08 + coarse * 0.12 + grain * 0.09;
      heightField[idx] = h;

      // Sealed concrete slate-gray albedo
      const base = isSeam ? 52 : 76 + macro * 6 + coarse * 8 + grain * 7;
      aImg.data[pIdx] = Math.max(0, Math.min(255, base - 3));
      aImg.data[pIdx + 1] = Math.max(0, Math.min(255, base + 2));
      aImg.data[pIdx + 2] = Math.max(0, Math.min(255, base + 10));
      aImg.data[pIdx + 3] = 255;

      // Sealed concrete roughness strictly in [0.45, 0.65] -> [115, 166]
      const roughNorm = isSeam
        ? 0.64
        : Math.max(0.45, Math.min(0.65, 0.54 + macro * 0.04 - coarse * 0.05 + grain * 0.04));
      const roughByte = Math.round(roughNorm * 255);
      rImg.data[pIdx] = roughByte;
      rImg.data[pIdx + 1] = roughByte;
      rImg.data[pIdx + 2] = roughByte;
      rImg.data[pIdx + 3] = 255;
    }
  }

  // Sobel gradient to tangent-space normal map
  const strength = 2.4;
  for (let y = 0; y < size; y++) {
    const ym1 = (y - 1 + size) % size;
    const yp1 = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm1 = (x - 1 + size) % size;
      const xp1 = (x + 1) % size;
      const pIdx = (y * size + x) * 4;

      const dX =
        heightField[y * size + xp1] -
        heightField[y * size + xm1] +
        0.5 * (heightField[ym1 * size + xp1] - heightField[ym1 * size + xm1]) +
        0.5 * (heightField[yp1 * size + xp1] - heightField[yp1 * size + xm1]);
      const dY =
        heightField[yp1 * size + x] -
        heightField[ym1 * size + x] +
        0.5 * (heightField[yp1 * size + xm1] - heightField[ym1 * size + xm1]) +
        0.5 * (heightField[yp1 * size + xp1] - heightField[ym1 * size + xp1]);

      const nx = -dX * strength;
      const ny = -dY * strength;
      const nz = 1.0;
      const invLen = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);

      nImg.data[pIdx] = Math.round((nx * invLen * 0.5 + 0.5) * 255);
      nImg.data[pIdx + 1] = Math.round((ny * invLen * 0.5 + 0.5) * 255);
      nImg.data[pIdx + 2] = Math.round((nz * invLen * 0.5 + 0.5) * 255);
      nImg.data[pIdx + 3] = 255;
    }
  }

  aCtx.putImageData(aImg, 0, 0);
  nCtx.putImageData(nImg, 0, 0);
  rCtx.putImageData(rImg, 0, 0);

  const map = new THREE.CanvasTexture(albedoCanvas);
  const normalMap = new THREE.CanvasTexture(normalCanvas);
  const roughnessMap = new THREE.CanvasTexture(roughCanvas);

  map.colorSpace = THREE.SRGBColorSpace;
  for (const tex of [map, normalMap, roughnessMap]) {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(8, 6);
    tex.anisotropy = 8;
    tex.needsUpdate = true;
  }

  return { map, normalMap, roughnessMap };
}

/**
 * Generates corrugated architectural metal normal + albedo maps with configurable
 * UV repeat tiling and rib contrast.
 */
function createCorrugatedMaps({ repeatX = 16, repeatY = 1, ribAmplitude = 24 } = {}) {
  const w = 256;
  const h = 256;
  const albedoCanvas = document.createElement('canvas');
  albedoCanvas.width = w;
  albedoCanvas.height = h;
  const aCtx = albedoCanvas.getContext('2d');

  const normalCanvas = document.createElement('canvas');
  normalCanvas.width = w;
  normalCanvas.height = h;
  const nCtx = normalCanvas.getContext('2d');

  const aImg = aCtx.createImageData(w, h);
  const nImg = nCtx.createImageData(w, h);

  const freq = (Math.PI * 2 * 8) / w;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const pIdx = (y * w + x) * 4;
      const rib = Math.sin(x * freq);
      const slope = Math.cos(x * freq) * 0.65;
      const noise = (hash2D(x, y) - 0.5) * 6;

      const shade = 216 + rib * ribAmplitude + noise;
      aImg.data[pIdx] = Math.max(0, Math.min(255, shade - 3));
      aImg.data[pIdx + 1] = Math.max(0, Math.min(255, shade));
      aImg.data[pIdx + 2] = Math.max(0, Math.min(255, shade + 6));
      aImg.data[pIdx + 3] = 255;

      const invLen = 1 / Math.sqrt(slope * slope + 1);
      nImg.data[pIdx] = Math.round(((-slope * invLen) * 0.5 + 0.5) * 255);
      nImg.data[pIdx + 1] = 128;
      nImg.data[pIdx + 2] = Math.round(((1 * invLen) * 0.5 + 0.5) * 255);
      nImg.data[pIdx + 3] = 255;
    }
  }

  aCtx.putImageData(aImg, 0, 0);
  nCtx.putImageData(nImg, 0, 0);

  const map = new THREE.CanvasTexture(albedoCanvas);
  const normalMap = new THREE.CanvasTexture(normalCanvas);
  map.colorSpace = THREE.SRGBColorSpace;
  for (const tex of [map, normalMap]) {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(repeatX, repeatY);
    tex.anisotropy = 4;
    tex.needsUpdate = true;
  }
  return { map, normalMap };
}

function WarehouseEnvironmentMap() {
  const presetFallback = (
    <AssetErrorBoundary label="Preset Environment" fallback={null}>
      <Suspense fallback={null}>
        <Environment preset="warehouse" environmentIntensity={0.55} />
      </Suspense>
    </AssetErrorBoundary>
  );

  return (
    <AssetErrorBoundary label="Custom HDR Environment" fallback={presetFallback}>
      <Suspense fallback={null}>
        <Environment files="/textures/warehouse.hdr" environmentIntensity={0.55} />
      </Suspense>
    </AssetErrorBoundary>
  );
}

function WarehousePostProcessing({ highGraphics }) {
  if (!highGraphics) return null;

  return (
    <AssetErrorBoundary label="EffectComposer" fallback={null}>
      <EffectComposer multisampling={0}>
        <N8AO
          halfRes
          aoRadius={0.8}
          intensity={1.8}
          distanceFalloff={0.6}
          aoSamples={8}
          denoiseSamples={4}
        />
        <Bloom mipmapBlur luminanceThreshold={1.15} intensity={0.45} />
      </EffectComposer>
    </AssetErrorBoundary>
  );
}

/**
 * WarehouseLightingAndPost
 * Provides HDRI environment lighting (with preset fallback), primary shadow-casting key
 * directional light (2048px in High, 1024px in Performance) + cool fill directional light +
 * 1 hemisphere light, and toggleable N8AO + Bloom postprocessing.
 */
export function WarehouseLightingAndPost({ highGraphics = true }) {
  const shadowSize = highGraphics ? 2048 : 1024;

  return (
    <>
      <WarehouseEnvironmentMap />

      {/* Subtle ambient sky-to-slate bounce */}
      <hemisphereLight args={['#dbeafe', '#334155', 0.55]} />

      {/* Primary overhead key light covering the entire warehouse floor */}
      <directionalLight
        key={highGraphics ? 'key-light-high' : 'key-light-perf'}
        position={[16, 36, 14]}
        intensity={1.55}
        color="#fff8ee"
        castShadow
        shadow-mapSize={[shadowSize, shadowSize]}
        shadow-bias={-0.0004}
        shadow-normalBias={0.02}
        shadow-camera-left={-32}
        shadow-camera-right={32}
        shadow-camera-top={26}
        shadow-camera-bottom={-26}
        shadow-camera-near={1}
        shadow-camera-far={95}
      />

      {/* Cool fill directional light from opposite quadrant (no extra shadow pass) */}
      <directionalLight
        position={[-20, 26, -16]}
        intensity={0.55}
        color="#bfdbfe"
      />

      {/* Gentle shadowless upward bounce fill so roof trusses and ceiling ribs read crisp */}
      <directionalLight
        position={[0, -8, 0]}
        intensity={0.45}
        color="#cbd5e1"
      />

      <WarehousePostProcessing highGraphics={highGraphics} />
    </>
  );
}

function ProceduralConcreteFloor({ width, depth }) {
  const maps = useMemo(() => createProceduralConcreteMaps(), []);

  useEffect(() => {
    return () => {
      maps.map.dispose();
      maps.normalMap.dispose();
      maps.roughnessMap.dispose();
    };
  }, [maps]);

  return (
    <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.01, 0]} receiveShadow raycast={NO_RAYCAST}>
      <planeGeometry args={[width, depth]} />
      <meshStandardMaterial
        map={maps.map}
        normalMap={maps.normalMap}
        normalScale={[0.55, 0.55]}
        roughnessMap={maps.roughnessMap}
        roughness={1.0}
        metalness={0.08}
      />
    </mesh>
  );
}

function configureConcreteTextures(loadedList) {
  const list = Array.isArray(loadedList) ? loadedList : [loadedList];
  if (list[0]) {
    list[0].colorSpace = THREE.SRGBColorSpace;
  }
  for (const tex of list) {
    if (!tex) continue;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(8, 6);
    tex.anisotropy = 8;
    tex.needsUpdate = true;
  }
}

function LoadedConcreteFloor({ width, depth }) {
  const textures = useTexture(CONCRETE_TEXTURE_PATHS, configureConcreteTextures);

  return (
    <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.01, 0]} receiveShadow raycast={NO_RAYCAST}>
      <planeGeometry args={[width, depth]} />
      <meshStandardMaterial
        map={textures.map}
        normalMap={textures.normalMap}
        normalScale={[0.55, 0.55]}
        roughnessMap={textures.roughnessMap}
        roughness={0.58}
        metalness={0.08}
        color="#8b95a5"
      />
    </mesh>
  );
}

/**
 * Merges static BoxGeometry / PlaneGeometry / CylinderGeometry specs into a single
 * BufferGeometry with transforms baked in, immediately disposing intermediate geometries.
 */
function buildMergedGeometry(specs) {
  if (!specs || specs.length === 0) return new THREE.BufferGeometry();
  const mat4 = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const euler = new THREE.Euler();
  const quat = new THREE.Quaternion();
  const scale = new THREE.Vector3(1, 1, 1);

  const parts = specs.map((spec) => {
    let geom;
    if (spec.type === 'plane') {
      geom = new THREE.PlaneGeometry(...spec.args);
    } else if (spec.type === 'cylinder') {
      geom = new THREE.CylinderGeometry(...spec.args);
    } else {
      geom = new THREE.BoxGeometry(...spec.args);
    }
    pos.set(...spec.position);
    if (spec.rotation) {
      euler.set(...spec.rotation);
      quat.setFromEuler(euler);
    } else {
      quat.identity();
    }
    mat4.compose(pos, quat, scale);
    geom.applyMatrix4(mat4);
    return geom;
  });

  const merged = mergeGeometries(parts, false) || new THREE.BufferGeometry();
  for (const part of parts) {
    part.dispose();
  }
  return merged;
}

/**
 * WarehouseShell
 * Full-height enclosed industrial fulfillment center shell with sealed PBR concrete floor,
 * painted yellow safety walkways, dock crosswalk, bay stencils, 4 full-height concrete dado +
 * corrugated metal walls, framed dispatch bay roll-up door + safety bollards, I-beam columns,
 * roof trusses + purlins, full corrugated steel roof deck, and emissive High-Bay LEDs.
 * Static shell meshes are merged by material with castShadow={false} and raycast={() => null}.
 */
export function WarehouseShell({ GRID_W, GRID_H, CELL_SIZE, DOCK_COORD, gridToWorld }) {
  const floorWidth = GRID_W * CELL_SIZE;
  const floorDepth = GRID_H * CELL_SIZE;
  const slabWidth = floorWidth + 10;
  const slabDepth = floorDepth + 10;

  const wallHeight = 5.85;
  const dadoHeight = 2.0;
  const upperWallHeight = wallHeight - dadoHeight;
  const roofDeckY = 5.96;

  const backWallZ = (14.5 - GRID_H / 2 + 0.5) * CELL_SIZE;
  const leftWallX = (-0.8 - GRID_W / 2 + 0.5) * CELL_SIZE;
  const rightWallX = (22.8 - GRID_W / 2 + 0.5) * CELL_SIZE;
  const frontWallZ = (-0.8 - GRID_H / 2 + 0.5) * CELL_SIZE;

  const wallSpanX = rightWallX - leftWallX + 0.5;
  const wallSpanZ = backWallZ - frontWallZ + 0.5;
  const sideWallCenterZ = (backWallZ + frontWallZ) * 0.5;

  const wallCorrugatedMaps = useMemo(
    () => createCorrugatedMaps({ repeatX: 16, repeatY: 1, ribAmplitude: 24 }),
    []
  );
  const roofCorrugatedMaps = useMemo(
    () => createCorrugatedMaps({ repeatX: 32, repeatY: 2, ribAmplitude: 28 }),
    []
  );

  const materials = useMemo(() => {
    const concreteDado = new THREE.MeshStandardMaterial({
      color: '#2e3644',
      roughness: 0.92,
      metalness: 0.04,
    });
    const corrugatedMetal = new THREE.MeshStandardMaterial({
      color: '#343f50',
      map: wallCorrugatedMaps.map,
      normalMap: wallCorrugatedMaps.normalMap,
      normalScale: new THREE.Vector2(0.8, 0.8),
      roughness: 0.68,
      metalness: 0.42,
    });
    const roofDeck = new THREE.MeshStandardMaterial({
      color: '#526071',
      map: roofCorrugatedMaps.map,
      normalMap: roofCorrugatedMaps.normalMap,
      normalScale: new THREE.Vector2(0.9, 0.9),
      roughness: 0.52,
      metalness: 0.5,
      side: THREE.DoubleSide,
    });
    const darkSteel = new THREE.MeshStandardMaterial({
      color: '#161e2b',
      roughness: 0.38,
      metalness: 0.82,
    });
    const columnFooting = new THREE.MeshStandardMaterial({
      color: '#475569',
      roughness: 0.85,
      metalness: 0.08,
    });
    const dispatchDoorSlats = new THREE.MeshStandardMaterial({
      color: '#64748b',
      roughness: 0.42,
      metalness: 0.65,
    });
    const hazardAmber = new THREE.MeshStandardMaterial({
      color: '#f59e0b',
      roughness: 0.45,
      metalness: 0.15,
    });
    const yellowPaint = new THREE.MeshStandardMaterial({
      color: '#eab308',
      roughness: 0.52,
      metalness: 0.05,
    });
    const crosswalkWhite = new THREE.MeshStandardMaterial({
      color: '#e2e8f0',
      roughness: 0.55,
      metalness: 0.04,
    });
    const stencilPad = new THREE.MeshStandardMaterial({
      color: '#1e293b',
      roughness: 0.85,
      transparent: true,
      opacity: 0.65,
    });
    const aisleAccent = new THREE.MeshStandardMaterial({
      color: '#334155',
      roughness: 0.75,
      transparent: true,
      opacity: 0.18,
    });
    const ledHousing = new THREE.MeshStandardMaterial({
      color: '#0f172a',
      roughness: 0.4,
      metalness: 0.8,
    });
    const ledEmissive = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: '#f8fafc',
      emissiveIntensity: 2.8,
      toneMapped: false,
      roughness: 0.2,
    });

    return {
      concreteDado,
      corrugatedMetal,
      roofDeck,
      darkSteel,
      columnFooting,
      dispatchDoorSlats,
      hazardAmber,
      yellowPaint,
      crosswalkWhite,
      stencilPad,
      aisleAccent,
      ledHousing,
      ledEmissive,
    };
  }, [roofCorrugatedMaps, wallCorrugatedMaps]);

  const bayLabels = useMemo(
    () =>
      [0, 1, 2, 3, 4].map((bayIdx) => {
        const bayCenterGridX = bayIdx * 4 + 2.5;
        const [wx, , wz] = gridToWorld(bayCenterGridX, 2.0, 0.016);
        return {
          key: `BAY 0${bayIdx + 1}`,
          x: wx,
          z: wz,
        };
      }),
    [gridToWorld]
  );

  const mergedGeos = useMemo(() => {
    const flatRot = [-Math.PI / 2, 0, 0];
    const frontAisleZ = (2 - GRID_H / 2 + 0.5) * CELL_SIZE;
    const backAisleZ = (13 - GRID_H / 2 + 0.5) * CELL_SIZE;
    const frontLaneOuterZ = (1.6 - GRID_H / 2 + 0.5) * CELL_SIZE;
    const frontLaneInnerZ = (2.4 - GRID_H / 2 + 0.5) * CELL_SIZE;
    const backLaneInnerZ = (12.6 - GRID_H / 2 + 0.5) * CELL_SIZE;
    const backLaneOuterZ = (13.4 - GRID_H / 2 + 0.5) * CELL_SIZE;
    const aisleRunLength = backLaneInnerZ - frontLaneInnerZ;
    const aisleCenterZ = (frontLaneInnerZ + backLaneInnerZ) * 0.5;
    const crossWalkwayWidth = floorWidth + 2.2;

    const [dockDoorX, , dockApproachZ] = gridToWorld(DOCK_COORD.x, DOCK_COORD.y + 0.52, 0.012);

    // 1. Yellow paint markings (lanes + aisle guides + dock stop bar + safety bollards)
    const yellowSpecs = [
      { type: 'plane', args: [crossWalkwayWidth, 0.14], position: [0, 0.01, frontLaneOuterZ], rotation: flatRot },
      { type: 'plane', args: [crossWalkwayWidth, 0.14], position: [0, 0.01, frontLaneInnerZ], rotation: flatRot },
      { type: 'plane', args: [crossWalkwayWidth, 0.14], position: [0, 0.01, backLaneInnerZ], rotation: flatRot },
      { type: 'plane', args: [crossWalkwayWidth, 0.14], position: [0, 0.01, backLaneOuterZ], rotation: flatRot },
      { type: 'plane', args: [3.6, 0.1], position: [dockDoorX, 0.013, dockApproachZ - 0.52], rotation: flatRot },
    ];
    for (const gx of [0.95, 4.5, 8.5, 12.5, 16.5, 20.05]) {
      const [ax] = gridToWorld(gx, 0, 0);
      yellowSpecs.push({
        type: 'plane',
        args: [0.1, aisleRunLength],
        position: [ax, 0.01, aisleCenterZ],
        rotation: flatRot,
      });
    }

    // 2. White zebra crosswalk stripes at dock
    const crosswalkSpecs = [-1.5, -1.0, -0.5, 0, 0.5, 1.0, 1.5].map((offsetX) => ({
      type: 'plane',
      args: [0.26, 0.86],
      position: [dockDoorX + offsetX, 0.012, dockApproachZ],
      rotation: flatRot,
    }));

    // 3. Bay stencil backing pads & cross-aisle divider accents
    const stencilPadSpecs = bayLabels.map(({ x, z }) => ({
      type: 'plane',
      args: [2.5, 0.72],
      position: [x, 0.014, z],
      rotation: flatRot,
    }));

    const aisleAccentSpecs = [
      { type: 'plane', args: [crossWalkwayWidth, 1.55], position: [0, 0.008, frontAisleZ], rotation: flatRot },
      { type: 'plane', args: [crossWalkwayWidth, 1.55], position: [0, 0.008, backAisleZ], rotation: flatRot },
    ];

    // 4. Full-height 4-wall perimeter concrete dado & corrugated upper metal cladding
    const concreteDadoSpecs = [
      { type: 'box', args: [wallSpanX, dadoHeight, 0.45], position: [0, dadoHeight / 2, backWallZ] },
      { type: 'box', args: [wallSpanX, dadoHeight, 0.45], position: [0, dadoHeight / 2, frontWallZ] },
      { type: 'box', args: [0.45, dadoHeight, wallSpanZ], position: [leftWallX, dadoHeight / 2, sideWallCenterZ] },
      { type: 'box', args: [0.45, dadoHeight, wallSpanZ], position: [rightWallX, dadoHeight / 2, sideWallCenterZ] },
    ];

    const corrugatedMetalSpecs = [
      {
        type: 'box',
        args: [wallSpanX, upperWallHeight, 0.36],
        position: [0, dadoHeight + upperWallHeight / 2, backWallZ],
      },
      {
        type: 'box',
        args: [wallSpanX, upperWallHeight, 0.36],
        position: [0, dadoHeight + upperWallHeight / 2, frontWallZ],
      },
      {
        type: 'box',
        args: [0.36, upperWallHeight, wallSpanZ],
        position: [leftWallX, dadoHeight + upperWallHeight / 2, sideWallCenterZ],
      },
      {
        type: 'box',
        args: [0.36, upperWallHeight, wallSpanZ],
        position: [rightWallX, dadoHeight + upperWallHeight / 2, sideWallCenterZ],
      },
    ];

    // 5. Column concrete footings
    const columnFootingsSpecs = [];

    // 6. Dark steel parapet caps, I-beam perimeter columns (all 4 walls), and roof steel
    const darkSteelSpecs = [
      { type: 'box', args: [wallSpanX + 0.2, 0.18, 0.5], position: [0, wallHeight + 0.09, backWallZ] },
      { type: 'box', args: [wallSpanX + 0.2, 0.18, 0.5], position: [0, wallHeight + 0.09, frontWallZ] },
      { type: 'box', args: [0.5, 0.18, wallSpanZ + 0.2], position: [leftWallX, wallHeight + 0.09, sideWallCenterZ] },
      { type: 'box', args: [0.5, 0.18, wallSpanZ + 0.2], position: [rightWallX, wallHeight + 0.09, sideWallCenterZ] },
    ];

    // Left & Right perimeter I-beam columns
    for (const cx of [-0.55, 22.55]) {
      for (const cy of [-0.55, 3.2, 7.0, 10.6, 14.2]) {
        const [x, , z] = gridToWorld(cx, cy, 0);
        darkSteelSpecs.push(
          { type: 'box', args: [0.14, wallHeight, 0.36], position: [x, wallHeight / 2, z] },
          { type: 'box', args: [0.38, wallHeight, 0.07], position: [x, wallHeight / 2, z + 0.18] },
          { type: 'box', args: [0.38, wallHeight, 0.07], position: [x, wallHeight / 2, z - 0.18] }
        );
        columnFootingsSpecs.push({ type: 'box', args: [0.56, 0.24, 0.56], position: [x, 0.12, z] });
      }
    }

    // Front & Back wall I-beam columns (flanges oriented along X)
    for (const cy of [-0.55, 14.2]) {
      for (const cx of [3.5, 7.2, 13.8, 17.5]) {
        const [x, , z] = gridToWorld(cx, cy, 0);
        darkSteelSpecs.push(
          { type: 'box', args: [0.36, wallHeight, 0.14], position: [x, wallHeight / 2, z] },
          { type: 'box', args: [0.07, wallHeight, 0.38], position: [x + 0.18, wallHeight / 2, z] },
          { type: 'box', args: [0.07, wallHeight, 0.38], position: [x - 0.18, wallHeight / 2, z] }
        );
        columnFootingsSpecs.push({ type: 'box', args: [0.56, 0.24, 0.56], position: [x, 0.12, z] });
      }
    }

    // 7. Framed Dispatch Bay Roll-Up Door on interior face of front wall + Safety Bollards
    const doorZ = frontWallZ + 0.28;
    const doorHeight = 3.6;
    const doorWidth = 4.0;
    // Steel jambs & lintel
    darkSteelSpecs.push(
      { type: 'box', args: [0.22, doorHeight + 0.2, 0.28], position: [dockDoorX - doorWidth / 2 - 0.11, (doorHeight + 0.2) / 2, doorZ] },
      { type: 'box', args: [0.22, doorHeight + 0.2, 0.28], position: [dockDoorX + doorWidth / 2 + 0.11, (doorHeight + 0.2) / 2, doorZ] },
      { type: 'box', args: [doorWidth + 0.44, 0.3, 0.32], position: [dockDoorX, doorHeight + 0.25, doorZ] }
    );
    // Amber hazard header bar
    const hazardAmberSpecs = [
      { type: 'box', args: [doorWidth + 0.2, 0.18, 0.34], position: [dockDoorX, doorHeight + 0.04, doorZ + 0.01] },
    ];
    // Ribbed metallic roll-up door slats
    const dispatchDoorSlatsSpecs = [];
    for (let i = 0; i < 12; i++) {
      dispatchDoorSlatsSpecs.push({
        type: 'box',
        args: [doorWidth - 0.04, 0.25, 0.1],
        position: [dockDoorX, 0.145 + i * 0.295, doorZ - 0.02],
      });
    }
    // Protective yellow steel safety bollards flanking dispatch door
    const bollardZ = frontWallZ + 0.65;
    for (const bx of [dockDoorX - 2.35, dockDoorX + 2.35]) {
      yellowSpecs.push({ type: 'cylinder', args: [0.11, 0.11, 1.05, 12], position: [bx, 0.525, bollardZ] });
      darkSteelSpecs.push(
        { type: 'box', args: [0.32, 0.06, 0.32], position: [bx, 0.03, bollardZ] },
        { type: 'cylinder', args: [0.12, 0.12, 0.06, 12], position: [bx, 1.07, bollardZ] }
      );
    }

    // 8. Overhead roof trusses, longitudinal purlins, and High-Bay LED fixtures
    const ledHousingSpecs = [];
    const ledEmissiveSpecs = [];
    const ledBayXs = [2.5, 6.5, 10.5, 14.5, 18.5].map((gx) => gridToWorld(gx, 0, 0)[0]);
    const trussY = 5.36;

    for (const ty of [0.5, 4.5, 8.5, 12.5]) {
      const [, , z] = gridToWorld(0, ty, 0);
      darkSteelSpecs.push(
        { type: 'box', args: [wallSpanX - 0.6, 0.16, 0.2], position: [0, trussY + 0.48, z] },
        { type: 'box', args: [wallSpanX - 0.6, 0.14, 0.18], position: [0, trussY - 0.12, z] }
      );
      for (const sx of [-20, -15, -10, -5, 0, 5, 10, 15, 20]) {
        darkSteelSpecs.push({ type: 'box', args: [0.09, 0.56, 0.1], position: [sx, trussY + 0.18, z] });
      }
      for (const lx of ledBayXs) {
        ledHousingSpecs.push({ type: 'box', args: [1.65, 0.1, 0.48], position: [lx, trussY - 0.26, z] });
        ledEmissiveSpecs.push({ type: 'box', args: [1.48, 0.02, 0.36], position: [lx, trussY - 0.315, z] });
      }
    }

    // Longitudinal steel purlins spanning front-to-back beneath roof deck
    for (const px of [-22, -17.6, -13.2, -8.8, -4.4, 0, 4.4, 8.8, 13.2, 17.6, 22]) {
      darkSteelSpecs.push({
        type: 'box',
        args: [0.1, 0.1, wallSpanZ - 0.5],
        position: [px, roofDeckY - 0.06, sideWallCenterZ],
      });
    }

    // 9. Complete horizontal corrugated steel roof deck above trusses
    const roofDeckSpecs = [
      {
        type: 'plane',
        args: [wallSpanX, wallSpanZ],
        position: [0, roofDeckY, sideWallCenterZ],
        rotation: [Math.PI / 2, 0, 0],
      },
    ];

    return {
      yellowPaint: buildMergedGeometry(yellowSpecs),
      crosswalkWhite: buildMergedGeometry(crosswalkSpecs),
      stencilPad: buildMergedGeometry(stencilPadSpecs),
      aisleAccent: buildMergedGeometry(aisleAccentSpecs),
      concreteDado: buildMergedGeometry(concreteDadoSpecs),
      corrugatedMetal: buildMergedGeometry(corrugatedMetalSpecs),
      roofDeck: buildMergedGeometry(roofDeckSpecs),
      columnFootings: buildMergedGeometry(columnFootingsSpecs),
      dispatchDoorSlats: buildMergedGeometry(dispatchDoorSlatsSpecs),
      hazardAmber: buildMergedGeometry(hazardAmberSpecs),
      darkSteel: buildMergedGeometry(darkSteelSpecs),
      ledHousing: buildMergedGeometry(ledHousingSpecs),
      ledEmissive: buildMergedGeometry(ledEmissiveSpecs),
    };
  }, [
    CELL_SIZE,
    DOCK_COORD,
    GRID_H,
    backWallZ,
    bayLabels,
    dadoHeight,
    floorWidth,
    frontWallZ,
    gridToWorld,
    leftWallX,
    rightWallX,
    roofDeckY,
    sideWallCenterZ,
    upperWallHeight,
    wallHeight,
    wallSpanX,
    wallSpanZ,
  ]);

  useEffect(() => {
    return () => {
      wallCorrugatedMaps.map.dispose();
      wallCorrugatedMaps.normalMap.dispose();
      roofCorrugatedMaps.map.dispose();
      roofCorrugatedMaps.normalMap.dispose();
      Object.values(materials).forEach((m) => m.dispose());
      Object.values(mergedGeos).forEach((g) => g.dispose());
    };
  }, [materials, mergedGeos, roofCorrugatedMaps, wallCorrugatedMaps]);

  return (
    <group position={[0, 0, 0]} raycast={NO_RAYCAST}>
      {/* 1. Sealed Industrial Concrete Floor Slab with PBR Maps + Procedural Fallback */}
      <AssetErrorBoundary
        label="Concrete PBR Textures"
        fallback={<ProceduralConcreteFloor width={slabWidth} depth={slabDepth} />}
      >
        <Suspense fallback={<ProceduralConcreteFloor width={slabWidth} depth={slabDepth} />}>
          <LoadedConcreteFloor width={slabWidth} depth={slabDepth} />
        </Suspense>
      </AssetErrorBoundary>

      {/* 2. Merged Floor Markings: Yellow Safety Lanes, Dock Crosswalk, Stencil Pads, Aisle Accents */}
      <mesh geometry={mergedGeos.yellowPaint} material={materials.yellowPaint} receiveShadow raycast={NO_RAYCAST} />
      <mesh geometry={mergedGeos.crosswalkWhite} material={materials.crosswalkWhite} receiveShadow raycast={NO_RAYCAST} />
      <mesh geometry={mergedGeos.stencilPad} material={materials.stencilPad} raycast={NO_RAYCAST} />
      <mesh geometry={mergedGeos.aisleAccent} material={materials.aisleAccent} raycast={NO_RAYCAST} />

      {/* 3. Stenciled Bay Numbers (BAY 01 through BAY 05) */}
      {bayLabels.map(({ key, x, z }) => (
        <Text
          key={key}
          position={[x, 0.019, z]}
          rotation={[-Math.PI / 2, 0, 0]}
          fontSize={0.44}
          fontWeight={700}
          color="#fde047"
          letterSpacing={0.08}
          anchorX="center"
          anchorY="middle"
          raycast={NO_RAYCAST}
        >
          {key}
        </Text>
      ))}

      {/* 4. Merged Enclosed 4-Wall Shell, Roof Deck, Dispatch Door, Columns, Trusses & Purlins */}
      <mesh
        geometry={mergedGeos.concreteDado}
        material={materials.concreteDado}
        receiveShadow
        raycast={NO_RAYCAST}
      />
      <mesh
        geometry={mergedGeos.corrugatedMetal}
        material={materials.corrugatedMetal}
        receiveShadow
        raycast={NO_RAYCAST}
      />
      <mesh
        geometry={mergedGeos.roofDeck}
        material={materials.roofDeck}
        raycast={NO_RAYCAST}
      />
      <mesh
        geometry={mergedGeos.columnFootings}
        material={materials.columnFooting}
        receiveShadow
        raycast={NO_RAYCAST}
      />
      <mesh
        geometry={mergedGeos.dispatchDoorSlats}
        material={materials.dispatchDoorSlats}
        receiveShadow
        raycast={NO_RAYCAST}
      />
      <mesh
        geometry={mergedGeos.hazardAmber}
        material={materials.hazardAmber}
        raycast={NO_RAYCAST}
      />
      <mesh
        geometry={mergedGeos.darkSteel}
        material={materials.darkSteel}
        receiveShadow
        raycast={NO_RAYCAST}
      />

      {/* 5. Merged Overhead High-Bay LED Fixtures */}
      <mesh geometry={mergedGeos.ledHousing} material={materials.ledHousing} raycast={NO_RAYCAST} />
      <mesh geometry={mergedGeos.ledEmissive} material={materials.ledEmissive} raycast={NO_RAYCAST} />
    </group>
  );
}
