import React, { useEffect, useLayoutEffect, useMemo, useRef, useState, Suspense } from 'react';
import { useFrame } from '@react-three/fiber';
import { useGLTF, Html } from '@react-three/drei';
import * as THREE from 'three';
import { SkeletonUtils } from 'three-stdlib';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

const NO_RAYCAST = () => null;

const WORKER_MODEL_PATHS = {
  male: '/models/worker/character_male.glb',
  female: '/models/worker/character_female.glb',
  animations: '/models/worker/animations.glb',
};

const TARGET_STANDING_HEIGHT = 1.75;
const BASE_WALK_SPEED = 1.6; // Real-world 1x walking speed (m/s) synced to Walk_Loop stride
const CART_HANDLE_Y = 1.02; // Handle height ~1.0 m
const CART_HANDLE_Z = 0.3; // Swept back to comfortable bent-elbow reach
const CART_CHASSIS_FRONT_Z = 1.28; // < 1.35m conservative rack AABB clearance so 90-deg turns never enter racks
const CART_CHASSIS_REAR_Z = 0.62; // >20cm ahead of max Walk_Loop foot swing (+0.40m)
const CART_CHASSIS_DEPTH = CART_CHASSIS_FRONT_Z - CART_CHASSIS_REAR_Z; // 0.66m
const CART_CENTER_Z = (CART_CHASSIS_FRONT_Z + CART_CHASSIS_REAR_Z) * 0.5; // 0.95m

const SHIRT_BONES = new Set([
  'spine_01',
  'spine_02',
  'spine_03',
  'clavicle_l',
  'clavicle_r',
  'upperarm_l',
  'upperarm_r',
]);
const PANTS_BONES = new Set(['pelvis', 'thigh_l', 'thigh_r', 'calf_l', 'calf_r']);
const BOOT_BONES = new Set(['foot_l', 'foot_r', 'ball_l', 'ball_r', 'ball_leaf_l', 'ball_leaf_r']);

/**
 * ErrorBoundary protecting rigged Quaternius GLB workers so any missing asset
 * falls back cleanly without breaking the simulation.
 */
class WorkerErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error) {
    console.warn('[QuaterniusWorker] Falling back to procedural worker:', error?.message || error);
  }

  render() {
    if (this.state.hasError) {
      return this.props.fallback ?? null;
    }
    return this.props.children;
  }
}

/**
 * Attach RGB vertex colors to a geometry so heterogeneous parts can merge into 1 draw call.
 */
function applyVertexColor(geo, hexColor) {
  const c = new THREE.Color(hexColor);
  const count = geo.attributes.position.count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geo;
}

/**
 * Build merged 1-draw-call picking cart frame: chassis deck + 4 wheels + slanted push handle.
 */
function createMergedCartFrameGeometry() {
  const parts = [];

  // 1. Main chassis deck (#0284c7 sky steel)
  const chassis = new THREE.BoxGeometry(0.9, 0.2, CART_CHASSIS_DEPTH);
  chassis.translate(0, 0.24, 0);
  applyVertexColor(chassis, '#0284c7');
  parts.push(chassis);

  // 2. 4 heavy industrial caster wheels (#0f172a)
  const wheelBase = new THREE.CylinderGeometry(0.1, 0.1, 0.12, 14);
  wheelBase.rotateZ(Math.PI / 2);
  for (const x of [-0.42, 0.42]) {
    for (const z of [-0.23, 0.23]) {
      const g = wheelBase.clone();
      g.translate(x, 0.1, z);
      applyVertexColor(g, '#0f172a');
      parts.push(g);
    }
  }
  wheelBase.dispose();

  // 3. Slanted handle frame + horizontal grip bar (#1e293b)
  const zDeck = CART_CHASSIS_REAR_Z - CART_CENTER_Z;
  const zGrip = CART_HANDLE_Z - CART_CENTER_Z;
  const yBottom = 0.32;
  const yTop = CART_HANDLE_Y;

  const pBot = new THREE.Vector3(0, yBottom, zDeck);
  const pTop = new THREE.Vector3(0, yTop, zGrip);
  const uprightDir = pTop.clone().sub(pBot);
  const uprightLen = uprightDir.length();
  const uprightMid = pBot.clone().add(pTop).multiplyScalar(0.5);
  const uprightQuat = new THREE.Quaternion().setFromUnitVectors(
    new THREE.Vector3(0, 1, 0),
    uprightDir.clone().normalize()
  );

  for (const sx of [-0.34, 0.34]) {
    const post = new THREE.CylinderGeometry(0.022, 0.024, uprightLen, 10);
    post.applyQuaternion(uprightQuat);
    post.translate(sx, uprightMid.y, uprightMid.z);
    applyVertexColor(post, '#1e293b');
    parts.push(post);
  }

  const midCross = new THREE.CylinderGeometry(0.018, 0.018, 0.68, 10);
  midCross.rotateZ(Math.PI / 2);
  midCross.translate(0, (yBottom + yTop) * 0.5, (zDeck + zGrip) * 0.5);
  applyVertexColor(midCross, '#1e293b');
  parts.push(midCross);

  const gripBar = new THREE.CylinderGeometry(0.026, 0.026, 0.72, 12);
  gripBar.rotateZ(Math.PI / 2);
  gripBar.translate(0, yTop, zGrip);
  applyVertexColor(gripBar, '#1e293b');
  parts.push(gripBar);

  const merged = mergeGeometries(parts, false);
  parts.forEach((g) => g.dispose());
  return merged;
}

/**
 * Create a clean non-interleaved copy of a SkinnedMesh BufferGeometry so vertex
 * positions, clothing zone attributes, and boot extrusions never mutate cached GLTF data.
 */
function cloneUninterleavedGeometry(srcGeo) {
  const dst = new THREE.BufferGeometry();
  const vCount = srcGeo.attributes.position.count;

  const copyVec = (name, itemSize, Typed) => {
    const attr = srcGeo.attributes[name];
    if (!attr) return null;
    const arr = new Typed(vCount * itemSize);
    for (let i = 0; i < vCount; i++) {
      arr[i * itemSize] = attr.getX(i);
      if (itemSize >= 2) arr[i * itemSize + 1] = attr.getY(i);
      if (itemSize >= 3) arr[i * itemSize + 2] = attr.getZ(i);
      if (itemSize >= 4) arr[i * itemSize + 3] = attr.getW(i);
    }
    const outAttr = new THREE.BufferAttribute(arr, itemSize);
    dst.setAttribute(name, outAttr);
    return outAttr;
  };

  copyVec('position', 3, Float32Array);
  copyVec('normal', 3, Float32Array);
  copyVec('uv', 2, Float32Array);
  copyVec('skinIndex', 4, Uint16Array);
  copyVec('skinWeight', 4, Float32Array);

  if (srcGeo.index) {
    const idxAttr = srcGeo.index;
    const iCount = idxAttr.count;
    const idxArr = iCount > 65535 ? new Uint32Array(iCount) : new Uint16Array(iCount);
    for (let i = 0; i < iCount; i++) {
      idxArr[i] = idxAttr.getX(i);
    }
    dst.setIndex(new THREE.BufferAttribute(idxArr, 1));
  }

  return dst;
}

/**
 * Clone body material and override diffuseColor/roughness/normal-map in clothed zones
 * (1=Navy Shirt, 2=Dark Trousers, 3=Black Boots) while keeping skin intact in zone 0.
 */
function createClothingBodyMaterial(sourceMat) {
  const mat = sourceMat.clone();
  // Disable vertexColors because we omit COLOR_0 (all-white) when de-interleaving;
  // leaving it true causes WebGL to multiply the mesh by (0,0,0) black!
  mat.vertexColors = false;
  mat.customProgramCacheKey = () => 'quaternius-clothing-zones-v3';

  const shirtColor = new THREE.Color('#1e3a8a').lerp(new THREE.Color('#0f172a'), 0.35); // Classic workwear navy shirt
  const pantsColor = new THREE.Color('#273244'); // Dark slate work trousers
  const bootColor = new THREE.Color('#090d14'); // Black leather work boots

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uShirtColor = { value: shirtColor };
    shader.uniforms.uPantsColor = { value: pantsColor };
    shader.uniforms.uBootColor = { value: bootColor };

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute float aClothingZone;
        varying float vClothingZone;`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vClothingZone = aClothingZone;`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform vec3 uShirtColor;
        uniform vec3 uPantsColor;
        uniform vec3 uBootColor;
        varying float vClothingZone;`
      )
      .replace(
        '#include <map_fragment>',
        `#include <map_fragment>
        float cz = floor(vClothingZone + 0.5);
        if (cz > 0.5 && cz < 1.5) {
          diffuseColor.rgb = uShirtColor;
        } else if (cz >= 1.5 && cz < 2.5) {
          diffuseColor.rgb = uPantsColor;
        } else if (cz >= 2.5) {
          diffuseColor.rgb = uBootColor;
        }`
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        float rCz = floor(vClothingZone + 0.5);
        if (rCz > 0.5 && rCz < 1.5) {
          roughnessFactor = 0.85;
        } else if (rCz >= 1.5 && rCz < 2.5) {
          roughnessFactor = 0.88;
        } else if (rCz >= 2.5) {
          roughnessFactor = 0.42;
        }`
      )
      .replace(
        '#include <normal_fragment_maps>',
        `vec3 qBaseNormal = normal;
        #include <normal_fragment_maps>
        if (vClothingZone > 0.5) {
          // Smooth out bare muscle abs/rib normal bumps beneath fabric
          normal = normalize(mix(qBaseNormal, normal, 0.14));
        }`
      );
  };

  mat.needsUpdate = true;
  return mat;
}

/**
 * Create safety orange vest material with two crisp horizontal reflective bands.
 */
function createSkinnedVestMaterial() {
  const mat = new THREE.MeshStandardMaterial({
    color: '#f97316',
    roughness: 0.72,
    metalness: 0.06,
    side: THREE.DoubleSide,
  });
  mat.customProgramCacheKey = () => 'quaternius-skinned-vest-v2';

  const orangeColor = new THREE.Color('#f97316');
  const bandColor = new THREE.Color('#fef08a');

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uVestOrange = { value: orangeColor };
    shader.uniforms.uVestBand = { value: bandColor };

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute float aVestRestT;
        varying float vVestRestT;`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vVestRestT = aVestRestT;`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform vec3 uVestOrange;
        uniform vec3 uVestBand;
        varying float vVestRestT;`
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        float inLowerBand = step(0.18, vVestRestT) * step(vVestRestT, 0.30);
        float inUpperBand = step(0.56, vVestRestT) * step(vVestRestT, 0.68);
        float isBand = max(inLowerBand, inUpperBand);
        diffuseColor.rgb = mix(uVestOrange, uVestBand, isBand);`
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        float bLow = step(0.18, vVestRestT) * step(vVestRestT, 0.30);
        float bHigh = step(0.56, vVestRestT) * step(vVestRestT, 0.68);
        float bMask = max(bLow, bHigh);
        roughnessFactor = mix(0.72, 0.22, bMask);
        `
      )
      .replace(
        '#include <metalnessmap_fragment>',
        `#include <metalnessmap_fragment>
        float mLow = step(0.18, vVestRestT) * step(vVestRestT, 0.30);
        float mHigh = step(0.56, vVestRestT) * step(vVestRestT, 0.68);
        metalnessFactor = mix(0.05, 0.55, max(mLow, mHigh));`
      );
  };

  mat.needsUpdate = true;
  return mat;
}

/**
 * Apply skin-weight clothing zones + 1.5cm boot extrusion onto the main body SkinnedMesh,
 * and build a conforming SkinnedMesh safety vest bound to the exact same skeleton.
 */
function dressBodyAndBuildVest(bodyMesh, rigScale) {
  const srcGeo = bodyMesh.geometry;
  const dstGeo = cloneUninterleavedGeometry(srcGeo);
  const posAttr = dstGeo.attributes.position;
  const normAttr = dstGeo.attributes.normal;
  const idxAttr = dstGeo.index;
  const skinIdxAttr = dstGeo.attributes.skinIndex;
  const skinWtAttr = dstGeo.attributes.skinWeight;
  const bones = bodyMesh.skeleton?.bones || [];

  const vCount = posAttr.count;
  const clothingZones = new Float32Array(vCount);
  const torsoVestW = new Float32Array(vCount);

  // Measure minY & spine bounds for clothing / vest boundaries
  let minBodyY = Infinity;
  for (let v = 0; v < vCount; v++) {
    minBodyY = Math.min(minBodyY, posAttr.getY(v));
  }

  const spine1Bone = bones.find((b) => b?.name === 'spine_01');
  const neckBone = bones.find((b) => b?.name === 'neck_01');
  const upperArmBone = bones.find((b) => b?.name === 'upperarm_l');
  const sp1Y = new THREE.Vector3();
  const neckYVec = new THREE.Vector3();
  const armXVec = new THREE.Vector3();
  if (spine1Bone) spine1Bone.getWorldPosition(sp1Y);
  if (neckBone) neckBone.getWorldPosition(neckYVec);
  if (upperArmBone) upperArmBone.getWorldPosition(armXVec);

  const vestMinBoundY = spine1Bone ? sp1Y.y - 0.02 : 1.03;
  const vestMaxBoundY = neckBone ? neckYVec.y - 0.02 : 1.5;
  const vestMaxAbsX = upperArmBone ? Math.abs(armXVec.x) * 0.82 : 0.174;

  const extrudeMeters = 0.015 / Math.max(rigScale, 0.5);

  for (let v = 0; v < vCount; v++) {
    let shirtW = 0;
    let pantsW = 0;
    let bootW = 0;
    let skinW = 0;
    let tVestW = 0;

    const px = posAttr.getX(v);

    for (let k = 0; k < 4; k++) {
      const bIdx =
        k === 0
          ? skinIdxAttr.getX(v)
          : k === 1
          ? skinIdxAttr.getY(v)
          : k === 2
          ? skinIdxAttr.getZ(v)
          : skinIdxAttr.getW(v);
      const w =
        k === 0
          ? skinWtAttr.getX(v)
          : k === 1
          ? skinWtAttr.getY(v)
          : k === 2
          ? skinWtAttr.getZ(v)
          : skinWtAttr.getW(v);
      if (w <= 0) continue;

      const bName = bones[bIdx]?.name || '';
      if (SHIRT_BONES.has(bName)) shirtW += w;
      else if (PANTS_BONES.has(bName)) pantsW += w;
      else if (BOOT_BONES.has(bName)) bootW += w;
      else skinW += w;

      if (bName === 'spine_01' || bName === 'spine_02' || bName === 'spine_03') {
        tVestW += w;
      } else if ((bName === 'clavicle_l' || bName === 'clavicle_r') && Math.abs(px) < 0.165) {
        tVestW += w;
      }
    }

    torsoVestW[v] = tVestW;

    // Assign dominant zone (0=skin, 1=shirt, 2=pants, 3=boots)
    let bestZone = 0;
    let bestVal = skinW;
    if (shirtW > bestVal) {
      bestVal = shirtW;
      bestZone = 1;
    }
    if (pantsW > bestVal) {
      bestVal = pantsW;
      bestZone = 2;
    }
    if (bootW > bestVal) {
      bestZone = 3;
    }
    clothingZones[v] = bestZone;

    // Push boot vertices outward ~1.5 cm along normals + project forefoot onto smooth rounded boot toe-box
    if (bootW >= 0.42 && normAttr) {
      const taper = THREE.MathUtils.smoothstep(bootW, 0.42, 0.78);
      const push = extrudeMeters * taper;
      const ox = posAttr.getX(v);
      const oy = posAttr.getY(v);
      const oz = posAttr.getZ(v);
      const nx = normAttr.getX(v);
      const ny = normAttr.getY(v);
      const nz = normAttr.getZ(v);

      let px = ox + nx * push;
      let py = Math.max(minBodyY - 0.002, oy + ny * push);
      let pz = oz + nz * push;

      // Smooth forefoot toe valleys into a solid rounded work-boot toe cap (no visible toes)
      if (oz > 0.005 && oy > minBodyY + 0.006) {
        const footCenterX = ox >= 0 ? 0.114 : -0.114;
        const dx = ox - footCenterX;
        const halfW = 0.062;
        const zNorm = THREE.MathUtils.clamp((oz - 0.005) / 0.135, 0, 1);
        const capFactor = THREE.MathUtils.clamp(1 - (dx / halfW) * (dx / halfW) * 0.45 - zNorm * 0.65, 0.12, 1.0);
        const targetCapY = minBodyY + 0.02 + 0.052 * capFactor;
        if (py < targetCapY) {
          py = THREE.MathUtils.lerp(py, targetCapY, taper);
        }
        pz = Math.max(pz, oz + 0.016 * taper);
        px = footCenterX + dx * (1 + 0.14 * taper);
      }

      posAttr.setXYZ(v, px, py, pz);
    }
  }

  posAttr.needsUpdate = true;
  dstGeo.setAttribute('aClothingZone', new THREE.BufferAttribute(clothingZones, 1));
  dstGeo.computeBoundingBox();
  dstGeo.computeBoundingSphere();

  const bodyMat = createClothingBodyMaterial(
    Array.isArray(bodyMesh.material) ? bodyMesh.material[0] : bodyMesh.material
  );
  bodyMesh.geometry = dstGeo;
  bodyMesh.material = bodyMat;

  // Build conforming SkinnedMesh safety vest from torso triangles (1.5 cm normal offset)
  const srcPos = srcGeo.attributes.position;
  const srcNorm = srcGeo.attributes.normal;
  const srcUv = srcGeo.attributes.uv;

  const isVestVert = (v) => {
    const py = srcPos.getY(v);
    const px = Math.abs(srcPos.getX(v));
    return (
      torsoVestW[v] >= 0.45 &&
      py >= vestMinBoundY &&
      py <= vestMaxBoundY &&
      px <= vestMaxAbsX
    );
  };

  const keptVertMap = new Map();
  const vestIndices = [];
  let minVY = Infinity;
  let maxVY = -Infinity;

  const triCount = idxAttr ? idxAttr.count : vCount;
  for (let t = 0; t < triCount; t += 3) {
    const a = idxAttr ? idxAttr.getX(t) : t;
    const b = idxAttr ? idxAttr.getX(t + 1) : t + 1;
    const c = idxAttr ? idxAttr.getX(t + 2) : t + 2;
    if (isVestVert(a) && isVestVert(b) && isVestVert(c)) {
      for (const origV of [a, b, c]) {
        if (!keptVertMap.has(origV)) {
          keptVertMap.set(origV, keptVertMap.size);
          const py = srcPos.getY(origV);
          if (py < minVY) minVY = py;
          if (py > maxVY) maxVY = py;
        }
        vestIndices.push(keptVertMap.get(origV));
      }
    }
  }

  let vestMesh = null;
  let vestMat = null;
  if (vestIndices.length > 0) {
    const nVestVerts = keptVertMap.size;
    const vPos = new Float32Array(nVestVerts * 3);
    const vNorm = new Float32Array(nVestVerts * 3);
    const vUv = new Float32Array(nVestVerts * 2);
    const vSkinIdx = new Uint16Array(nVestVerts * 4);
    const vSkinWt = new Float32Array(nVestVerts * 4);
    const vRestT = new Float32Array(nVestVerts);
    const ySpan = Math.max(maxVY - minVY, 0.1);

    for (const [origV, newV] of keptVertMap.entries()) {
      const nx = srcNorm ? srcNorm.getX(origV) : 0;
      const ny = srcNorm ? srcNorm.getY(origV) : 1;
      const nz = srcNorm ? srcNorm.getZ(origV) : 0;
      const py = srcPos.getY(origV);

      vPos[newV * 3] = srcPos.getX(origV) + nx * extrudeMeters;
      vPos[newV * 3 + 1] = py + ny * extrudeMeters;
      vPos[newV * 3 + 2] = srcPos.getZ(origV) + nz * extrudeMeters;

      vNorm[newV * 3] = nx;
      vNorm[newV * 3 + 1] = ny;
      vNorm[newV * 3 + 2] = nz;

      if (srcUv) {
        vUv[newV * 2] = srcUv.getX(origV);
        vUv[newV * 2 + 1] = srcUv.getY(origV);
      }

      vSkinIdx[newV * 4] = skinIdxAttr.getX(origV);
      vSkinIdx[newV * 4 + 1] = skinIdxAttr.getY(origV);
      vSkinIdx[newV * 4 + 2] = skinIdxAttr.getZ(origV);
      vSkinIdx[newV * 4 + 3] = skinIdxAttr.getW(origV);

      vSkinWt[newV * 4] = skinWtAttr.getX(origV);
      vSkinWt[newV * 4 + 1] = skinWtAttr.getY(origV);
      vSkinWt[newV * 4 + 2] = skinWtAttr.getZ(origV);
      vSkinWt[newV * 4 + 3] = skinWtAttr.getW(origV);

      vRestT[newV] = (py - minVY) / ySpan;
    }

    const vestGeo = new THREE.BufferGeometry();
    vestGeo.setAttribute('position', new THREE.BufferAttribute(vPos, 3));
    vestGeo.setAttribute('normal', new THREE.BufferAttribute(vNorm, 3));
    vestGeo.setAttribute('uv', new THREE.BufferAttribute(vUv, 2));
    vestGeo.setAttribute('skinIndex', new THREE.BufferAttribute(vSkinIdx, 4));
    vestGeo.setAttribute('skinWeight', new THREE.BufferAttribute(vSkinWt, 4));
    vestGeo.setAttribute('aVestRestT', new THREE.BufferAttribute(vRestT, 1));
    vestGeo.setIndex(vestIndices);
    vestGeo.computeBoundingBox();
    vestGeo.computeBoundingSphere();

    vestMat = createSkinnedVestMaterial();
    vestMesh = new THREE.SkinnedMesh(vestGeo, vestMat);
    vestMesh.name = 'worker_skinned_vest';
    vestMesh.frustumCulled = false;
    vestMesh.castShadow = false;
    vestMesh.receiveShadow = true;
    vestMesh.raycast = NO_RAYCAST;
    vestMesh.bind(bodyMesh.skeleton, bodyMesh.bindMatrix);
  }

  return {
    dispose: () => {
      dstGeo.dispose();
      bodyMat.dispose();
      if (vestMesh) {
        vestMesh.geometry.dispose();
        vestMat?.dispose();
      }
    },
    vestMesh,
  };
}

/**
 * Create procedural PBR color-coded safety hard hat attached to Head bone.
 */
function buildHardHatGroup(helmetColor) {
  const group = new THREE.Group();
  group.name = 'worker_hard_hat';

  const hatMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.3,
    metalness: 0.17,
  });

  const m4 = new THREE.Matrix4();
  const domeG = new THREE.SphereGeometry(0.145, 16, 10, 0, Math.PI * 2, 0, Math.PI * 0.54);
  m4.compose(new THREE.Vector3(0, 0.12, 0.008), new THREE.Quaternion(), new THREE.Vector3(0.95, 0.92, 1.08));
  domeG.applyMatrix4(m4);
  applyVertexColor(domeG, helmetColor);

  const ridgeG = new THREE.BoxGeometry(0.045, 0.035, 0.23);
  ridgeG.translate(0, 0.24, 0.008);
  applyVertexColor(ridgeG, helmetColor);

  const visorG = new THREE.BoxGeometry(0.19, 0.016, 0.085);
  m4.compose(
    new THREE.Vector3(0, 0.113, 0.165),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(0.14, 0, 0)),
    new THREE.Vector3(1, 1, 1)
  );
  visorG.applyMatrix4(m4);
  applyVertexColor(visorG, helmetColor);

  const rimG = new THREE.CylinderGeometry(0.148, 0.154, 0.022, 16);
  m4.compose(new THREE.Vector3(0, 0.119, 0.008), new THREE.Quaternion(), new THREE.Vector3(0.96, 1, 1.08));
  rimG.applyMatrix4(m4);
  applyVertexColor(rimG, '#f8fafc');

  const mergedHatGeo = mergeGeometries([domeG, ridgeG, visorG, rimG], false);
  domeG.dispose();
  ridgeG.dispose();
  visorG.dispose();
  rimG.dispose();

  const hatMesh = new THREE.Mesh(mergedHatGeo, hatMat);
  hatMesh.raycast = NO_RAYCAST;
  group.add(hatMesh);

  group.userData.disposeResources = () => {
    hatMat.dispose();
    mergedHatGeo.dispose();
  };

  return group;
}

/**
 * Analytical Two-Bone Arm IK Solver (world-space) with pole direction keeping elbows
 * bent slightly backwards/downwards so both hands grip the cart handle cleanly.
 */
const _ikS = new THREE.Vector3();
const _ikE = new THREE.Vector3();
const _ikH = new THREE.Vector3();
const _ikToTarget = new THREE.Vector3();
const _ikDir = new THREE.Vector3();
const _ikBend = new THREE.Vector3();
const _ikDesiredE = new THREE.Vector3();
const _ikChildPos = new THREE.Vector3();
const _ikCurDir = new THREE.Vector3();
const _ikDesDir = new THREE.Vector3();
const _ikQDelta = new THREE.Quaternion();
const _ikQBoneWorld = new THREE.Quaternion();
const _ikQParentInv = new THREE.Quaternion();

function alignBoneToward(bone, childPosWorld, goalPosWorld) {
  bone.getWorldPosition(_ikS);
  _ikCurDir.copy(childPosWorld).sub(_ikS);
  _ikDesDir.copy(goalPosWorld).sub(_ikS);
  if (_ikCurDir.lengthSq() < 1e-8 || _ikDesDir.lengthSq() < 1e-8) return;
  _ikCurDir.normalize();
  _ikDesDir.normalize();

  _ikQDelta.setFromUnitVectors(_ikCurDir, _ikDesDir);
  bone.getWorldQuaternion(_ikQBoneWorld);
  bone.parent.getWorldQuaternion(_ikQParentInv).invert();
  bone.quaternion.copy(_ikQParentInv.multiply(_ikQDelta).multiply(_ikQBoneWorld));
  bone.updateMatrixWorld(true);
}

function solveTwoBoneArmIK(upperBone, lowerBone, handBone, targetWorld, poleDirWorld, blend = 1) {
  if (!upperBone || !lowerBone || !handBone || blend <= 0.001) return;

  const qUpperPre = blend < 0.999 ? upperBone.quaternion.clone() : null;
  const qLowerPre = blend < 0.999 ? lowerBone.quaternion.clone() : null;

  upperBone.getWorldPosition(_ikS);
  lowerBone.getWorldPosition(_ikE);
  handBone.getWorldPosition(_ikH);

  const l1 = _ikS.distanceTo(_ikE);
  const l2 = _ikE.distanceTo(_ikH);
  if (l1 < 1e-4 || l2 < 1e-4) return;

  _ikToTarget.copy(targetWorld).sub(_ikS);
  const rawDist = Math.max(_ikToTarget.length(), 1e-4);
  _ikDir.copy(_ikToTarget).divideScalar(rawDist);

  // Clamp strictly <= 96.5% of max reach so elbows stay naturally bent
  const d = THREE.MathUtils.clamp(rawDist, Math.abs(l1 - l2) + 0.02, (l1 + l2) * 0.965);
  const cosAlpha = THREE.MathUtils.clamp((l1 * l1 + d * d - l2 * l2) / (2 * l1 * d), -1, 1);
  const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));

  _ikBend.copy(poleDirWorld).addScaledVector(_ikDir, -poleDirWorld.dot(_ikDir));
  if (_ikBend.lengthSq() < 1e-6) _ikBend.set(0, -0.7, -0.7);
  _ikBend.normalize();

  _ikDesiredE
    .copy(_ikS)
    .addScaledVector(_ikDir, l1 * cosAlpha)
    .addScaledVector(_ikBend, l1 * sinAlpha);

  alignBoneToward(upperBone, _ikE, _ikDesiredE);

  handBone.getWorldPosition(_ikChildPos);
  alignBoneToward(lowerBone, _ikChildPos, targetWorld);

  if (blend < 0.999 && qUpperPre && qLowerPre) {
    upperBone.quaternion.slerpQuaternions(qUpperPre, upperBone.quaternion, blend);
    lowerBone.quaternion.slerpQuaternions(qLowerPre, lowerBone.quaternion, blend);
    upperBone.updateMatrixWorld(true);
  }
}

/**
 * Filter animation clips so ONLY bones present in `boneNames` are bound and ONLY
 * `pelvis` keeps `.position` translation tracks (stripping root & all others).
 */
function filterClipsForSkeleton(rawAnimations, boneNames) {
  return (rawAnimations || []).map((clip) => {
    const filteredTracks = [];
    for (const track of clip.tracks) {
      const dotIdx = track.name.indexOf('.');
      if (dotIdx === -1) continue;
      const boneName = track.name.slice(0, dotIdx);
      const propName = track.name.slice(dotIdx + 1);
      if (!boneNames.has(boneName)) continue;
      if (propName === 'position' && boneName !== 'pelvis') continue;
      if (propName === 'scale') continue;
      filteredTracks.push(track.clone());
    }
    return new THREE.AnimationClip(clip.name, clip.duration, filteredTracks);
  });
}

function shortestAngleDiff(fromAngle, toAngle) {
  let diff = toAngle - fromAngle;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return diff;
}

function dampYaw(current, target, rate, dt) {
  return current + shortestAngleDiff(current, target) * (1 - Math.exp(-rate * dt));
}

const RACK_BAYS = [
  [2, 3],
  [6, 7],
  [10, 11],
  [14, 15],
  [18, 19],
];

// Check worker origin + entire cart envelope (front +1.30m, rear -0.26m, halfW 0.46m) against
// exact RACK_BAY_AABBS and perimeter walls so lateral sidesteps NEVER graze rack corners.
const CART_ENVELOPE_OFFSETS = [
  [-0.46, 1.3],
  [0.46, 1.3],
  [-0.46, 0.62],
  [0.46, 0.62],
  [-0.26, -0.26],
  [0.26, -0.26],
];

function isPoseClearOfRacksAndWalls(wx, wz, heading, originX, originZ, cellSize) {
  const sinH = Math.sin(heading);
  const cosH = Math.cos(heading);
  const gxMin = -0.5;
  const gxMax = 21.5;
  const gyMin = -0.3;
  const gyMax = 14.0;
  const zMinRack = (3 - 0.85 / cellSize);
  const zMaxRack = (12 + 0.85 / cellSize);
  const xPad = 0.88 / cellSize; // 0.40 grid units (~0.88m rack half-width + margin)

  for (let c = 0; c < CART_ENVELOPE_OFFSETS.length; c++) {
    const [lx, lz] = CART_ENVELOPE_OFFSETS[c];
    const px = wx + lx * cosH + lz * sinH;
    const pz = wz - lx * sinH + lz * cosH;
    const gx = (px - originX) / cellSize;
    const gy = (pz - originZ) / cellSize;
    if (gx < gxMin || gx > gxMax || gy < gyMin || gy > gyMax) return false;
    if (gy >= zMinRack && gy <= zMaxRack) {
      for (let b = 0; b < RACK_BAYS.length; b++) {
        const [c0, c1] = RACK_BAYS[b];
        if (gx >= c0 - xPad && gx <= c1 + xPad) return false;
      }
    }
  }
  return true;
}

function minOtherWorkerDistanceSq(wx, wz, otherPickersMap, myId) {
  if (!otherPickersMap) return Infinity;
  let bestSq = Infinity;
  for (const [idStr, other] of Object.entries(otherPickersMap)) {
    const oid = Number(idStr);
    if (oid === myId || !other?.world || other.state === 'DOCK_IDLE') continue;
    const dx = wx - other.world[0];
    const dz = wz - (other.world[2] ?? other.world[1] ?? 0);
    const dSq = dx * dx + dz * dz;
    if (dSq < bestSq) bestSq = dSq;
  }
  return bestSq;
}

function isPoseClearOfOtherWorkers(wx, wz, otherPickersMap, myId, minWorkerDist = 1.12) {
  return minOtherWorkerDistanceSq(wx, wz, otherPickersMap, myId) >= minWorkerDist * minWorkerDist;
}

function chooseSafeLateralSign(
  wx,
  wz,
  heading,
  originX,
  originZ,
  cellSize,
  preferredSign = 1,
  distM = 1.05,
  otherPickersMap = null,
  myId = -1
) {
  const rx = Math.cos(heading);
  const rz = -Math.sin(heading);
  const s1 = preferredSign >= 0 ? 1 : -1;
  const s2 = -s1;

  // Prefer preferred sidestep, then opposite side, then centerline if BOTH rack/wall and worker clearances hold
  for (const s of [s1, s2, 0]) {
    const cx = wx + rx * distM * s;
    const cz = wz + rz * distM * s;
    if (
      isPoseClearOfRacksAndWalls(cx, cz, heading, originX, originZ, cellSize) &&
      isPoseClearOfOtherWorkers(cx, cz, otherPickersMap, myId, 1.12)
    ) {
      return s;
    }
  }

  // Fallback: pick whichever rack-clear option puts maximum distance from other workers
  let bestSign = 0;
  let bestDistSq = -1;
  for (const s of [s1, s2, 0]) {
    const cx = wx + rx * distM * s;
    const cz = wz + rz * distM * s;
    if (!isPoseClearOfRacksAndWalls(cx, cz, heading, originX, originZ, cellSize)) continue;
    const dSq = minOtherWorkerDistanceSq(cx, cz, otherPickersMap, myId);
    if (dSq > bestDistSq) {
      bestDistSq = dSq;
      bestSign = s;
    }
  }
  return bestSign;
}

/**
 * Convert an A* grid path into a rounded world-space polyline with quadratic
 * Bezier fillets at corners so the worker curves smoothly through aisles.
 */
function buildRoundedSegmentCurve(path, gridToWorld) {
  if (!path || path.length === 0) {
    return { points: [], cumDist: [0], totalLength: 0 };
  }
  const raw = path.map((wp) => {
    const [wx, , wz] = gridToWorld(wp.x, wp.y, 0);
    return { x: wx, z: wz };
  });
  if (raw.length === 1) {
    return { points: raw, cumDist: [0], totalLength: 0 };
  }

  const sampled = [raw[0]];
  const cornerSteps = 10;

  for (let i = 1; i < raw.length - 1; i++) {
    const prev = raw[i - 1];
    const curr = raw[i];
    const next = raw[i + 1];

    const v1x = curr.x - prev.x;
    const v1z = curr.z - prev.z;
    const v2x = next.x - curr.x;
    const v2z = next.z - curr.z;
    const l1 = Math.hypot(v1x, v1z);
    const l2 = Math.hypot(v2x, v2z);

    if (l1 < 1e-4 || l2 < 1e-4) continue;
    const u1x = v1x / l1;
    const u1z = v1z / l1;
    const u2x = v2x / l2;
    const u2z = v2z / l2;
    const dot = u1x * u2x + u1z * u2z;

    if (dot > 0.995) {
      sampled.push(curr);
      continue;
    }

    const fillet = Math.min(0.42 * l1, 0.42 * l2, 0.85);
    const entryX = curr.x - u1x * fillet;
    const entryZ = curr.z - u1z * fillet;
    const exitX = curr.x + u2x * fillet;
    const exitZ = curr.z + u2z * fillet;

    for (let s = 0; s <= cornerSteps; s++) {
      const t = s / cornerSteps;
      const omt = 1 - t;
      sampled.push({
        x: omt * omt * entryX + 2 * omt * t * curr.x + t * t * exitX,
        z: omt * omt * entryZ + 2 * omt * t * curr.z + t * t * exitZ,
      });
    }
  }
  sampled.push(raw[raw.length - 1]);

  // Deduplicate near-coincident consecutive samples
  const clean = [sampled[0]];
  for (let i = 1; i < sampled.length; i++) {
    const prev = clean[clean.length - 1];
    if (Math.hypot(sampled[i].x - prev.x, sampled[i].z - prev.z) > 1e-3) {
      clean.push(sampled[i]);
    }
  }

  const cumDist = [0];
  for (let i = 1; i < clean.length; i++) {
    const prev = clean[i - 1];
    const curr = clean[i];
    cumDist.push(cumDist[i - 1] + Math.hypot(curr.x - prev.x, curr.z - prev.z));
  }

  return {
    points: clean,
    cumDist,
    totalLength: cumDist[cumDist.length - 1] || 0,
  };
}

function sampleCurvePoint(curve, dist) {
  const { points, cumDist, totalLength } = curve;
  if (!points || points.length === 0) return { x: 0, z: 0, heading: 0 };
  if (points.length === 1 || totalLength <= 1e-5) {
    return { x: points[0].x, z: points[0].z, heading: 0 };
  }
  const d = THREE.MathUtils.clamp(dist, 0, totalLength);
  let idx = 0;
  while (idx < cumDist.length - 2 && cumDist[idx + 1] < d) {
    idx++;
  }
  const segStart = cumDist[idx];
  const segEnd = cumDist[idx + 1];
  const segLen = Math.max(segEnd - segStart, 1e-5);
  const t = THREE.MathUtils.clamp((d - segStart) / segLen, 0, 1);
  const p0 = points[idx];
  const p1 = points[idx + 1];
  return {
    x: p0.x + (p1.x - p0.x) * t,
    z: p0.z + (p1.z - p0.z) * t,
    heading: Math.atan2(p1.x - p0.x, p1.z - p0.z),
  };
}

function getCurveInitialHeading(curve, fallbackYaw = 0) {
  if (!curve || !curve.points || curve.points.length < 2 || curve.totalLength < 0.02) {
    return fallbackYaw;
  }
  const sample = sampleCurvePoint(curve, Math.min(0.2, curve.totalLength * 0.5));
  return sample.heading;
}

function QuaterniusWorkerInner({
  workerId,
  variant = 'male',
  vestColor = '#10b981',
  segments,
  currentSegmentIdx,
  isPlaying,
  speedRef,
  carriedBoxCount,
  textures,
  otherPickersRef,
  fpvStateRef,
  isFpvActive,
  viewMode,
  pickerSpeed = BASE_WALK_SPEED,
  gridToWorld,
  dockCoord,
  cellSize,
  onSegmentComplete,
  onTripComplete,
  onPickAction,
  onCongestionEvent,
  onLocomotionStateChange,
}) {
  const modelUrl = variant === 'female' ? WORKER_MODEL_PATHS.female : WORKER_MODEL_PATHS.male;
  const charGltf = useGLTF(modelUrl);
  const animGltf = useGLTF(WORKER_MODEL_PATHS.animations);

  const rootGroupRef = useRef();
  const rigContainerRef = useRef();
  const beaconRef = useRef();
  const carriedBoxesRef = useRef();

  // State machine refs (zero per-frame React re-renders)
  const segmentIdxRef = useRef(0);
  const prevSegmentsRef = useRef(null);
  const activeCurveRef = useRef({ points: [], cumDist: [0], totalLength: 0 });
  const distRef = useRef(0);
  const speedNormRef = useRef(0);
  const groundSpeedRef = useRef(0);
  const stateRef = useRef('DOCK_IDLE'); // 'SPEED_UP' | 'WALK' | 'SLOW_DOWN' | 'TURN_TO_SHELF' | 'PLACE' | 'TURN_BACK' | 'YIELDING' | 'DOCK_IDLE'
  const preBlendTriggeredRef = useRef(false);
  const shelfYawRef = useRef(0);
  const yieldingTimerRef = useRef(0);
  const yieldWaitAccumRef = useRef(0);
  const yieldCooldownRef = useRef(0);
  const bypassTimerRef = useRef(0);
  const dockHoldTimerRef = useRef(0);
  const lateralOffsetRef = useRef(0);
  const targetLateralOffsetRef = useRef(0);
  const basePosRef = useRef(gridToWorld(dockCoord.x, dockCoord.y, 0));
  const angleRef = useRef(0);
  const yawInitializedRef = useRef(false);
  const activeClipKeyRef = useRef('idle');
  const walkPhaseRef = useRef(0);
  const ikBlendRef = useRef(1);
  const lastReportedStateRef = useRef('');
  const lastReportedClipRef = useRef('');
  const latestCallbacksRef = useRef({
    segments,
    gridToWorld,
    onSegmentComplete,
    onTripComplete,
    onPickAction,
    onCongestionEvent,
    onLocomotionStateChange,
    workerId,
  });

  useEffect(() => {
    latestCallbacksRef.current = {
      segments,
      gridToWorld,
      onSegmentComplete,
      onTripComplete,
      onPickAction,
      onCongestionEvent,
      onLocomotionStateChange,
      workerId,
    };
  }, [
    segments,
    gridToWorld,
    onSegmentComplete,
    onTripComplete,
    onPickAction,
    onCongestionEvent,
    onLocomotionStateChange,
    workerId,
  ]);
  const tmpNeckPosRef = useRef(new THREE.Vector3());
  const tmpLeftTarget = useRef(new THREE.Vector3());
  const tmpRightTarget = useRef(new THREE.Vector3());
  const tmpLeftPole = useRef(new THREE.Vector3());
  const tmpRightPole = useRef(new THREE.Vector3());
  const tmpPitchAxis = useRef(new THREE.Vector3(1, 0, 0));
  const tmpQuatTilt = useRef(new THREE.Quaternion());
  const tmpQuatWorld = useRef(new THREE.Quaternion());
  const tmpQuatParentInv = useRef(new THREE.Quaternion());
  const mixerRef = useRef(null);
  const actionsRef = useRef({});
  const preOverrideQuatsRef = useRef(null);
  const [isYieldingBadge, setIsYieldingBadge] = useState(false);

  // Clone skeleton cleanly per worker, dress body via vertex skin weights & add skinned vest
  const {
    clonedScene,
    rigScale,
    footOffsetY,
    boneNames,
    bonesByName,
    disposeDressedAssets,
  } = useMemo(() => {
    const cloned = SkeletonUtils.clone(charGltf.scene);
    const names = new Set();
    const map = {};
    let bodySkinnedMesh = null;
    let maxVerts = 0;

    cloned.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(cloned);
    const size = new THREE.Vector3();
    box.getSize(size);

    const scale = TARGET_STANDING_HEIGHT / Math.max(size.y, 0.5);
    const minOffset = Math.max(-box.min.y * scale, 0.03);

    cloned.traverse((obj) => {
      if (obj.name) {
        names.add(obj.name);
        if (obj.isBone || obj.type === 'Bone') map[obj.name] = obj;
      }
      if (obj.isMesh || obj.isSkinnedMesh) {
        obj.frustumCulled = false;
        obj.castShadow = true;
        obj.receiveShadow = true;
        obj.raycast = NO_RAYCAST;
        const vCount = obj.geometry?.attributes?.position?.count || 0;
        if (obj.isSkinnedMesh && vCount > maxVerts) {
          maxVerts = vCount;
          bodySkinnedMesh = obj;
        }
      }
    });

    let vestResult = null;
    if (bodySkinnedMesh) {
      vestResult = dressBodyAndBuildVest(bodySkinnedMesh, scale);
      if (vestResult.vestMesh && bodySkinnedMesh.parent) {
        bodySkinnedMesh.parent.add(vestResult.vestMesh);
      }
    }

    return {
      clonedScene: cloned,
      rigScale: scale,
      footOffsetY: minOffset,
      boneNames: names,
      bonesByName: map,
      disposeDressedAssets: () => vestResult?.dispose?.(),
    };
  }, [charGltf.scene]);

  useEffect(() => {
    const pickersMap = otherPickersRef?.current;
    return () => {
      disposeDressedAssets?.();
      if (pickersMap) {
        delete pickersMap[workerId];
      }
      if (typeof window !== 'undefined' && window.__qaWorkers) {
        delete window.__qaWorkers[workerId];
      }
    };
  }, [disposeDressedAssets, otherPickersRef, workerId]);

  // Attach color-coded safety hard hat to Head bone & rounded work-boot toe caps to ball_l / ball_r
  const headBone = bonesByName.Head || bonesByName.neck_01 || null;
  const neckBone = bonesByName.neck_01 || null;
  const ballLeftBone = bonesByName.ball_l || bonesByName.foot_l || null;
  const ballRightBone = bonesByName.ball_r || bonesByName.foot_r || null;

  useEffect(() => {
    if (!headBone) return undefined;
    const hat = buildHardHatGroup(vestColor);
    headBone.add(hat);
    return () => {
      headBone.remove(hat);
      hat.userData.disposeResources?.();
    };
  }, [headBone, vestColor]);

  useEffect(() => {
    if (!ballLeftBone && !ballRightBone) return undefined;
    const bootMat = new THREE.MeshStandardMaterial({
      color: '#090d14',
      roughness: 0.42,
      metalness: 0.12,
    });
    const toeGeo = new THREE.SphereGeometry(0.056, 14, 10);
    toeGeo.scale(0.92, 0.58, 1.08);

    const caps = [];
    for (const bone of [ballLeftBone, ballRightBone]) {
      if (!bone) continue;
      const cap = new THREE.Mesh(toeGeo, bootMat);
      cap.name = 'worker_boot_toecap';
      cap.position.set(0, 0.006, 0.004);
      cap.raycast = NO_RAYCAST;
      bone.add(cap);
      caps.push({ bone, cap });
    }

    return () => {
      caps.forEach(({ bone, cap }) => bone.remove(cap));
      toeGeo.dispose();
      bootMat.dispose();
    };
  }, [ballLeftBone, ballRightBone]);

  // Build filtered AnimationClips & AnimationMixer once per cloned rig before any useFrame
  useLayoutEffect(() => {
    const m = new THREE.AnimationMixer(clonedScene);
    const clips = filterClipsForSkeleton(animGltf.animations, boneNames);

    const findClip = (candidates) => {
      for (const name of candidates) {
        const hit = clips.find((c) => c.name === name);
        if (hit) return hit;
      }
      return clips[0] || null;
    };

    const mapped = {
      idle: findClip(['Idle_Loop']),
      walk: findClip(['Walk_Loop', 'Walk_Formal_Loop']),
      pick: findClip(['Interact', 'PickUp_Table', 'Idle_Loop']),
    };

    const actionMap = {};
    for (const [key, clip] of Object.entries(mapped)) {
      if (!clip) continue;
      const act = m.clipAction(clip);
      act.enabled = true;
      act.setLoop(THREE.LoopRepeat, Infinity);
      actionMap[key] = act;
    }

    if (actionMap.idle) {
      actionMap.idle.reset().setEffectiveWeight(1).play();
    }

    mixerRef.current = m;
    actionsRef.current = actionMap;
    activeClipKeyRef.current = 'idle';
    preOverrideQuatsRef.current = null;

    const handleMixerFinished = (event) => {
      if (event.action !== actionsRef.current.pick || stateRef.current !== 'PLACE') return;
      const cb = latestCallbacksRef.current;
      const segs = cb.segments;
      cb.onPickAction?.(cb.workerId);

      const nextIdx = segmentIdxRef.current + 1;
      if (segs && nextIdx < segs.length) {
        segmentIdxRef.current = nextIdx;
        const nextSeg = segs[nextIdx];
        activeCurveRef.current = buildRoundedSegmentCurve(nextSeg?.path, cb.gridToWorld);
        distRef.current = 0;
        speedNormRef.current = 0;
        preBlendTriggeredRef.current = false;
        stateRef.current = 'TURN_BACK';
        // Ensure idle is smoothly taking over if pre-blend started late
        const idleAct = actionsRef.current.idle;
        const pickAct = actionsRef.current.pick;
        if (idleAct && activeClipKeyRef.current !== 'idle') {
          idleAct.enabled = true;
          idleAct.paused = false;
          idleAct.reset().play();
          if (pickAct) {
            pickAct.crossFadeTo(idleAct, 0.25, false);
          } else {
            idleAct.setEffectiveWeight(1);
          }
          activeClipKeyRef.current = 'idle';
        }
        cb.onSegmentComplete?.(cb.workerId, nextIdx);
      }
    };

    m.addEventListener('finished', handleMixerFinished);

    return () => {
      m.removeEventListener('finished', handleMixerFinished);
      m.stopAllAction();
      m.uncacheRoot(clonedScene);
      mixerRef.current = null;
      actionsRef.current = {};
      preOverrideQuatsRef.current = null;
    };
  }, [clonedScene, animGltf.animations, boneNames]);

  // Shared cart geometries/materials (1 merged frame draw call, 1 instanced boxes)
  const cartFrameGeo = useMemo(() => createMergedCartFrameGeometry(), []);
  const boxGeo = useMemo(() => new THREE.BoxGeometry(0.3, 0.2, 0.36), []);
  const boxMat = useMemo(
    () => new THREE.MeshStandardMaterial({ map: textures.boxTexture, roughness: 0.85, metalness: 0.04 }),
    [textures.boxTexture]
  );

  useEffect(() => {
    return () => {
      cartFrameGeo.dispose();
      boxGeo.dispose();
      boxMat.dispose();
    };
  }, [cartFrameGeo, boxGeo, boxMat]);

  useLayoutEffect(() => {
    const mesh = carriedBoxesRef.current;
    if (!mesh) return;
    const dummy = new THREE.Object3D();
    const visibleCount = Math.min(carriedBoxCount || 0, 8);
    for (let idx = 0; idx < visibleCount; idx++) {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      dummy.position.set((col - 0.5) * 0.34, 0.1 + row * 0.21, (row % 2 - 0.5) * 0.12);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      mesh.setMatrixAt(idx, dummy.matrix);
    }
    mesh.count = visibleCount;
    mesh.instanceMatrix.needsUpdate = true;
  }, [carriedBoxCount]);

  const transitionClip = (nextKey, { fadeSec = 0.3, once = false } = {}) => {
    if (activeClipKeyRef.current === nextKey) return;
    const actionMap = actionsRef.current;
    const prevAct = actionMap[activeClipKeyRef.current];
    const nextAct = actionMap[nextKey];
    if (!nextAct) return;

    nextAct.enabled = true;
    nextAct.paused = false;
    // Reset ONLY the incoming one-shot or idle clip; never reset a clip already playing
    if (once || nextKey === 'idle') {
      nextAct.reset();
    }
    nextAct.setLoop(once ? THREE.LoopOnce : THREE.LoopRepeat, once ? 1 : Infinity);
    nextAct.clampWhenFinished = once;
    nextAct.play();

    for (const act of Object.values(actionMap)) {
      if (act && act !== nextAct && act !== prevAct && act.getEffectiveWeight() > 0.001) {
        act.fadeOut(fadeSec);
      }
    }

    if (prevAct && prevAct !== nextAct) {
      prevAct.enabled = true;
      prevAct.crossFadeTo(nextAct, fadeSec, false);
    } else {
      nextAct.setEffectiveWeight(1);
    }
    activeClipKeyRef.current = nextKey;
  };

  useLayoutEffect(() => {
    if (!mixerRef.current) return;
    const isNewTrip = segments !== prevSegmentsRef.current;
    const isExternalSegmentJump = currentSegmentIdx !== segmentIdxRef.current;
    if (!isNewTrip && !isExternalSegmentJump) return;

    prevSegmentsRef.current = segments;
    segmentIdxRef.current = currentSegmentIdx;
    const seg = segments?.[currentSegmentIdx];
    activeCurveRef.current = buildRoundedSegmentCurve(seg?.path, gridToWorld);
    distRef.current = 0;
    speedNormRef.current = 0;
    groundSpeedRef.current = 0;
    preBlendTriggeredRef.current = false;
    ikBlendRef.current = 1;
    yieldWaitAccumRef.current = 0;
    bypassTimerRef.current = 0;

    if (segments && segments.length > 0 && seg) {
      const startPt = sampleCurvePoint(activeCurveRef.current, 0);
      const startYaw = getCurveInitialHeading(activeCurveRef.current, angleRef.current);
      const distFromStart = Math.hypot(basePosRef.current[0] - startPt.x, basePosRef.current[2] - startPt.z);
      angleRef.current = startYaw;
      if ((!yawInitializedRef.current || (currentSegmentIdx === 0 && distFromStart > 0.6)) && rootGroupRef.current) {
        const initLat = workerId === 0 ? 0 : workerId === 1 ? -0.95 : 0.95;
        lateralOffsetRef.current = initLat;
        targetLateralOffsetRef.current = initLat;
        basePosRef.current = [startPt.x, 0, startPt.z];
        rootGroupRef.current.position.set(
          startPt.x + Math.cos(startYaw) * initLat,
          0,
          startPt.z - Math.sin(startYaw) * initLat
        );
        rootGroupRef.current.rotation.y = startYaw;
        yawInitializedRef.current = true;
        dockHoldTimerRef.current = workerId * 0.85;
      }

      if (dockHoldTimerRef.current > 0) {
        stateRef.current = 'DOCK_IDLE';
        transitionClip('idle', { fadeSec: 0.3, once: false });
      } else {
        targetLateralOffsetRef.current = 0;
        stateRef.current = 'SPEED_UP';
        transitionClip('walk', { fadeSec: 0.3, once: false });
      }
    } else {
      stateRef.current = 'DOCK_IDLE';
      transitionClip('idle', { fadeSec: 0.3, once: false });
    }
  }, [segments, currentSegmentIdx, gridToWorld, boneNames, workerId]);

  // Run worker movement -> mixer.update -> IK overrides strictly BEFORE FollowerCameraRig (priority 0)
  useFrame((_, delta) => {
    if (!mixerRef.current || !actionsRef.current.idle) return;
    const clampedDelta = Math.min(delta, 0.1);
    const activeSpeedMult = speedRef?.current ?? 1;
    const simDelta = clampedDelta * activeSpeedMult;
    const targetWalkSpeed = pickerSpeed * activeSpeedMult;
    if (yieldCooldownRef.current > 0) yieldCooldownRef.current -= clampedDelta;
    if (bypassTimerRef.current > 0) bypassTimerRef.current -= simDelta;

    if (beaconRef.current) {
      beaconRef.current.rotation.y += clampedDelta * (stateRef.current === 'YIELDING' ? 16 : 6);
    }

    // Restore pre-IK/pre-override quaternions and neck scale BEFORE mixer.update so
    // PropertyMixer never accumulates procedural rotations across frames
    if (neckBone) {
      neckBone.scale.set(1, 1, 1);
    }
    if (preOverrideQuatsRef.current) {
      for (const [bName, q] of Object.entries(preOverrideQuatsRef.current)) {
        if (bonesByName[bName]) bonesByName[bName].quaternion.copy(q);
      }
    }

    // =========================================================
    // 1. MOVEMENT & LOCOMOTION STATE MACHINE
    // =========================================================
    let groundSpeed = 0;
    let lookAheadTarget = null;
    const [originWorldX, , originWorldZ] = gridToWorld(0, 0, 0);
    let baseX = basePosRef.current[0];
    let baseZ = basePosRef.current[2];

    const hasValidSegments = Boolean(isPlaying && segments && segments.length > 0);
    const currentSeg = hasValidSegments ? segments[segmentIdxRef.current] : null;
    const curve = activeCurveRef.current;

    // Evaluate traffic / head-on / 3-way junction hazard relative to other workers
    const evaluateTrafficHazard = (myX, myZ, myHeading, myLat) => {
      if (!otherPickersRef?.current) return null;
      const fwdX = Math.sin(myHeading);
      const fwdZ = Math.cos(myHeading);
      const rgtX = Math.cos(myHeading);
      const rgtZ = -Math.sin(myHeading);
      let closestHazard = null;

      for (const [idStr, otherPos] of Object.entries(otherPickersRef.current)) {
        const otherId = parseInt(idStr, 10);
        if (otherId === workerId || !otherPos?.world) continue;
        const ox = otherPos.world[0];
        const oz = otherPos.world[2] ?? otherPos.world[1] ?? 0;
        const rx = ox - (myX + rgtX * myLat);
        const rz = oz - (myZ + rgtZ * myLat);
        const distSq = rx * rx + rz * rz;
        if (distSq > 3.5 * 3.5) continue;

        const fwdProj = rx * fwdX + rz * fwdZ;
        const latSigned = rx * rgtX + rz * rgtZ;
        const latSep = Math.abs(latSigned);
        const totalDist = Math.sqrt(distSq);

        // Detect worker directly in front lane or close enough that +1.28m carts could overlap
        const inFrontLane = fwdProj > -0.15 && fwdProj < 2.95 && latSep < 1.08;
        const tooClose = totalDist < 1.35 && fwdProj > -0.35;
        if (inFrontLane || tooClose) {
          if (!closestHazard || totalDist < closestHazard.dist) {
            closestHazard = { otherId, fwdProj, latSigned, latSep, dist: totalDist, otherState: otherPos.state };
          }
        }
      }
      return closestHazard;
    };

    if (hasValidSegments && currentSeg && currentSeg.path && currentSeg.path.length > 0) {
      const slowTriggerDist = Math.min(curve.totalLength * 0.45, 0.34 * (pickerSpeed / BASE_WALK_SPEED));

      if (stateRef.current === 'DOCK_IDLE' && dockHoldTimerRef.current > 0) {
        dockHoldTimerRef.current -= simDelta;
        transitionClip('idle', { fadeSec: 0.3, once: false });
        if (dockHoldTimerRef.current <= 0) {
          const laneHazard = evaluateTrafficHazard(baseX, baseZ, angleRef.current, 0);
          // Only wait at dock apron if another worker is actively ahead down the departure lane (ignore sideways waiting partners)
          if (laneHazard && laneHazard.fwdProj > 0.25 && laneHazard.latSep < 0.82 && laneHazard.dist < 2.2) {
            dockHoldTimerRef.current = 0.3;
          } else {
            dockHoldTimerRef.current = 0;
            targetLateralOffsetRef.current = 0;
            stateRef.current = 'SPEED_UP';
            transitionClip('walk', { fadeSec: 0.3, once: false });
          }
        }
      } else if (stateRef.current === 'YIELDING') {
        const hazard = evaluateTrafficHazard(baseX, baseZ, angleRef.current, lateralOffsetRef.current);
        if (hazard && hazard.dist < 1.38 && hazard.fwdProj > -0.25) {
          speedNormRef.current = 0;
          groundSpeed = 0;
        } else {
          speedNormRef.current = Math.max(0, speedNormRef.current - simDelta / 0.25);
          groundSpeed = targetWalkSpeed * speedNormRef.current;
        }
        if (curve.totalLength > 0.01 && groundSpeed > 0.01) {
          distRef.current = Math.min(curve.totalLength, distRef.current + groundSpeed * clampedDelta);
          const pt = sampleCurvePoint(curve, distRef.current);
          baseX = pt.x;
          baseZ = pt.z;
          angleRef.current = pt.heading;
        }
        yieldingTimerRef.current -= simDelta;
        yieldWaitAccumRef.current += clampedDelta;

        // If our intended sidestep spot is now occupied by another active worker, pick an open side or center
        const targLatX = baseX + Math.cos(angleRef.current) * targetLateralOffsetRef.current;
        const targLatZ = baseZ - Math.sin(angleRef.current) * targetLateralOffsetRef.current;
        if (!isPoseClearOfOtherWorkers(targLatX, targLatZ, otherPickersRef?.current, workerId, 1.05)) {
          const reSign = chooseSafeLateralSign(
            baseX,
            baseZ,
            angleRef.current,
            originWorldX,
            originWorldZ,
            cellSize,
            targetLateralOffsetRef.current >= 0 ? -1 : 1,
            1.12,
            otherPickersRef?.current,
            workerId
          );
          targetLateralOffsetRef.current = reSign * 1.12;
        }

        const forceBypass = yieldWaitAccumRef.current >= 2.4;
        const laterallyClear = !hazard || hazard.dist > 2.3 || hazard.latSep >= 0.98;
        if (forceBypass && hazard && hazard.latSep < 0.98) {
          // Ensure worker physically clears >0.98m laterally and avoids other workers before advancing
          const bypassSign = chooseSafeLateralSign(
            baseX,
            baseZ,
            angleRef.current,
            originWorldX,
            originWorldZ,
            cellSize,
            hazard.latSigned >= 0 ? -1 : 1,
            1.15,
            otherPickersRef?.current,
            workerId
          );
          targetLateralOffsetRef.current = bypassSign * 1.15;
          yieldingTimerRef.current = 0.2;
        } else if ((forceBypass && laterallyClear) || (yieldingTimerRef.current <= 0 && laterallyClear)) {
          setIsYieldingBadge(false);
          if (forceBypass) {
            bypassTimerRef.current = 1.4;
          } else if (!hazard) {
            targetLateralOffsetRef.current = 0;
          } else {
            bypassTimerRef.current = 0.6;
          }
          yieldWaitAccumRef.current = 0;
          stateRef.current = 'SPEED_UP';
          transitionClip('walk', { fadeSec: 0.3, once: false });
        } else if (yieldingTimerRef.current <= 0) {
          yieldingTimerRef.current = 0.25;
        }
      } else if (stateRef.current === 'SPEED_UP' || stateRef.current === 'WALK' || stateRef.current === 'SLOW_DOWN') {
        if (curve.totalLength < 0.05) {
          distRef.current = curve.totalLength;
          speedNormRef.current = 0;
          groundSpeed = 0;
          targetLateralOffsetRef.current = 0;
          if (currentSeg.isDock) {
            stateRef.current = 'DOCK_IDLE';
            transitionClip('idle', { fadeSec: 0.3, once: false });
            onTripComplete(workerId);
          } else {
            stateRef.current = 'TURN_TO_SHELF';
            transitionClip('idle', { fadeSec: 0.3, once: false });
          }
        } else {
          const remaining = Math.max(0, curve.totalLength - distRef.current);
          const sampleAhead = sampleCurvePoint(curve, distRef.current);
          // ALWAYS evaluate traffic hazard so workers never pass through each other (< 0.96m latSep)
          const hazard = evaluateTrafficHazard(
            sampleAhead.x,
            sampleAhead.z,
            sampleAhead.heading,
            lateralOffsetRef.current
          );

          let blockedByTraffic = false;
          if (hazard && ((hazard.latSep < 0.98 && hazard.fwdProj > -0.2 && hazard.fwdProj < 2.85) || (hazard.dist < 1.38 && hazard.fwdProj > -0.2))) {
            if (hazard.otherId < workerId) {
              if (bypassTimerRef.current <= 0 || hazard.fwdProj < 2.5 || hazard.dist < 1.38) {
                const sidePref = hazard.latSigned >= 0 ? -1 : 1;
                const safeSign = chooseSafeLateralSign(
                  sampleAhead.x,
                  sampleAhead.z,
                  sampleAhead.heading,
                  originWorldX,
                  originWorldZ,
                  cellSize,
                  sidePref,
                  1.12,
                  otherPickersRef?.current,
                  workerId
                );
                targetLateralOffsetRef.current = safeSign * 1.12;
                stateRef.current = 'YIELDING';
                yieldingTimerRef.current = 0.9;
                yieldWaitAccumRef.current = 0;
                speedNormRef.current = 0;
                setIsYieldingBadge(true);
                transitionClip('idle', { fadeSec: 0.3, once: false });
                if (yieldCooldownRef.current <= 0) {
                  onCongestionEvent(workerId);
                  yieldCooldownRef.current = 2.0;
                }
                blockedByTraffic = true;
              }
            } else {
              const passSign = chooseSafeLateralSign(
                sampleAhead.x,
                sampleAhead.z,
                sampleAhead.heading,
                originWorldX,
                originWorldZ,
                cellSize,
                hazard.latSigned >= 0 ? -1 : 1,
                0.75,
                otherPickersRef?.current,
                workerId
              );
              targetLateralOffsetRef.current = passSign * 0.75;
              if ((hazard.latSep < 0.96 && hazard.fwdProj > -0.05 && hazard.fwdProj < 2.65) || (hazard.dist < 1.35 && hazard.fwdProj > -0.15)) {
                stateRef.current = 'YIELDING';
                yieldingTimerRef.current = 0.45;
                yieldWaitAccumRef.current = 0;
                speedNormRef.current = 0;
                transitionClip('idle', { fadeSec: 0.3, once: false });
                blockedByTraffic = true;
              }
            }
          } else if (bypassTimerRef.current <= 0 && (!hazard || hazard.dist > 2.4)) {
            targetLateralOffsetRef.current = 0;
          }

          if (!blockedByTraffic) {
            // Clamp targetLateralOffset so moving forward never pushes cart into upcoming rack corner
            if (Math.abs(targetLateralOffsetRef.current) > 0.01) {
              const testRx = Math.cos(sampleAhead.heading) * targetLateralOffsetRef.current;
              const testRz = -Math.sin(sampleAhead.heading) * targetLateralOffsetRef.current;
              if (
                !isPoseClearOfRacksAndWalls(
                  sampleAhead.x + testRx,
                  sampleAhead.z + testRz,
                  sampleAhead.heading,
                  originWorldX,
                  originWorldZ,
                  cellSize
                )
              ) {
                targetLateralOffsetRef.current = 0;
              }
            }
            if (stateRef.current === 'SPEED_UP') {
              transitionClip('walk', { fadeSec: 0.3, once: false });
              speedNormRef.current = Math.min(1, speedNormRef.current + simDelta / 0.4);
              if (remaining <= slowTriggerDist) {
                stateRef.current = 'SLOW_DOWN';
                targetLateralOffsetRef.current = 0;
                transitionClip('idle', { fadeSec: 0.3, once: false });
              } else if (speedNormRef.current >= 1) {
                stateRef.current = 'WALK';
              }
            } else if (stateRef.current === 'WALK') {
              transitionClip('walk', { fadeSec: 0.3, once: false });
              speedNormRef.current = 1;
              if (remaining <= slowTriggerDist) {
                stateRef.current = 'SLOW_DOWN';
                targetLateralOffsetRef.current = 0;
                transitionClip('idle', { fadeSec: 0.3, once: false });
              }
            }

            if (stateRef.current === 'SLOW_DOWN') {
              targetLateralOffsetRef.current = 0;
              const targetNorm =
                slowTriggerDist > 0.02
                  ? THREE.MathUtils.clamp(Math.sqrt(remaining / slowTriggerDist), 0.14, 1)
                  : 0;
              speedNormRef.current = Math.min(speedNormRef.current, targetNorm);
            }

            groundSpeed = targetWalkSpeed * speedNormRef.current;
            distRef.current = Math.min(curve.totalLength, distRef.current + groundSpeed * clampedDelta);

            const sampleNow = sampleCurvePoint(curve, distRef.current);
            baseX = sampleNow.x;
            baseZ = sampleNow.z;
            angleRef.current = sampleNow.heading;

            const lookAheadSample = sampleCurvePoint(curve, Math.min(curve.totalLength, distRef.current + 2.2));
            lookAheadTarget = [lookAheadSample.x, 1.08, lookAheadSample.z];

            walkPhaseRef.current += clampedDelta * groundSpeed * 3.8;

            if (curve.totalLength - distRef.current <= 0.008) {
              distRef.current = curve.totalLength;
              speedNormRef.current = 0;
              groundSpeed = 0;
              targetLateralOffsetRef.current = 0;
              if (currentSeg.isDock) {
                stateRef.current = 'DOCK_IDLE';
                transitionClip('idle', { fadeSec: 0.3, once: false });
                onTripComplete(workerId);
              } else {
                stateRef.current = 'TURN_TO_SHELF';
                transitionClip('idle', { fadeSec: 0.3, once: false });
              }
            }
          }
        }
      } else if (stateRef.current === 'TURN_TO_SHELF') {
        targetLateralOffsetRef.current = 0;
        if (currentSeg.targetSlot) {
          const [sx, , sz] = gridToWorld(currentSeg.targetSlot.rackX, currentSeg.targetSlot.rackY, 0);
          const dxRack = sx - baseX;
          const dzRack = sz - baseZ;
          if (Math.hypot(dxRack, dzRack) > 0.01) {
            shelfYawRef.current = Math.atan2(dxRack, dzRack);
          }
          angleRef.current = shelfYawRef.current;
          lookAheadTarget = [sx, 1.28, sz];
        }

        // Release cart-handle IK cleanly to 0 BEFORE reaching toward shelf
        ikBlendRef.current = Math.max(0, ikBlendRef.current - simDelta / 0.25);

        const currYaw = rootGroupRef.current ? rootGroupRef.current.rotation.y : angleRef.current;
        const yawErr = Math.abs(shortestAngleDiff(currYaw, angleRef.current));
        if (yawErr < 0.06 && ikBlendRef.current <= 0.02) {
          ikBlendRef.current = 0;
          preBlendTriggeredRef.current = false;
          stateRef.current = 'PLACE';
          transitionClip('pick', { fadeSec: 0.3, once: true });
        }
      } else if (stateRef.current === 'PLACE') {
        targetLateralOffsetRef.current = 0;
        ikBlendRef.current = 0;
        angleRef.current = shelfYawRef.current;
        if (currentSeg.targetSlot) {
          const [sx, , sz] = gridToWorld(currentSeg.targetSlot.rackX, currentSeg.targetSlot.rackY, 0);
          lookAheadTarget = [sx, 1.28, sz];
        }

        // Blend out into Idle_Loop ~0.25s before LoopOnce finishes; mixer 'finished' handles state advance
        const pickAct = actionsRef.current.pick;
        if (pickAct && !preBlendTriggeredRef.current) {
          const clipDur = pickAct.getClip().duration;
          const remainingWallSec = (clipDur - pickAct.time) / Math.max(activeSpeedMult, 0.5);
          if (clipDur <= 0.3 || remainingWallSec <= 0.25) {
            preBlendTriggeredRef.current = true;
            transitionClip('idle', {
              fadeSec: Math.min(0.25, Math.max(0.1, remainingWallSec)),
              once: false,
            });
          }
        }
      } else if (stateRef.current === 'TURN_BACK') {
        targetLateralOffsetRef.current = 0;
        const returnHeading = getCurveInitialHeading(curve, shelfYawRef.current);
        angleRef.current = returnHeading;

        // Re-acquire cart-handle IK cleanly from 0 -> 1 before walking away
        ikBlendRef.current = Math.min(1, ikBlendRef.current + simDelta / 0.28);

        if (curve.totalLength > 0.05) {
          const lookSample = sampleCurvePoint(curve, Math.min(curve.totalLength, 2.2));
          lookAheadTarget = [lookSample.x, 1.08, lookSample.z];
        }

        const currYaw = rootGroupRef.current ? rootGroupRef.current.rotation.y : returnHeading;
        const yawErr = Math.abs(shortestAngleDiff(currYaw, returnHeading));
        if (yawErr < 0.06 && ikBlendRef.current >= 0.98) {
          ikBlendRef.current = 1;
          speedNormRef.current = 0;
          stateRef.current = 'SPEED_UP';
          transitionClip('walk', { fadeSec: 0.3, once: false });
        }
      }
    } else {
      transitionClip('idle', { fadeSec: 0.3, once: false });
    }

    basePosRef.current[0] = baseX;
    basePosRef.current[2] = baseZ;
    groundSpeedRef.current = groundSpeed;

    // Smooth lateral sidestep easing + verify final world pose never enters rack corners OR another worker
    const prevLat = lateralOffsetRef.current;
    const nextLat =
      prevLat +
      (targetLateralOffsetRef.current - prevLat) *
        (1 - Math.exp(-9 * Math.max(1, activeSpeedMult) * clampedDelta));
    const finalHeading = angleRef.current;
    const rightX = Math.cos(finalHeading);
    const rightZ = -Math.sin(finalHeading);
    const candX = baseX + rightX * nextLat;
    const candZ = baseZ + rightZ * nextLat;
    const currX = baseX + rightX * prevLat;
    const currZ = baseZ + rightZ * prevLat;

    let chosenLat = nextLat;
    if (
      Math.abs(nextLat) > 0.01 &&
      !isPoseClearOfRacksAndWalls(candX, candZ, finalHeading, originWorldX, originWorldZ, cellSize)
    ) {
      chosenLat = 0;
      targetLateralOffsetRef.current = 0;
    } else if (
      stateRef.current !== 'DOCK_IDLE' &&
      !isPoseClearOfOtherWorkers(candX, candZ, otherPickersRef?.current, workerId, 1.08)
    ) {
      const currDistSq = minOtherWorkerDistanceSq(currX, currZ, otherPickersRef?.current, workerId);
      const candDistSq = minOtherWorkerDistanceSq(candX, candZ, otherPickersRef?.current, workerId);
      if (candDistSq <= currDistSq + 0.001) {
        chosenLat = prevLat;
      }
    }
    lateralOffsetRef.current = chosenLat;
    const finalX = baseX + rightX * chosenLat;
    const finalZ = baseZ + rightZ * chosenLat;

    if (rootGroupRef.current) {
      rootGroupRef.current.position.set(finalX, 0, finalZ);
      rootGroupRef.current.rotation.y = dampYaw(
        rootGroupRef.current.rotation.y,
        angleRef.current,
        8.5 * Math.max(1, activeSpeedMult * 0.85),
        clampedDelta
      );
    }

    // Publish live position on EVERY frame (even during PICKING/YIELDING/IDLE) for collision & mini-map
    if (otherPickersRef?.current) {
      otherPickersRef.current[workerId] = {
        gx: (finalX - originWorldX) / cellSize,
        gy: (finalZ - originWorldZ) / cellSize,
        world: [finalX, 0, finalZ],
        yaw: rootGroupRef.current ? rootGroupRef.current.rotation.y : angleRef.current,
        state: stateRef.current,
      };
    }

    // =========================================================
    // 2. MIXER.UPDATE (Sync Walk_Loop timeScale to groundSpeed)
    // =========================================================
    if (actionsRef.current.walk) {
      actionsRef.current.walk.timeScale = Math.max(0.25, groundSpeed / BASE_WALK_SPEED);
    }
    if (actionsRef.current.pick) {
      actionsRef.current.pick.timeScale = activeSpeedMult;
    }
    if (actionsRef.current.idle) {
      actionsRef.current.idle.timeScale = 1.0;
    }

    if (mixerRef.current) {
      mixerRef.current.update(clampedDelta);
    }

    // =========================================================
    // 3. IK & BONE OVERRIDES
    // =========================================================
    const overrideBoneList = [
      'spine_02',
      'upperarm_l',
      'lowerarm_l',
      'hand_l',
      'upperarm_r',
      'lowerarm_r',
      'hand_r',
    ];
    if (!preOverrideQuatsRef.current) preOverrideQuatsRef.current = {};
    for (const bName of overrideBoneList) {
      const b = bonesByName[bName];
      if (b) {
        if (!preOverrideQuatsRef.current[bName]) {
          preOverrideQuatsRef.current[bName] = b.quaternion.clone();
        } else {
          preOverrideQuatsRef.current[bName].copy(b.quaternion);
        }
      }
    }

    if (rigContainerRef.current) {
      rigContainerRef.current.position.y = footOffsetY;
    }

    // Apply subtle +8deg natural walking push posture on spine_02 + 2-Bone Arm IK onto cart handle
    if (rootGroupRef.current && ikBlendRef.current > 0.01) {
      rootGroupRef.current.updateMatrixWorld(true);

      const sp2 = bonesByName.spine_02;
      if (sp2 && sp2.parent) {
        const pitchRad = THREE.MathUtils.degToRad(8) * ikBlendRef.current;
        const workerYaw = rootGroupRef.current.rotation.y;
        tmpPitchAxis.current.set(Math.cos(workerYaw), 0, -Math.sin(workerYaw));
        tmpQuatTilt.current.setFromAxisAngle(tmpPitchAxis.current, pitchRad);
        sp2.getWorldQuaternion(tmpQuatWorld.current);
        sp2.parent.getWorldQuaternion(tmpQuatParentInv.current).invert();
        sp2.quaternion.copy(
          tmpQuatParentInv.current.multiply(tmpQuatTilt.current).multiply(tmpQuatWorld.current)
        );
        sp2.updateMatrixWorld(true);
      }

      tmpLeftTarget.current.set(0.21, CART_HANDLE_Y, CART_HANDLE_Z);
      tmpRightTarget.current.set(-0.21, CART_HANDLE_Y, CART_HANDLE_Z);
      rootGroupRef.current.localToWorld(tmpLeftTarget.current);
      rootGroupRef.current.localToWorld(tmpRightTarget.current);

      tmpLeftPole.current
        .set(0.28, -0.7, -0.75)
        .applyAxisAngle(THREE.Object3D.DEFAULT_UP, rootGroupRef.current.rotation.y);
      tmpRightPole.current
        .set(-0.28, -0.7, -0.75)
        .applyAxisAngle(THREE.Object3D.DEFAULT_UP, rootGroupRef.current.rotation.y);

      solveTwoBoneArmIK(
        bonesByName.upperarm_l,
        bonesByName.lowerarm_l,
        bonesByName.hand_l,
        tmpLeftTarget.current,
        tmpLeftPole.current,
        ikBlendRef.current
      );
      solveTwoBoneArmIK(
        bonesByName.upperarm_r,
        bonesByName.lowerarm_r,
        bonesByName.hand_r,
        tmpRightTarget.current,
        tmpRightPole.current,
        ikBlendRef.current
      );
    }

    // FPV Self-Occlusion: scale neck_01 to near zero after mixer + IK update
    // so head & helmet vanish in FPV while arms, hands, vest, and cart remain visible.
    if (neckBone) {
      if (isFpvActive && viewMode === 'FPV') {
        neckBone.scale.set(0.001, 0.001, 0.001);
      } else {
        neckBone.scale.set(1, 1, 1);
      }
    }

    // Emit discrete state/clip changes only when state or active clip transitions (never per-frame)
    if (
      isFpvActive &&
      (stateRef.current !== lastReportedStateRef.current || activeClipKeyRef.current !== lastReportedClipRef.current)
    ) {
      lastReportedStateRef.current = stateRef.current;
      lastReportedClipRef.current = activeClipKeyRef.current;
      onLocomotionStateChange?.({
        workerId,
        state: stateRef.current,
        clipKey: activeClipKeyRef.current,
        clipName: actionsRef.current[activeClipKeyRef.current]?.getClip()?.name || activeClipKeyRef.current,
      });
    }

    // =========================================================
    // 4. PUBLISH TRANSFORM FOR CAMERA & QA TELEMETRY (?debug=1)
    // =========================================================
    if (
      typeof window !== 'undefined' &&
      window.location.search.includes('debug=1') &&
      rootGroupRef.current
    ) {
      if (!window.__qaWorkers) window.__qaWorkers = {};
      window.__qaWorkers[workerId] = {
        workerId,
        x: rootGroupRef.current.position.x,
        z: rootGroupRef.current.position.z,
        yaw: rootGroupRef.current.rotation.y,
        state: stateRef.current,
        segIdx: segmentIdxRef.current,
        dist: distRef.current,
        groundSpeed,
        ik: ikBlendRef.current,
        lat: lateralOffsetRef.current,
        slotTarget: currentSeg?.targetSlot?.slotId ?? null,
      };
    }

    if (isFpvActive && fpvStateRef && rootGroupRef.current) {
      const yaw = rootGroupRef.current.rotation.y;
      const fwdX = Math.sin(yaw);
      const fwdZ = Math.cos(yaw);
      const px = rootGroupRef.current.position.x;
      const pz = rootGroupRef.current.position.z;

      let eyePos = [px + fwdX * 0.28, 1.56, pz + fwdZ * 0.28];
      if (neckBone) {
        if (ikBlendRef.current <= 0.01) {
          rootGroupRef.current.updateMatrixWorld(true);
        } else {
          neckBone.updateMatrixWorld(true);
        }
        neckBone.getWorldPosition(tmpNeckPosRef.current);
        eyePos = [
          tmpNeckPosRef.current.x + fwdX * 0.28,
          Math.max(1.52, tmpNeckPosRef.current.y + 0.11),
          tmpNeckPosRef.current.z + fwdZ * 0.28,
        ];
      }

      fpvStateRef.current = {
        workerId,
        position: [px, 0, pz],
        eyePosition: eyePos,
        yaw,
        forward: [fwdX, 0, fwdZ],
        lookAhead: lookAheadTarget || [px + fwdX * 2.0, 1.08, pz + fwdZ * 2.0],
        isWalking: groundSpeed > 0.08,
        isPicking: stateRef.current === 'PLACE' || stateRef.current === 'TURN_TO_SHELF',
        walkPhase: walkPhaseRef.current,
        groundSpeed,
        ikWeight: ikBlendRef.current,
      };
    }
  }, -1);

  return (
    <group
      ref={rootGroupRef}
      position={gridToWorld(dockCoord.x, dockCoord.y, 0)}
      raycast={NO_RAYCAST}
    >
      {/* Floating Congestion Yielding Badge (fixed compact screen-space size so close-up cameras stay unobstructed) */}
      {isYieldingBadge && (
        <Html position={[0, 2.15, 0]} center zIndexRange={[10, 1]} style={{ pointerEvents: 'none' }}>
          <div className="bg-amber-500/95 text-slate-950 font-black px-2 py-0.5 rounded text-[10px] tracking-wide shadow-md uppercase whitespace-nowrap border border-amber-300">
            ⚠️ AISLE CONGESTION - YIELDING
          </div>
        </Html>
      )}

      {/* 1. QUATERNIUS RIGGED CHARACTER (dressed via vertex skin weights + skinned vest) */}
      <group
        ref={rigContainerRef}
        position={[0, footOffsetY, 0]}
        scale={[rigScale, rigScale, rigScale]}
        raycast={NO_RAYCAST}
      >
        <primitive object={clonedScene} />
      </group>

      {/* 2. INDUSTRIAL AGV PICKING CART IN FRONT OF WORKER (1 merged draw call for deck + wheels + handle) */}
      <group position={[0, 0, CART_CENTER_Z]} raycast={NO_RAYCAST}>
        <mesh geometry={cartFrameGeo} receiveShadow raycast={NO_RAYCAST}>
          <meshStandardMaterial vertexColors metalness={0.55} roughness={0.42} />
        </mesh>

        {/* Digital Pick Tablet mounted cleanly forward of handle grip */}
        <mesh
          position={[0, 0.96, CART_HANDLE_Z - CART_CENTER_Z + 0.19]}
          rotation={[-0.52, 0, 0]}
          raycast={NO_RAYCAST}
        >
          <boxGeometry args={[0.32, 0.19, 0.028]} />
          <meshStandardMaterial
            color="#38bdf8"
            emissive="#38bdf8"
            emissiveIntensity={0.85}
            roughness={0.2}
            metalness={0.25}
          />
        </mesh>

        {/* Flashing Safety Beacon on front-right deck corner */}
        <group position={[0.36, 0.4, 0.25]} ref={beaconRef} raycast={NO_RAYCAST}>
          <mesh raycast={NO_RAYCAST}>
            <cylinderGeometry args={[0.038, 0.038, 0.09, 12]} />
            <meshStandardMaterial
              color={isYieldingBadge ? '#f59e0b' : vestColor}
              emissive={isYieldingBadge ? '#f59e0b' : vestColor}
              emissiveIntensity={isYieldingBadge ? 2.5 : 1.2}
              toneMapped={false}
              roughness={0.25}
              metalness={0.2}
            />
          </mesh>
        </group>

        {/* Instanced Carried Corrugated Boxes (1 draw call total) */}
        <instancedMesh
          ref={carriedBoxesRef}
          position={[0, 0.36, 0.02]}
          args={[boxGeo, boxMat, 8]}
          frustumCulled={false}
          raycast={NO_RAYCAST}
        />
      </group>
    </group>
  );
}

export function QuaterniusWorker({ fallback = null, ...props }) {
  return (
    <WorkerErrorBoundary fallback={fallback}>
      <Suspense fallback={fallback}>
        <QuaterniusWorkerInner {...props} />
      </Suspense>
    </WorkerErrorBoundary>
  );
}

// oxlint-disable-next-line react/only-export-components
export function scheduleWorkerAssetPreload() {
  const preload = () => {
    Object.values(WORKER_MODEL_PATHS).forEach((path) => {
      try {
        useGLTF.preload(path);
      } catch {
        // Ignore preload errors; WorkerErrorBoundary handles fallback cleanly
      }
    });
  };
  if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
    const id = window.requestIdleCallback(preload, { timeout: 2000 });
    return () => window.cancelIdleCallback(id);
  }
  const timer = setTimeout(preload, 200);
  return () => clearTimeout(timer);
}
