import React, { useMemo, useRef, useLayoutEffect, Suspense, useEffect } from 'react';
import { useGLTF } from '@react-three/drei';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

const MODEL_PATHS = {
  rack: '/models/rack.glb',
  pallet: '/models/pallet.glb',
  boxA: '/models/box_a.glb',
  boxB: '/models/box_b.glb',
  crate: '/models/crate.glb',
  dockProp: '/models/dock_prop.glb',
};

const NO_RAYCAST = () => null;

// Deterministic pseudo-random helper for stable shelf clutter without flicker
function hashSlot(seed) {
  const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

/**
 * Normalizes a loaded GLTF scene into instancing-ready BufferGeometry primitives:
 * - Centers geometry on X/Z
 * - Aligns bottom strictly to Y = 0
 * - Uniformly scales to fit within targetSize ([x, y, z], {x, y, z}, or number)
 * - Bakes each mesh's world/local transform into a cloned BufferGeometry
 */
// oxlint-disable-next-line react/only-export-components
export function normalizeGLTFGeometry(scene, targetSize = 1.0) {
  if (!scene) {
    return { primitives: [], size: new THREE.Vector3(1, 1, 1), scale: 1 };
  }

  scene.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(scene);

  if (box.isEmpty()) {
    return { primitives: [], size: new THREE.Vector3(1, 1, 1), scale: 1 };
  }

  const rawSize = new THREE.Vector3();
  const center = new THREE.Vector3();
  box.getSize(rawSize);
  box.getCenter(center);

  let tx = 1;
  let ty = 1;
  let tz = 1;
  let scale = 1;

  if (typeof targetSize === 'number') {
    const maxDim = Math.max(rawSize.x, rawSize.y, rawSize.z, 1e-6);
    scale = targetSize / maxDim;
  } else if (Array.isArray(targetSize)) {
    [tx, ty, tz] = targetSize;
    scale = Math.min(
      tx / Math.max(rawSize.x, 1e-6),
      ty / Math.max(rawSize.y, 1e-6),
      tz / Math.max(rawSize.z, 1e-6)
    );
  } else if (targetSize && typeof targetSize === 'object') {
    tx = targetSize.x ?? 1;
    ty = targetSize.y ?? 1;
    tz = targetSize.z ?? 1;
    scale = Math.min(
      tx / Math.max(rawSize.x, 1e-6),
      ty / Math.max(rawSize.y, 1e-6),
      tz / Math.max(rawSize.z, 1e-6)
    );
  }

  const translateMatrix = new THREE.Matrix4().makeTranslation(-center.x, -box.min.y, -center.z);
  const scaleMatrix = new THREE.Matrix4().makeScale(scale, scale, scale);
  const normalizeMatrix = new THREE.Matrix4().multiplyMatrices(scaleMatrix, translateMatrix);

  const primitives = [];

  scene.traverse((obj) => {
    if (!obj.isMesh || !obj.geometry) return;

    const clonedGeo = obj.geometry.clone();
    const bakedMatrix = new THREE.Matrix4().multiplyMatrices(normalizeMatrix, obj.matrixWorld);
    clonedGeo.applyMatrix4(bakedMatrix);

    if (!clonedGeo.attributes.normal) {
      clonedGeo.computeVertexNormals();
    }
    clonedGeo.computeBoundingBox();
    clonedGeo.computeBoundingSphere();

    const sourceMat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
    const mat = sourceMat
      ? sourceMat.clone()
      : new THREE.MeshStandardMaterial({ color: '#94a3b8', roughness: 0.6, metalness: 0.2 });

    if ('envMapIntensity' in mat) {
      mat.envMapIntensity = Math.max(mat.envMapIntensity ?? 1.0, 0.85);
    }
    mat.needsUpdate = true;

    primitives.push({
      geometry: clonedGeo,
      material: mat,
      name: obj.name || `mesh_${primitives.length}`,
    });
  });

  const normalizedSize = rawSize.clone().multiplyScalar(scale);
  return { primitives, size: normalizedSize, scale };
}

/**
 * React ErrorBoundary protecting GLTF / texture loading with clean procedural PBR fallbacks.
 */
export class AssetErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error) {
    if (this.props.onError) {
      this.props.onError(error);
    }
  }

  render() {
    if (this.state.hasError) {
      return this.props.fallback ?? null;
    }
    return this.props.children;
  }
}

// ==========================================
// PROCEDURAL PBR FALLBACK PRIMITIVES (Y=0 ALIGNED)
// ==========================================
function mergeTranslatedGeometry(geo, x, y, z) {
  const g = geo.clone();
  g.translate(x, y, z);
  return g;
}

function createProceduralRackPrimitives([w, h, d] = [1.5, 2.3, 1.5]) {
  const steelMat = new THREE.MeshStandardMaterial({
    color: '#1e293b',
    roughness: 0.38,
    metalness: 0.78,
  });
  const beamMat = new THREE.MeshStandardMaterial({
    color: '#ea580c',
    roughness: 0.42,
    metalness: 0.55,
  });
  const deckMat = new THREE.MeshStandardMaterial({
    color: '#475569',
    roughness: 0.6,
    metalness: 0.4,
  });

  const postThick = 0.08;
  const hw = w / 2 - postThick / 2;
  const hd = d / 2 - postThick / 2;
  const primitives = [];

  const postGeo = new THREE.BoxGeometry(postThick, h, postThick);
  [
    [-hw, h / 2, -hd],
    [hw, h / 2, -hd],
    [-hw, h / 2, hd],
    [hw, h / 2, hd],
  ].forEach(([px, py, pz], idx) => {
    primitives.push({
      geometry: mergeTranslatedGeometry(postGeo, px, py, pz),
      material: steelMat,
      name: `proc_post_${idx}`,
    });
  });
  postGeo.dispose();

  const beamGeo = new THREE.BoxGeometry(w - postThick, 0.08, 0.07);
  const deckGeo = new THREE.BoxGeometry(w - postThick * 2, 0.035, d - postThick * 2);
  [0.14, h * 0.48, h * 0.92].forEach((levelY, idx) => {
    primitives.push({
      geometry: mergeTranslatedGeometry(beamGeo, 0, levelY, hd),
      material: beamMat,
      name: `proc_beam_f_${idx}`,
    });
    primitives.push({
      geometry: mergeTranslatedGeometry(beamGeo, 0, levelY, -hd),
      material: beamMat,
      name: `proc_beam_b_${idx}`,
    });
    if (idx < 2) {
      primitives.push({
        geometry: mergeTranslatedGeometry(deckGeo, 0, levelY + 0.03, 0),
        material: deckMat,
        name: `proc_deck_${idx}`,
      });
    }
  });
  beamGeo.dispose();
  deckGeo.dispose();

  return { primitives, size: new THREE.Vector3(w, h, d), scale: 1 };
}

function createProceduralPalletPrimitives(size = 1.35) {
  const woodMat = new THREE.MeshStandardMaterial({
    color: '#a16207',
    roughness: 0.85,
    metalness: 0.05,
  });
  const geo = new THREE.BoxGeometry(size, 0.14, size * 0.85);
  geo.translate(0, 0.07, 0);
  return {
    primitives: [{ geometry: geo, material: woodMat, name: 'proc_pallet' }],
    size: new THREE.Vector3(size, 0.14, size * 0.85),
    scale: 1,
  };
}

function createProceduralBoxPrimitives(size = 0.42, color = '#c89666') {
  const boxMat = new THREE.MeshStandardMaterial({
    color,
    roughness: 0.82,
    metalness: 0.04,
  });
  const tapeMat = new THREE.MeshStandardMaterial({
    color: '#e2c08d',
    roughness: 0.55,
    metalness: 0.05,
  });
  const body = new THREE.BoxGeometry(size, size * 0.88, size * 0.92);
  body.translate(0, size * 0.44, 0);
  const tape = new THREE.BoxGeometry(size * 0.18, 0.015, size * 0.93);
  tape.translate(0, size * 0.885, 0);
  return {
    primitives: [
      { geometry: body, material: boxMat, name: 'proc_box_body' },
      { geometry: tape, material: tapeMat, name: 'proc_box_tape' },
    ],
    size: new THREE.Vector3(size, size * 0.89, size * 0.92),
    scale: 1,
  };
}

function createProceduralCratePrimitives(size = 0.45) {
  const crateMat = new THREE.MeshStandardMaterial({
    color: '#1d4ed8',
    roughness: 0.45,
    metalness: 0.08,
  });
  const rimMat = new THREE.MeshStandardMaterial({
    color: '#1e40af',
    roughness: 0.4,
    metalness: 0.1,
  });
  const body = new THREE.BoxGeometry(size, size * 0.68, size * 0.78);
  body.translate(0, size * 0.34, 0);
  const rim = new THREE.BoxGeometry(size * 1.06, size * 0.08, size * 0.84);
  rim.translate(0, size * 0.68, 0);
  return {
    primitives: [
      { geometry: body, material: crateMat, name: 'proc_crate_body' },
      { geometry: rim, material: rimMat, name: 'proc_crate_rim' },
    ],
    size: new THREE.Vector3(size * 1.06, size * 0.72, size * 0.84),
    scale: 1,
  };
}

function createProceduralBollardPrimitives(height = 1.05) {
  const yellowMat = new THREE.MeshStandardMaterial({
    color: '#eab308',
    roughness: 0.38,
    metalness: 0.55,
  });
  const baseMat = new THREE.MeshStandardMaterial({
    color: '#0f172a',
    roughness: 0.5,
    metalness: 0.75,
  });
  const post = new THREE.CylinderGeometry(0.11, 0.11, height, 14);
  post.translate(0, height / 2, 0);
  const base = new THREE.BoxGeometry(0.34, 0.05, 0.34);
  base.translate(0, 0.025, 0);
  return {
    primitives: [
      { geometry: post, material: yellowMat, name: 'proc_bollard_post' },
      { geometry: base, material: baseMat, name: 'proc_bollard_base' },
    ],
    size: new THREE.Vector3(0.34, height, 0.34),
    scale: 1,
  };
}

// ==========================================
// GENERIC INSTANCED PRIMITIVE RENDERER
// ==========================================
function InstancedModelPrimitives({ primitives, transforms, castShadow = true, receiveShadow = true }) {
  const meshRefs = useRef([]);
  const count = transforms.length;

  useLayoutEffect(() => {
    if (count === 0) return;
    meshRefs.current.forEach((mesh) => {
      if (!mesh) return;
      for (let i = 0; i < count; i++) {
        mesh.setMatrixAt(i, transforms[i]);
      }
      mesh.count = count;
      mesh.instanceMatrix.needsUpdate = true;
    });
  }, [primitives, transforms, count]);

  if (!primitives || primitives.length === 0 || count === 0) return null;

  return (
    <group raycast={NO_RAYCAST}>
      {primitives.map((prim, idx) => (
        <instancedMesh
          key={`${prim.name}_${idx}_${count}`}
          ref={(el) => {
            meshRefs.current[idx] = el;
          }}
          args={[prim.geometry, prim.material, count]}
          castShadow={castShadow}
          receiveShadow={receiveShadow}
          frustumCulled={false}
          raycast={NO_RAYCAST}
        />
      ))}
    </group>
  );
}

// ==========================================
// GLB HOOK WRAPPERS (INDIVIDUALLY SUSPENDED)
// ==========================================
function NormalizedGLBInstances({ path, targetSize, transforms, castShadow = true, receiveShadow = true }) {
  const gltf = useGLTF(path);
  const normalized = useMemo(
    () => normalizeGLTFGeometry(gltf.scene, targetSize),
    [gltf.scene, targetSize]
  );

  useEffect(() => {
    return () => {
      normalized.primitives.forEach((p) => {
        p.geometry?.dispose?.();
        p.material?.dispose?.();
      });
    };
  }, [normalized]);

  return (
    <InstancedModelPrimitives
      primitives={normalized.primitives}
      transforms={transforms}
      castShadow={castShadow}
      receiveShadow={receiveShadow}
    />
  );
}

function ResilientGLBInstances({
  path,
  targetSize,
  transforms,
  fallbackFactory,
  castShadow = true,
  receiveShadow = true,
}) {
  const fallbackAsset = useMemo(() => fallbackFactory(), [fallbackFactory]);

  useEffect(() => {
    return () => {
      fallbackAsset.primitives.forEach((p) => {
        p.geometry?.dispose?.();
        p.material?.dispose?.();
      });
    };
  }, [fallbackAsset]);

  const fallbackNode = (
    <InstancedModelPrimitives
      primitives={fallbackAsset.primitives}
      transforms={transforms}
      castShadow={castShadow}
      receiveShadow={receiveShadow}
    />
  );

  return (
    <AssetErrorBoundary fallback={fallbackNode}>
      <Suspense fallback={fallbackNode}>
        <NormalizedGLBInstances
          path={path}
          targetSize={targetSize}
          transforms={transforms}
          castShadow={castShadow}
          receiveShadow={receiveShadow}
        />
      </Suspense>
    </AssetErrorBoundary>
  );
}

// ==========================================
// 1. INSTANCED WAREHOUSE RACKS (100 SLOTS)
// ==========================================
export function InstancedWarehouseRacks({
  slots,
  activeLayoutMap,
  selectedSlotId,
  gridToWorld,
  getVelocityLEDColor,
  activeBatchStops,
  highGraphics = false,
}) {
  const ledMeshRef = useRef();
  const ledHousingRef = useRef();
  const swapTargetRingRef = useRef();
  const batchRingRef = useRef();
  const rackShadowProxyRef = useRef();

  // Memoize target dimensions so NormalizedGLBInstances doesn't re-normalize on every render
  // rack_large_empty_a01 raw ~4.0x3.01x2.07; rotated 90deg Y -> ~1.11m(X) x 1.62m(Y) x 2.15m(Z)
  const rackTarget = useMemo(() => [2.15, 2.3, 1.5], []);
  // pallet_a01 raw ~1.20x0.21x0.80; rotated 90deg Y -> ~0.77m(X) x 0.20m(Y) x 1.16m(Z)
  const palletTarget = useMemo(() => [1.35, 0.2, 0.92], []);
  const boxATarget = useMemo(() => [0.42, 0.42, 0.42], []);
  const boxBTarget = useMemo(() => [0.42, 0.42, 0.42], []);
  const crateTarget = useMemo(() => [0.45, 0.4, 0.45], []);

  // Build world matrices for all 100 racks, 200 shelf pallets, and shelf boxes/crates
  const {
    rackTransforms,
    palletTransforms,
    boxATransforms,
    boxBTransforms,
    crateTransforms,
    ledTransforms,
    ledHousingTransforms,
    slotPositions,
  } = useMemo(() => {
    const racks = [];
    const pallets = [];
    const boxesA = [];
    const boxesB = [];
    const crates = [];
    const leds = [];
    const ledHousings = [];
    const positions = [];

    const dummy = new THREE.Object3D();

    slots.forEach((slot) => {
      const [wx, , wz] = gridToWorld(slot.rackX, slot.rackY, 0);
      positions.push({ slot, wx, wz });

      // 1. Rack base at Y = 0, rotated 90deg Y so open aisle bays face -X/+X aisles
      dummy.position.set(wx, 0, wz);
      dummy.rotation.set(0, Math.PI / 2, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      racks.push(dummy.matrix.clone());

      // 2. LED housing & emissive LED strip on front-top beam (+Z face for clear top/iso visibility)
      dummy.position.set(wx, 1.66, wz + 0.72);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      ledHousings.push(dummy.matrix.clone());

      dummy.position.set(wx, 1.66, wz + 0.745);
      dummy.updateMatrix();
      leds.push(dummy.matrix.clone());

      // 3. Two wooden pallets per rack (lower shelf & upper shelf)
      const shelfHeights = [0.04, 0.84];
      shelfHeights.forEach((sy, tierIdx) => {
        dummy.position.set(wx, sy, wz);
        dummy.rotation.set(0, Math.PI / 2, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        pallets.push(dummy.matrix.clone());

        // 4. Deterministic cargo items (boxes A, B, crates) seated on top of each pallet
        // Use 2 slightly larger items per shelf and favor lightweight box_a (554 tris)
        // over high-poly box_b (15k tris) and crate (58k tris) to keep frame tris lean.
        const palletTopY = sy + 0.19;
        const offsets = [
          [-0.08, -0.28],
          [0.08, 0.28],
        ];

        offsets.forEach(([ox, oz], itemIdx) => {
          const seed = slot.slotId * 17 + tierIdx * 7 + itemIdx * 3;
          const hVal = hashSlot(seed);
          // Leave occasional open slot for realistic warehouse density
          if (hVal < 0.15) return;

          const yaw = (hashSlot(seed + 1) - 0.5) * 0.28;
          const s = 1.05 + hashSlot(seed + 2) * 0.22;

          dummy.position.set(wx + ox, palletTopY, wz + oz);
          dummy.rotation.set(0, yaw, 0);
          dummy.scale.set(s, s, s);
          dummy.updateMatrix();

          if (hVal < 0.72) {
            boxesA.push(dummy.matrix.clone());
          } else if (hVal < 0.88) {
            boxesB.push(dummy.matrix.clone());
          } else {
            crates.push(dummy.matrix.clone());
          }
        });
      });
    });

    return {
      rackTransforms: racks,
      palletTransforms: pallets,
      boxATransforms: boxesA,
      boxBTransforms: boxesB,
      crateTransforms: crates,
      ledTransforms: leds,
      ledHousingTransforms: ledHousings,
      slotPositions: positions,
    };
  }, [slots, gridToWorld]);

  // Geometries & materials for velocity LED bars (1 draw call for housing, 1 draw call for LEDs)
  const ledHousingGeo = useMemo(() => new THREE.BoxGeometry(1.16, 0.11, 0.05), []);
  const ledHousingMat = useMemo(
    () => new THREE.MeshStandardMaterial({ color: '#0f172a', roughness: 0.4, metalness: 0.8 }),
    []
  );
  const ledGeo = useMemo(() => new THREE.BoxGeometry(1.06, 0.065, 0.03), []);
  const ledMat = useMemo(() => new THREE.MeshBasicMaterial({ color: '#ffffff', toneMapped: false }), []);

  // Swap target floor ring geometry/material (1 instanced draw call when a rack is selected)
  const swapRingGeo = useMemo(() => {
    const g = new THREE.RingGeometry(0.82, 0.94, 24);
    g.rotateX(-Math.PI / 2);
    return g;
  }, []);
  const swapRingMat = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color: '#c084fc',
        transparent: true,
        opacity: 0.42,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    []
  );

  // Active batch floor ring geometry/material (1 instanced draw call for all batch stops)
  const batchRingGeo = useMemo(() => {
    const g = new THREE.RingGeometry(0.72, 0.92, 32);
    g.rotateX(-Math.PI / 2);
    return g;
  }, []);
  const batchRingMat = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color: '#10b981',
        toneMapped: false,
        transparent: true,
        opacity: 0.8,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    []
  );
  const rackShadowProxyGeo = useMemo(() => {
    const g = new THREE.BoxGeometry(1.1, 1.55, 2.0);
    g.translate(0, 0.78, 0);
    return g;
  }, []);
  const rackShadowProxyMat = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        colorWrite: false,
        depthWrite: false,
      }),
    []
  );

  useEffect(() => {
    return () => {
      ledHousingGeo.dispose();
      ledHousingMat.dispose();
      ledGeo.dispose();
      ledMat.dispose();
      swapRingGeo.dispose();
      swapRingMat.dispose();
      batchRingGeo.dispose();
      batchRingMat.dispose();
      rackShadowProxyGeo.dispose();
      rackShadowProxyMat.dispose();
    };
  }, [
    ledHousingGeo,
    ledHousingMat,
    ledGeo,
    ledMat,
    swapRingGeo,
    swapRingMat,
    batchRingGeo,
    batchRingMat,
    rackShadowProxyGeo,
    rackShadowProxyMat,
  ]);

  // Update LED matrices and per-instance colors when layout or selection changes
  useLayoutEffect(() => {
    const housingMesh = ledHousingRef.current;
    const ledMesh = ledMeshRef.current;
    if (!housingMesh || !ledMesh) return;

    const tmpColor = new THREE.Color();

    slots.forEach((slot, idx) => {
      housingMesh.setMatrixAt(idx, ledHousingTransforms[idx]);
      ledMesh.setMatrixAt(idx, ledTransforms[idx]);

      const product = activeLayoutMap[slot.slotId];
      const rank = product ? product.rank : 999;
      const hex = product ? getVelocityLEDColor(rank) : '#64748b';

      tmpColor.set(hex);
      const boost = selectedSlotId === slot.slotId ? 1.8 : 1.2;
      tmpColor.multiplyScalar(boost);
      ledMesh.setColorAt(idx, tmpColor);
    });

    housingMesh.count = slots.length;
    housingMesh.instanceMatrix.needsUpdate = true;

    ledMesh.count = slots.length;
    ledMesh.instanceMatrix.needsUpdate = true;
    if (ledMesh.instanceColor) ledMesh.instanceColor.needsUpdate = true;
  }, [
    slots,
    activeLayoutMap,
    selectedSlotId,
    ledTransforms,
    ledHousingTransforms,
    getVelocityLEDColor,
  ]);

  // Update swap-target floor rings when a slot is selected
  useLayoutEffect(() => {
    const ringMesh = swapTargetRingRef.current;
    if (!ringMesh || selectedSlotId === null) return;

    const dummy = new THREE.Object3D();
    let instanceIdx = 0;

    slotPositions.forEach(({ slot, wx, wz }) => {
      if (slot.slotId === selectedSlotId) return;
      dummy.position.set(wx, 0.028, wz);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      ringMesh.setMatrixAt(instanceIdx++, dummy.matrix);
    });

    ringMesh.count = instanceIdx;
    ringMesh.instanceMatrix.needsUpdate = true;
  }, [selectedSlotId, slotPositions]);

  // Update active batch floor rings (1 instancedMesh draw call)
  const batchRingCapacity = Math.max(slots.length, 1);
  useLayoutEffect(() => {
    const mesh = batchRingRef.current;
    if (!mesh) return;

    const stops = activeBatchStops || [];
    const dummy = new THREE.Object3D();
    const count = Math.min(stops.length, batchRingCapacity);

    for (let i = 0; i < count; i++) {
      const stop = stops[i];
      const [wx, , wz] = gridToWorld(stop.rackX, stop.rackY, 0);
      dummy.position.set(wx, 0.03, wz);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    }

    mesh.count = count;
    mesh.instanceMatrix.needsUpdate = true;
  }, [activeBatchStops, gridToWorld, batchRingCapacity]);

  useLayoutEffect(() => {
    const mesh = rackShadowProxyRef.current;
    if (!mesh || highGraphics || rackTransforms.length === 0) return;
    for (let i = 0; i < rackTransforms.length; i++) {
      mesh.setMatrixAt(i, rackTransforms[i]);
    }
    mesh.count = rackTransforms.length;
    mesh.instanceMatrix.needsUpdate = true;
  }, [rackTransforms, highGraphics]);

  // Fallback factories (memoized so ResilientGLBInstances doesn't recreate unnecessarily)
  const fallbackRack = useMemo(() => () => createProceduralRackPrimitives([1.5, 2.3, 1.5]), []);
  const fallbackPallet = useMemo(() => () => createProceduralPalletPrimitives(1.28), []);
  const fallbackBoxA = useMemo(() => () => createProceduralBoxPrimitives(0.42, '#c89666'), []);
  const fallbackBoxB = useMemo(() => () => createProceduralBoxPrimitives(0.42, '#b5835a'), []);
  const fallbackCrate = useMemo(() => () => createProceduralCratePrimitives(0.45), []);

  const selectedPos = useMemo(() => {
    if (selectedSlotId === null) return null;
    return slotPositions.find((p) => p.slot.slotId === selectedSlotId) || null;
  }, [selectedSlotId, slotPositions]);

  return (
    <group raycast={NO_RAYCAST}>
      {/* 1. Instanced GLTF Racks (full rack shadow in High mode; lightweight 1,200-tri proxy in Performance mode) */}
      <ResilientGLBInstances
        path={MODEL_PATHS.rack}
        targetSize={rackTarget}
        transforms={rackTransforms}
        fallbackFactory={fallbackRack}
        castShadow={highGraphics}
        receiveShadow
      />
      {!highGraphics && rackTransforms.length > 0 && (
        <instancedMesh
          ref={rackShadowProxyRef}
          args={[rackShadowProxyGeo, rackShadowProxyMat, rackTransforms.length]}
          castShadow
          frustumCulled={false}
          raycast={NO_RAYCAST}
        />
      )}

      {/* 2. Instanced GLTF Wooden Pallets (no shadow pass to keep 60 FPS) */}
      <ResilientGLBInstances
        path={MODEL_PATHS.pallet}
        targetSize={palletTarget}
        transforms={palletTransforms}
        fallbackFactory={fallbackPallet}
        castShadow={false}
        receiveShadow={false}
      />

      {/* 3. Instanced GLTF Cardboard Boxes A & B + Storage Crates (no shadow pass) */}
      <ResilientGLBInstances
        path={MODEL_PATHS.boxA}
        targetSize={boxATarget}
        transforms={boxATransforms}
        fallbackFactory={fallbackBoxA}
        castShadow={false}
        receiveShadow={false}
      />
      <ResilientGLBInstances
        path={MODEL_PATHS.boxB}
        targetSize={boxBTarget}
        transforms={boxBTransforms}
        fallbackFactory={fallbackBoxB}
        castShadow={false}
        receiveShadow={false}
      />
      <ResilientGLBInstances
        path={MODEL_PATHS.crate}
        targetSize={crateTarget}
        transforms={crateTransforms}
        fallbackFactory={fallbackCrate}
        castShadow={false}
        receiveShadow={false}
      />

      {/* 4. Instanced Velocity Heatmap LED Status Bars (raycast=null) */}
      <instancedMesh
        ref={ledHousingRef}
        args={[ledHousingGeo, ledHousingMat, slots.length]}
        frustumCulled={false}
        raycast={NO_RAYCAST}
      />
      <instancedMesh
        ref={ledMeshRef}
        args={[ledGeo, ledMat, slots.length]}
        frustumCulled={false}
        raycast={NO_RAYCAST}
      />

      {/* 5. Click-to-Swap Selection Cyan Glow Ring + Overhead Halo */}
      {selectedPos && (
        <group position={[selectedPos.wx, 0, selectedPos.wz]} raycast={NO_RAYCAST}>
          <mesh position={[0, 0.035, 0]} rotation={[-Math.PI / 2, 0, 0]} raycast={NO_RAYCAST}>
            <ringGeometry args={[0.78, 1.05, 36]} />
            <meshBasicMaterial
              color="#38bdf8"
              toneMapped={false}
              transparent
              opacity={0.95}
              side={THREE.DoubleSide}
            />
          </mesh>
          <mesh position={[0, 2.55, 0]} rotation={[-Math.PI / 2, 0, 0]} raycast={NO_RAYCAST}>
            <ringGeometry args={[0.42, 0.65, 32]} />
            <meshBasicMaterial color="#38bdf8" toneMapped={false} side={THREE.DoubleSide} />
          </mesh>
        </group>
      )}

      {/* 6. Swap Target Indicators (1 InstancedMesh draw call) */}
      {selectedSlotId !== null && slots.length > 1 && (
        <instancedMesh
          ref={swapTargetRingRef}
          args={[swapRingGeo, swapRingMat, slots.length - 1]}
          frustumCulled={false}
          raycast={NO_RAYCAST}
        />
      )}

      {/* 7. Active Batch Target Rack Floor Rings (1 instancedMesh draw call, raycast=null) */}
      <instancedMesh
        ref={batchRingRef}
        args={[batchRingGeo, batchRingMat, batchRingCapacity]}
        visible={Boolean(activeBatchStops && activeBatchStops.length > 0)}
        frustumCulled={false}
        raycast={NO_RAYCAST}
      />
    </group>
  );
}

// ==========================================
// 2. INSTANCED PERIMETER PROPS & LOADING DOCK DOORS
// ==========================================
export function WarehouseProps({ GRID_W, GRID_H, CELL_SIZE, DOCK_COORD, gridToWorld }) {
  const palletTarget = useMemo(() => [1.35, 0.18, 1.35], []);
  const crateTarget = useMemo(() => [0.48, 0.44, 0.48], []);
  const bollardTarget = useMemo(() => [1.45, 1.15, 0.4], []);

  const fallbackPallet = useMemo(() => () => createProceduralPalletPrimitives(1.35), []);
  const fallbackCrate = useMemo(() => () => createProceduralCratePrimitives(0.48), []);
  const fallbackBollard = useMemo(() => () => createProceduralBollardPrimitives(1.05), []);

  // Compute non-walkable perimeter positions (strictly outside A* aisles 0..GRID_W-1 x 0..GRID_H-1)
  const { stagingPallets, stagingCrates, safetyBollards, dockDoors } = useMemo(() => {
    const pallets = [];
    const crates = [];
    const bollards = [];
    const doors = [];

    const dummy = new THREE.Object3D();

    // A. Staging pallets & crates near the front packing dock apron (Y = -0.35, outside 0..15)
    const frontOffsets = [-4.2, -2.8, 2.8, 4.2, 5.6];
    frontOffsets.forEach((ox, idx) => {
      const [wx, , wz] = gridToWorld(DOCK_COORD.x + ox, -0.35, 0);
      dummy.position.set(wx, 0, wz);
      dummy.rotation.set(0, idx % 2 === 0 ? 0.05 : -0.06, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      pallets.push(dummy.matrix.clone());

      // Stack a crate on every other staging pallet
      if (idx % 2 === 0) {
        dummy.position.set(wx - 0.2, 0.16, wz + 0.1);
        dummy.rotation.set(0, 0.18, 0);
        dummy.updateMatrix();
        crates.push(dummy.matrix.clone());
      }
    });

    // B. Back-wall staging pallets & crates (gy = 13.95, between back cross-aisle 13.4 and back wall 14.5)
    [1.5, 5.5, 10.5, 15.5, 19.5].forEach((gx, idx) => {
      const [wx, , wz] = gridToWorld(gx, 13.95, 0);
      dummy.position.set(wx, 0, wz);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      pallets.push(dummy.matrix.clone());

      dummy.position.set(wx + (idx % 2 === 0 ? 0.22 : -0.22), 0.16, wz);
      dummy.rotation.set(0, idx * 0.2, 0);
      dummy.updateMatrix();
      crates.push(dummy.matrix.clone());
    });

    // C. Safety barriers / bollards flanking the Packing Dock & wall columns (outside walkable paths)
    const bollardPlacements = [
      { gx: DOCK_COORD.x - 2.35, gy: -0.15, ry: Math.PI / 2 },
      { gx: DOCK_COORD.x + 2.35, gy: -0.15, ry: Math.PI / 2 },
      { gx: -0.38, gy: 2.0, ry: Math.PI / 2 },
      { gx: -0.38, gy: 6.0, ry: Math.PI / 2 },
      { gx: -0.38, gy: 10.0, ry: Math.PI / 2 },
      { gx: GRID_W + 0.25, gy: 2.0, ry: Math.PI / 2 },
      { gx: GRID_W + 0.25, gy: 6.0, ry: Math.PI / 2 },
      { gx: GRID_W + 0.25, gy: 10.0, ry: Math.PI / 2 },
    ];
    bollardPlacements.forEach(({ gx, gy, ry }) => {
      const [wx, , wz] = gridToWorld(gx, gy, 0);
      dummy.position.set(wx, 0, wz);
      dummy.rotation.set(0, ry, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      bollards.push(dummy.matrix.clone());
    });

    // D. Roll-up loading dock doors embedded along the back perimeter wall
    const backWallZ = (14.5 - GRID_H / 2 + 0.5) * CELL_SIZE - 0.28;
    [3.5, 10.5, 17.5].forEach((gx) => {
      const [wx] = gridToWorld(gx, 14.5, 0);
      doors.push([wx, 0, backWallZ]);
    });

    return {
      stagingPallets: pallets,
      stagingCrates: crates,
      safetyBollards: bollards,
      dockDoors: doors,
    };
  }, [GRID_W, GRID_H, CELL_SIZE, DOCK_COORD, gridToWorld]);

  // Shared materials for roll-up loading dock doors (zero raycast)
  const doorFrameMat = useMemo(
    () => new THREE.MeshStandardMaterial({ color: '#1e293b', roughness: 0.4, metalness: 0.75 }),
    []
  );
  const doorPanelMat = useMemo(
    () => new THREE.MeshStandardMaterial({ color: '#94a3b8', roughness: 0.45, metalness: 0.6 }),
    []
  );
  const doorHazardMat = useMemo(
    () => new THREE.MeshStandardMaterial({ color: '#f59e0b', roughness: 0.5, metalness: 0.2 }),
    []
  );

  // Merge all static roll-up loading dock doors by shared material (3 draw calls total)
  const mergedDoors = useMemo(() => {
    const frameGeos = [];
    const panelGeos = [];
    const hazardGeos = [];

    const pushTranslated = (list, geo, x, y, z) => {
      const g = geo.clone();
      g.translate(x, y, z);
      list.push(g);
    };

    const postGeo = new THREE.BoxGeometry(0.18, 4.2, 0.24);
    const lintelGeo = new THREE.BoxGeometry(4.08, 0.22, 0.26);
    const slatGeo = new THREE.BoxGeometry(3.72, 0.54, 0.08);
    const headerGeo = new THREE.BoxGeometry(3.8, 0.14, 0.12);

    dockDoors.forEach(([dx, dy, dz]) => {
      pushTranslated(frameGeos, postGeo, dx - 1.95, dy + 2.1, dz);
      pushTranslated(frameGeos, postGeo, dx + 1.95, dy + 2.1, dz);
      pushTranslated(frameGeos, lintelGeo, dx, dy + 4.2, dz);

      [0.5, 1.1, 1.7, 2.3, 2.9, 3.5].forEach((slatY) => {
        pushTranslated(panelGeos, slatGeo, dx, dy + slatY, dz + 0.02);
      });

      pushTranslated(hazardGeos, headerGeo, dx, dy + 4.45, dz + 0.04);
    });

    postGeo.dispose();
    lintelGeo.dispose();
    slatGeo.dispose();
    headerGeo.dispose();

    const frames = frameGeos.length > 0 ? mergeGeometries(frameGeos, false) : null;
    const panels = panelGeos.length > 0 ? mergeGeometries(panelGeos, false) : null;
    const hazards = hazardGeos.length > 0 ? mergeGeometries(hazardGeos, false) : null;

    frameGeos.forEach((g) => g.dispose());
    panelGeos.forEach((g) => g.dispose());
    hazardGeos.forEach((g) => g.dispose());

    return { frames, panels, hazards };
  }, [dockDoors]);

  useEffect(() => {
    return () => {
      doorFrameMat.dispose();
      doorPanelMat.dispose();
      doorHazardMat.dispose();
      mergedDoors.frames?.dispose();
      mergedDoors.panels?.dispose();
      mergedDoors.hazards?.dispose();
    };
  }, [doorFrameMat, doorPanelMat, doorHazardMat, mergedDoors]);

  return (
    <group raycast={NO_RAYCAST}>
      {/* Staging Pallets (no shadow pass) */}
      <ResilientGLBInstances
        path={MODEL_PATHS.pallet}
        targetSize={palletTarget}
        transforms={stagingPallets}
        fallbackFactory={fallbackPallet}
        castShadow={false}
        receiveShadow={false}
      />

      {/* Staging Crates (no shadow pass) */}
      <ResilientGLBInstances
        path={MODEL_PATHS.crate}
        targetSize={crateTarget}
        transforms={stagingCrates}
        fallbackFactory={fallbackCrate}
        castShadow={false}
        receiveShadow={false}
      />

      {/* Safety Barriers (dock_prop.glb, no shadow pass) */}
      <ResilientGLBInstances
        path={MODEL_PATHS.dockProp}
        targetSize={bollardTarget}
        transforms={safetyBollards}
        fallbackFactory={fallbackBollard}
        castShadow={false}
        receiveShadow
      />

      {/* Merged Roll-Up Industrial Loading Dock Doors (3 draw calls, no shadow pass) */}
      {mergedDoors.frames && (
        <mesh geometry={mergedDoors.frames} material={doorFrameMat} raycast={NO_RAYCAST} />
      )}
      {mergedDoors.panels && (
        <mesh geometry={mergedDoors.panels} material={doorPanelMat} receiveShadow raycast={NO_RAYCAST} />
      )}
      {mergedDoors.hazards && (
        <mesh geometry={mergedDoors.hazards} material={doorHazardMat} raycast={NO_RAYCAST} />
      )}
    </group>
  );
}

// ==========================================
// 3. NON-BLOCKING IDLE PRELOAD
// ==========================================
// oxlint-disable-next-line react/only-export-components
export function scheduleSimReadyAssetPreload() {
  const preloadAll = () => {
    Object.values(MODEL_PATHS).forEach((path) => {
      try {
        useGLTF.preload(path);
      } catch {
        // Ignore preload errors; AssetErrorBoundary handles runtime fallback
      }
    });
  };

  if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
    const id = window.requestIdleCallback(preloadAll, { timeout: 2500 });
    return () => window.cancelIdleCallback(id);
  }
  const timer = setTimeout(preloadAll, 300);
  return () => clearTimeout(timer);
}
