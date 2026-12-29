import React, { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from 'react';
import { Canvas, useFrame } from '@react-three/fiber';
import { Text, Html } from '@react-three/drei';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { WarehouseLightingAndPost, WarehouseShell } from './components/WarehouseEnvironment';
import {
  InstancedWarehouseRacks,
  WarehouseProps,
  scheduleSimReadyAssetPreload,
} from './components/SimReadyAssets';
import { QuaterniusWorker, scheduleWorkerAssetPreload } from './components/QuaterniusWorker';
import { SlottingMiniMap } from './components/SlottingMiniMap';

// ==========================================
// 1. WAREHOUSE GRID CONSTANTS & GEOMETRY
// ==========================================
const GRID_W = 22;
const EMPTY_BATCH_STOPS = []; // X: 0 to 21
const GRID_H = 16; // Y: 0 to 15
const CELL_SIZE = 2.2; // Spatial visual scale multiplier for spacious 2-lane aisles
const DOCK_COORD = { x: 10, y: 1 }; // Front center packing dock node
const PICKER_SPEED = 1.6; // Real-world 1x walking/pushing m/s matched to animation stride
const ITEM_PICK_TIME = 4.0; // Seconds to pick an item at rack
const HUMAN_WALK_SPEED = 1.2; // Benchmark analytical walking speed (m/s) — unchanged

// World coordinate helper: converts grid (x, y) to 3D (X, 0, Z) centered
const gridToWorld = (gx, gy, height = 0) => {
  const x = (gx - GRID_W / 2 + 0.5) * CELL_SIZE;
  const z = (gy - GRID_H / 2 + 0.5) * CELL_SIZE;
  return [x, height, z];
};

// Check if a grid coordinate is an obstacle (Rack)
// 5 Bays, each has 2 columns: [2,3], [6,7], [10,11], [14,15], [18,19]
// Racks run from Y = 3 to Y = 12 (10 slots per column -> 10 * 10 = 100 slots)
const isRackCell = (gx, gy) => {
  const rackCols = [2, 3, 6, 7, 10, 11, 14, 15, 18, 19];
  return rackCols.includes(gx) && gy >= 3 && gy <= 12;
};

// Generate 100 distinct rack slots with their assigned pick points in adjacent aisles
const generateWarehouseSlots = () => {
  const slots = [];
  const bays = [
    { bayIdx: 0, leftCol: 2, rightCol: 3, leftAisle: 1, rightAisle: 4 },
    { bayIdx: 1, leftCol: 6, rightCol: 7, leftAisle: 5, rightAisle: 8 },
    { bayIdx: 2, leftCol: 10, rightCol: 11, leftAisle: 9, rightAisle: 12 },
    { bayIdx: 3, leftCol: 14, rightCol: 15, leftAisle: 13, rightAisle: 16 },
    { bayIdx: 4, leftCol: 18, rightCol: 19, leftAisle: 17, rightAisle: 20 },
  ];

  let id = 0;
  for (const bay of bays) {
    for (let gy = 3; gy <= 12; gy++) {
      slots.push({
        slotId: id++,
        rackX: bay.leftCol,
        rackY: gy,
        pickX: bay.leftAisle,
        pickY: gy,
        bayName: `Bay ${bay.bayIdx}-L`,
      });
    }
    for (let gy = 3; gy <= 12; gy++) {
      slots.push({
        slotId: id++,
        rackX: bay.rightCol,
        rackY: gy,
        pickX: bay.rightAisle,
        pickY: gy,
        bayName: `Bay ${bay.bayIdx}-R`,
      });
    }
  }
  return slots;
};

const WAREHOUSE_SLOTS = generateWarehouseSlots();

// ==========================================
// 2. STRICT A* (A-STAR) PATHFINDING ALGORITHM
// ==========================================
function findAStarPath(start, goal) {
  if (start.x === goal.x && start.y === goal.y) {
    return [{ x: start.x, y: start.y }];
  }

  const key = (x, y) => `${x},${y}`;
  const startKey = key(start.x, start.y);
  const goalKey = key(goal.x, goal.y);

  const openSet = new Set([startKey]);
  const cameFrom = new Map();

  const gScore = new Map();
  gScore.set(startKey, 0);

  const fScore = new Map();
  const manhattan = (x1, y1, x2, y2) => Math.abs(x1 - x2) + Math.abs(y1 - y2);
  fScore.set(startKey, manhattan(start.x, start.y, goal.x, goal.y));

  const coords = new Map();
  coords.set(startKey, { x: start.x, y: start.y });
  coords.set(goalKey, { x: goal.x, y: goal.y });

  const neighbors = [
    { dx: 0, dy: 1 },
    { dx: 0, dy: -1 },
    { dx: 1, dy: 0 },
    { dx: -1, dy: 0 },
  ];

  while (openSet.size > 0) {
    let currentKey = null;
    let lowestF = Infinity;
    for (const k of openSet) {
      const f = fScore.get(k) ?? Infinity;
      if (f < lowestF) {
        lowestF = f;
        currentKey = k;
      }
    }

    if (currentKey === goalKey) {
      const path = [];
      let curr = currentKey;
      while (curr) {
        path.push(coords.get(curr));
        curr = cameFrom.get(curr);
      }
      path.reverse();
      return path;
    }

    openSet.delete(currentKey);
    const currCoord = coords.get(currentKey);

    for (const { dx, dy } of neighbors) {
      const nx = currCoord.x + dx;
      const ny = currCoord.y + dy;

      if (nx < 0 || nx >= GRID_W || ny < 0 || ny >= GRID_H) continue;
      if (isRackCell(nx, ny)) continue;

      const neighborKey = key(nx, ny);
      if (!coords.has(neighborKey)) {
        coords.set(neighborKey, { x: nx, y: ny });
      }

      const tentativeG = (gScore.get(currentKey) ?? Infinity) + 1;
      if (tentativeG < (gScore.get(neighborKey) ?? Infinity)) {
        cameFrom.set(neighborKey, currentKey);
        gScore.set(neighborKey, tentativeG);
        fScore.set(neighborKey, tentativeG + manhattan(nx, ny, goal.x, goal.y));
        openSet.add(neighborKey);
      }
    }
  }

  return [{ x: start.x, y: start.y }, { x: goal.x, y: goal.y }];
}

const pathCache = new Map();
function getCachedDistance(p1, p2) {
  const k1 = `${p1.x},${p1.y}->${p2.x},${p2.y}`;
  if (pathCache.has(k1)) return pathCache.get(k1);
  const path = findAStarPath(p1, p2);
  const distMeters = Math.max(0, path.length - 1) * CELL_SIZE;
  pathCache.set(k1, distMeters);
  return distMeters;
}

function getVelocityLEDColor(rank) {
  if (rank <= 35) return '#ef4444'; // Red LED (Rank 1-35)
  if (rank <= 60) return '#f59e0b'; // Amber LED (Rank 36-60)
  return '#10b981'; // Emerald LED (Rank 61-100)
}

// ==========================================
// 3. BATCH ROUTING ENGINE: NEAREST-NEIGHBOR TSP
// ==========================================
function solveNearestNeighborTSP(startNode, stops, getDistance) {
  if (stops.length <= 1) return stops;

  const unvisited = [...stops];
  const route = [];
  let current = startNode;

  while (unvisited.length > 0) {
    let nearestIdx = 0;
    let nearestDist = Infinity;

    for (let i = 0; i < unvisited.length; i++) {
      const candidate = unvisited[i];
      const dist = getDistance(current, { x: candidate.pickX, y: candidate.pickY });
      if (dist < nearestDist) {
        nearestDist = dist;
        nearestIdx = i;
      }
    }

    const nextStop = unvisited.splice(nearestIdx, 1)[0];
    route.push(nextStop);
    current = { x: nextStop.pickX, y: nextStop.pickY };
  }

  return route;
}

function calculateFullMonthMetrics(allOrders, prodToSlot, slots, batchSize, getDistance) {
  if (!allOrders || allOrders.length === 0) {
    return { distanceM: 0, distanceKm: '0.0', timeSec: 0, timeHours: '0.0', tripsCount: 0, totalLines: 0 };
  }

  let totalDistance = 0;
  let totalLines = 0;
  const numOrders = allOrders.length;
  const tripsCount = Math.ceil(numOrders / batchSize);

  for (let i = 0; i < numOrders; i += batchSize) {
    const batch = allOrders.slice(i, i + batchSize);
    const uniqueSlotMap = new Map();

    for (const ord of batch) {
      totalLines += ord.lines.length;
      for (const line of ord.lines) {
        const sId = prodToSlot.get(line.stock_code);
        if (sId !== undefined && !uniqueSlotMap.has(sId)) {
          const slot = slots[sId];
          if (slot) uniqueSlotMap.set(sId, slot);
        }
      }
    }

    const stops = Array.from(uniqueSlotMap.values());
    if (batchSize === 1) {
      let curr = DOCK_COORD;
      for (const stop of stops) {
        totalDistance += getDistance(curr, { x: stop.pickX, y: stop.pickY });
        curr = { x: stop.pickX, y: stop.pickY };
      }
      totalDistance += getDistance(curr, DOCK_COORD);
    } else {
      const tspRoute = solveNearestNeighborTSP(DOCK_COORD, stops, getDistance);
      let curr = DOCK_COORD;
      for (const stop of tspRoute) {
        totalDistance += getDistance(curr, { x: stop.pickX, y: stop.pickY });
        curr = { x: stop.pickX, y: stop.pickY };
      }
      totalDistance += getDistance(curr, DOCK_COORD);
    }
  }

  const walkingTimeSec = totalDistance / HUMAN_WALK_SPEED;
  const pickingTimeSec = totalLines * ITEM_PICK_TIME;
  const totalTimeSec = walkingTimeSec + pickingTimeSec;

  return {
    distanceM: totalDistance,
    distanceKm: (totalDistance / 1000).toFixed(1),
    timeSec: totalTimeSec,
    timeHours: (totalTimeSec / 3600).toFixed(1),
    tripsCount,
    totalLines,
  };
}

// ==========================================
// 4. PROCEDURAL TEXTURES (ZERO EXTERNAL IMAGES)
// ==========================================
function useProceduralTextures() {
  return useMemo(() => {
    // 1. Corrugated Cardboard Texture
    const boxCanvas = document.createElement('canvas');
    boxCanvas.width = 256;
    boxCanvas.height = 256;
    const bCtx = boxCanvas.getContext('2d');
    bCtx.fillStyle = '#c89666';
    bCtx.fillRect(0, 0, 256, 256);

    // Subtle cardboard grain
    bCtx.fillStyle = 'rgba(160, 110, 65, 0.18)';
    for (let y = 0; y < 256; y += 4) {
      bCtx.fillRect(0, y, 256, 1.5);
    }

    // Seam borders
    bCtx.strokeStyle = '#6e451b';
    bCtx.lineWidth = 3;
    bCtx.strokeRect(3, 3, 250, 250);
    bCtx.beginPath();
    bCtx.moveTo(128, 3);
    bCtx.lineTo(128, 253);
    bCtx.stroke();

    // Packing tape
    bCtx.fillStyle = 'rgba(215, 175, 120, 0.75)';
    bCtx.fillRect(114, 0, 28, 256);

    // Shipping barcode label
    bCtx.fillStyle = '#ffffff';
    bCtx.fillRect(20, 26, 84, 52);
    bCtx.fillStyle = '#0f172a';
    bCtx.font = 'bold 8px monospace';
    bCtx.fillText('NEXAI LOGISTICS', 24, 38);
    for (let x = 24; x < 98; x += 3) {
      if (x % 7 !== 0) bCtx.fillRect(x, 42, x % 5 === 0 ? 2 : 1, 28);
    }
    bCtx.strokeStyle = '#ef4444';
    bCtx.lineWidth = 1.5;
    bCtx.strokeRect(70, 30, 28, 12);
    bCtx.fillStyle = '#ef4444';
    bCtx.font = 'bold 7px sans-serif';
    bCtx.fillText('PRIORITY', 72, 39);

    const boxTexture = new THREE.CanvasTexture(boxCanvas);
    boxTexture.wrapS = THREE.RepeatWrapping;
    boxTexture.wrapT = THREE.RepeatWrapping;

    // 2. Wooden Pallet Texture
    const palletCanvas = document.createElement('canvas');
    palletCanvas.width = 256;
    palletCanvas.height = 256;
    const pCtx = palletCanvas.getContext('2d');
    pCtx.fillStyle = '#5c2d16'; // Dark wood recessed gaps
    pCtx.fillRect(0, 0, 256, 256);

    const slatH = 44;
    const gap = 8;
    for (let i = 0; i < 5; i++) {
      const y = i * (slatH + gap) + 4;
      pCtx.fillStyle = i % 2 === 0 ? '#b45309' : '#9a3412';
      pCtx.fillRect(4, y, 248, slatH);
      pCtx.fillStyle = 'rgba(67, 20, 7, 0.25)';
      for (let gx = 0; gx < 248; gx += 10) {
        pCtx.fillRect(gx + 4, y, 2, slatH);
      }
      pCtx.fillStyle = '#1e293b';
      pCtx.beginPath();
      pCtx.arc(16, y + slatH / 2, 2.5, 0, Math.PI * 2);
      pCtx.arc(128, y + slatH / 2, 2.5, 0, Math.PI * 2);
      pCtx.arc(240, y + slatH / 2, 2.5, 0, Math.PI * 2);
      pCtx.fill();
    }

    const palletTexture = new THREE.CanvasTexture(palletCanvas);
    palletTexture.wrapS = THREE.RepeatWrapping;
    palletTexture.wrapT = THREE.RepeatWrapping;

    // 3. Hazard Striped Texture
    const hazardCanvas = document.createElement('canvas');
    hazardCanvas.width = 128;
    hazardCanvas.height = 128;
    const hCtx = hazardCanvas.getContext('2d');
    hCtx.fillStyle = '#0f172a';
    hCtx.fillRect(0, 0, 128, 128);
    hCtx.fillStyle = '#f59e0b';
    for (let i = -128; i < 256; i += 32) {
      hCtx.beginPath();
      hCtx.moveTo(i, 0);
      hCtx.lineTo(i + 16, 0);
      hCtx.lineTo(i + 16 + 128, 128);
      hCtx.lineTo(i + 128, 128);
      hCtx.closePath();
      hCtx.fill();
    }

    const hazardTexture = new THREE.CanvasTexture(hazardCanvas);
    hazardTexture.wrapS = THREE.RepeatWrapping;
    hazardTexture.wrapT = THREE.RepeatWrapping;
    hazardTexture.repeat.set(6, 1);

    return { boxTexture, palletTexture, hazardTexture };
  }, []);
}

// ==========================================
// 7. UPGRADED PACKING & DISPATCH DOCK
// ==========================================
function UpgradedPackingDock({ textures }) {
  const [dx, dz] = [
    (DOCK_COORD.x - GRID_W / 2 + 0.5) * CELL_SIZE,
    (DOCK_COORD.y - GRID_H / 2 + 0.5) * CELL_SIZE,
  ];

  // Merge repeated static outbound cartons & dual monitor parts to cut draw calls
  const mergedDockGeos = useMemo(() => {
    const cartonBase = new THREE.BoxGeometry(0.55, 0.4, 0.55);
    const cartonParts = [-1.4, -0.5, 0.4, 1.3].map((cx) => {
      const g = cartonBase.clone();
      g.translate(cx, 1.05, 0.5);
      return g;
    });
    cartonBase.dispose();

    const screenBase = new THREE.BoxGeometry(0.65, 0.42, 0.05);
    const standBase = new THREE.CylinderGeometry(0.04, 0.04, 0.25, 8);
    const screenParts = [-0.8, 0.8].map((mx) => {
      const g = screenBase.clone();
      g.translate(mx, 1.3, -0.6);
      return g;
    });
    const standParts = [-0.8, 0.8].map((mx) => {
      const g = standBase.clone();
      g.translate(mx, 1.05, -0.6);
      return g;
    });
    screenBase.dispose();
    standBase.dispose();

    const cartons = mergeGeometries(cartonParts, false);
    const screens = mergeGeometries(screenParts, false);
    const stands = mergeGeometries(standParts, false);

    cartonParts.forEach((g) => g.dispose());
    screenParts.forEach((g) => g.dispose());
    standParts.forEach((g) => g.dispose());

    return { cartons, screens, stands };
  }, []);

  useEffect(() => {
    return () => {
      mergedDockGeos.cartons?.dispose();
      mergedDockGeos.screens?.dispose();
      mergedDockGeos.stands?.dispose();
    };
  }, [mergedDockGeos]);

  return (
    <group position={[dx, 0, dz - 1.4]} raycast={() => null}>
      {/* Hazard Striped Floor Area */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.015, 0]} raycast={() => null}>
        <planeGeometry args={[6.2, 2.8]} />
        <meshStandardMaterial map={textures.hazardTexture} roughness={0.4} />
      </mesh>

      {/* White & Slate Supervisory Workstation Platform */}
      <mesh position={[0, 0.6, -0.6]} receiveShadow raycast={() => null}>
        <boxGeometry args={[4.2, 0.95, 1.1]} />
        <meshStandardMaterial color="#f8fafc" roughness={0.4} metalness={0.2} />
      </mesh>

      {/* Roller Conveyors */}
      <mesh position={[0, 0.65, 0.5]} receiveShadow raycast={() => null}>
        <boxGeometry args={[4.8, 0.45, 0.8]} />
        <meshStandardMaterial color="#334155" metalness={0.8} roughness={0.2} />
      </mesh>

      {/* Merged Textured Cardboard Outbound Cartons on Conveyor (1 draw call, no shadow pass) */}
      {mergedDockGeos.cartons && (
        <mesh geometry={mergedDockGeos.cartons} raycast={() => null}>
          <meshStandardMaterial map={textures.boxTexture} roughness={0.85} />
        </mesh>
      )}

      {/* Merged Dual Monitor Terminals */}
      {mergedDockGeos.screens && (
        <mesh geometry={mergedDockGeos.screens} raycast={() => null}>
          <meshStandardMaterial color="#0284c7" emissive="#0284c7" emissiveIntensity={0.6} />
        </mesh>
      )}
      {mergedDockGeos.stands && (
        <mesh geometry={mergedDockGeos.stands} raycast={() => null}>
          <meshStandardMaterial color="#0f172a" />
        </mesh>
      )}

      {/* 3D Header Label */}
      <Text
        position={[0, 2.2, -0.6]}
        fontSize={0.48}
        color="#0f172a"
        anchorX="center"
        anchorY="middle"
        outlineWidth={0.03}
        outlineColor="#ffffff"
        raycast={() => null}
      >
        PACKING & DISPATCH DOCK
      </Text>
    </group>
  );
}

// Continuous Floor Ribbon for Picker Path
function PickerPathRibbon({ waypoints, color = '#10b981' }) {
  const points = useMemo(() => {
    if (!waypoints || waypoints.length < 2) return [];
    return waypoints.map((wp) => {
      const [x, , z] = gridToWorld(wp.x, wp.y, 0.04);
      return new THREE.Vector3(x, 0.05, z);
    });
  }, [waypoints]);

  const lineObj = useMemo(() => {
    if (points.length < 2) return null;
    const lineGeo = new THREE.BufferGeometry().setFromPoints(points);
    const lineMat = new THREE.LineBasicMaterial({ color, linewidth: 3 });
    return new THREE.Line(lineGeo, lineMat);
  }, [points, color]);

  useEffect(() => {
    return () => {
      if (lineObj) {
        lineObj.geometry.dispose();
        lineObj.material.dispose();
      }
    };
  }, [lineObj]);

  if (!lineObj) return null;

  return <primitive object={lineObj} raycast={() => null} />;
}

// Numbered floating stop markers for active batch (1 instancedMesh + lightweight Html pills)
const MAX_BATCH_MARKERS = 64;

function createBatchBadgeAtlasTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, 512, 256);

  for (let idx = 0; idx < 32; idx++) {
    const col = idx % 8;
    const row = Math.floor(idx / 8);
    const cx = col * 64 + 32;
    const cy = row * 64 + 32;
    const numStr = String(idx + 1);

    // Red channel = tinted pill background, Green channel = crisp white ring + label mask
    ctx.beginPath();
    ctx.arc(cx, cy, 27, 0, Math.PI * 2);
    ctx.fillStyle = '#ff0000';
    ctx.fill();

    ctx.lineWidth = 4;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = numStr.length >= 2 ? '900 22px system-ui, sans-serif' : '900 27px system-ui, sans-serif';
    ctx.fillText(numStr, cx, cy + 1);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.NoColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function BatchTargetMarkers({ stops, currentSegmentIdx }) {
  const sphereMeshRef = useRef();
  const badgeMeshRef = useRef();
  const lastQuatRef = useRef(new THREE.Quaternion(NaN, NaN, NaN, NaN));

  const sphereGeo = useMemo(() => new THREE.SphereGeometry(0.32, 14, 14), []);
  const sphereMat = useMemo(
    () => new THREE.MeshBasicMaterial({ color: '#ffffff', toneMapped: false }),
    []
  );

  const badgeAtlas = useMemo(() => createBatchBadgeAtlasTexture(), []);
  const badgeGeo = useMemo(() => {
    const g = new THREE.PlaneGeometry(0.66, 0.66);
    const offsets = new Float32Array(MAX_BATCH_MARKERS * 2);
    g.setAttribute('aCellOffset', new THREE.InstancedBufferAttribute(offsets, 2));
    return g;
  }, []);
  const badgeMat = useMemo(() => {
    const m = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      map: badgeAtlas,
      transparent: true,
      alphaTest: 0.12,
      depthWrite: false,
      toneMapped: false,
    });
    m.customProgramCacheKey = () => 'batch_badge_atlas_v2';
    m.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          '#include <common>\nattribute vec2 aCellOffset;\nvarying vec2 vBadgeUv;'
        )
        .replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\nvBadgeUv = vec2(uv.x * 0.125, uv.y * 0.25) + aCellOffset;'
        );
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec2 vBadgeUv;')
        .replace('#include <map_fragment>', '// badge sampled after instanceColor in color_fragment')
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
          vec4 badgeTex = texture2D( map, vBadgeUv );
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(1.0), badgeTex.g);
          diffuseColor.a *= badgeTex.a;`
        );
    };
    return m;
  }, [badgeAtlas]);

  useEffect(() => {
    return () => {
      sphereGeo.dispose();
      sphereMat.dispose();
      badgeGeo.dispose();
      badgeMat.dispose();
      badgeAtlas.dispose();
    };
  }, [sphereGeo, sphereMat, badgeGeo, badgeMat, badgeAtlas]);

  useLayoutEffect(() => {
    const sphereMesh = sphereMeshRef.current;
    const badgeMesh = badgeMeshRef.current;
    if (!sphereMesh || !badgeMesh || !stops) return;

    const dummy = new THREE.Object3D();
    const tmpColor = new THREE.Color();
    const cellOffsetAttr = badgeGeo.getAttribute('aCellOffset');
    const count = Math.min(stops.length, MAX_BATCH_MARKERS);

    for (let i = 0; i < count; i++) {
      const stop = stops[i];
      const [wx, , wz] = gridToWorld(stop.rackX, stop.rackY, 0);
      const isCurrent = currentSegmentIdx === stop.stopNumber - 1;
      const isCompleted = currentSegmentIdx > stop.stopNumber - 1;
      const hex = isCurrent ? '#0284c7' : isCompleted ? '#059669' : '#d97706';

      dummy.position.set(wx, 2.35, wz);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      sphereMesh.setMatrixAt(i, dummy.matrix);

      tmpColor.set(hex).multiplyScalar(isCurrent ? 1.3 : 0.95);
      sphereMesh.setColorAt(i, tmpColor);

      dummy.position.set(wx, 2.92, wz);
      if (!Number.isNaN(lastQuatRef.current.x)) {
        dummy.quaternion.copy(lastQuatRef.current);
      }
      dummy.updateMatrix();
      badgeMesh.setMatrixAt(i, dummy.matrix);

      tmpColor.set(hex);
      badgeMesh.setColorAt(i, tmpColor);

      const atlasIdx = Math.max(0, Math.min(31, (stop.stopNumber - 1) % 32));
      const col = atlasIdx % 8;
      const row = Math.floor(atlasIdx / 8);
      cellOffsetAttr.setXY(i, col * 0.125, (3 - row) * 0.25);
    }

    sphereMesh.count = count;
    sphereMesh.instanceMatrix.needsUpdate = true;
    if (sphereMesh.instanceColor) sphereMesh.instanceColor.needsUpdate = true;

    badgeMesh.count = count;
    badgeMesh.instanceMatrix.needsUpdate = true;
    if (badgeMesh.instanceColor) badgeMesh.instanceColor.needsUpdate = true;
    cellOffsetAttr.needsUpdate = true;
  }, [stops, currentSegmentIdx, badgeGeo]);

  // Billboard all numbered stop badges smoothly in 1 instanced draw call (zero DOM portals)
  useFrame(({ camera }) => {
    const badgeMesh = badgeMeshRef.current;
    if (!badgeMesh || !stops || stops.length === 0) return;
    if (lastQuatRef.current.dot(camera.quaternion) > 0.99999) return;
    lastQuatRef.current.copy(camera.quaternion);

    const dummy = new THREE.Object3D();
    const count = Math.min(stops.length, MAX_BATCH_MARKERS);
    for (let i = 0; i < count; i++) {
      const stop = stops[i];
      const [wx, , wz] = gridToWorld(stop.rackX, stop.rackY, 0);
      dummy.position.set(wx, 2.92, wz);
      dummy.quaternion.copy(camera.quaternion);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      badgeMesh.setMatrixAt(i, dummy.matrix);
    }
    badgeMesh.instanceMatrix.needsUpdate = true;
  });

  if (!stops || stops.length === 0) return null;

  return (
    <group raycast={() => null}>
      <instancedMesh
        ref={sphereMeshRef}
        args={[sphereGeo, sphereMat, MAX_BATCH_MARKERS]}
        frustumCulled={false}
        raycast={() => null}
      />
      <instancedMesh
        ref={badgeMeshRef}
        args={[badgeGeo, badgeMat, MAX_BATCH_MARKERS]}
        frustumCulled={false}
        raycast={() => null}
      />
    </group>
  );
}

// ==========================================
// 8. ARTICULATED HUMAN WORKER + AGV CART (60 FPS ZERO-STUTTER)
// ==========================================
function ArticulatedPickerUnit({
  workerId,
  vestColor,
  segments,
  currentSegmentIdx,
  isPlaying,
  speedRef,
  carriedBoxCount,
  textures,
  otherPickersRef,
  fpvStateRef,
  isFpvActive,
  onSegmentComplete,
  onTripComplete,
  onPickAction,
  onCongestionEvent,
}) {
  const rootGroupRef = useRef();
  const beaconRef = useRef();
  const leftLegRef = useRef();
  const rightLegRef = useRef();
  const leftArmRef = useRef();
  const rightArmRef = useRef();
  const cartBoxesRef = useRef();

  // Merged 4 cart wheels + instanced carried box geometry (cuts shadow & main draw calls)
  const mergedWheelsGeo = useMemo(() => {
    const base = new THREE.CylinderGeometry(0.1, 0.1, 0.12, 12);
    base.rotateZ(Math.PI / 2);
    const parts = [];
    for (const wx of [-0.44, 0.44]) {
      for (const wz of [-0.48, 0.48]) {
        const g = base.clone();
        g.translate(wx, 0.1, wz);
        parts.push(g);
      }
    }
    base.dispose();
    const merged = mergeGeometries(parts, false);
    parts.forEach((g) => g.dispose());
    return merged;
  }, []);

  const cartBoxGeo = useMemo(() => new THREE.BoxGeometry(0.3, 0.2, 0.38), []);
  const cartBoxMat = useMemo(
    () => new THREE.MeshStandardMaterial({ map: textures.boxTexture, roughness: 0.85, metalness: 0.04 }),
    [textures.boxTexture]
  );

  useEffect(() => {
    return () => {
      mergedWheelsGeo?.dispose();
      cartBoxGeo.dispose();
      cartBoxMat.dispose();
    };
  }, [mergedWheelsGeo, cartBoxGeo, cartBoxMat]);

  useLayoutEffect(() => {
    const mesh = cartBoxesRef.current;
    if (!mesh) return;
    const count = Math.min(carriedBoxCount, 8);
    const dummy = new THREE.Object3D();
    for (let idx = 0; idx < count; idx++) {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      dummy.position.set((col - 0.5) * 0.34, 0.1 + row * 0.22, (row % 2 - 0.5) * 0.1);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      mesh.setMatrixAt(idx, dummy.matrix);
    }
    mesh.count = count;
    mesh.instanceMatrix.needsUpdate = true;
  }, [carriedBoxCount]);

  // Internal state machine variables (refs prevent 60fps React re-renders)
  const segmentIdxRef = useRef(0);
  const waypointIdxRef = useRef(0);
  const progressRef = useRef(0);
  const stateRef = useRef('DRIVING'); // 'DRIVING' | 'PICKING' | 'YIELDING'
  const pauseTimerRef = useRef(0);
  const yieldingTimerRef = useRef(0);
  const angleRef = useRef(0);
  const [isYieldingBadge, setIsYieldingBadge] = useState(false);

  useEffect(() => {
    segmentIdxRef.current = currentSegmentIdx;
    waypointIdxRef.current = 0;
    progressRef.current = 0;
    stateRef.current = 'DRIVING';
  }, [currentSegmentIdx]);

  useFrame(({ clock }, delta) => {
    const simSpeed = speedRef?.current ?? 1;
    if (beaconRef.current) {
      beaconRef.current.rotation.y += delta * (stateRef.current === 'YIELDING' ? 16 : 6);
    }

    if (!isPlaying || !segments || segments.length === 0) return;

    const currentSeg = segments[segmentIdxRef.current];
    if (!currentSeg || !currentSeg.path || currentSeg.path.length === 0) return;

    // 1. YIELDING (CONGESTION) STATE
    if (stateRef.current === 'YIELDING') {
      yieldingTimerRef.current -= delta * simSpeed;
      // Stance remains stationary
      if (leftLegRef.current) leftLegRef.current.rotation.x = 0;
      if (rightLegRef.current) rightLegRef.current.rotation.x = 0;
      if (leftArmRef.current) leftArmRef.current.rotation.x = 0;
      if (rightArmRef.current) rightArmRef.current.rotation.x = 0;

      if (yieldingTimerRef.current <= 0) {
        // Congestion wait finished; resume driving
        stateRef.current = 'DRIVING';
        setIsYieldingBadge(false);
      }
      return;
    }

    // 2. PICKING PAUSE STATE
    if (stateRef.current === 'PICKING') {
      pauseTimerRef.current -= delta * simSpeed;
      if (leftLegRef.current) leftLegRef.current.rotation.x = 0;
      if (rightLegRef.current) rightLegRef.current.rotation.x = 0;

      if (pauseTimerRef.current <= 0) {
        onPickAction(workerId);
        const nextIdx = segmentIdxRef.current + 1;
        if (nextIdx < segments.length) {
          segmentIdxRef.current = nextIdx;
          waypointIdxRef.current = 0;
          progressRef.current = 0;
          stateRef.current = 'DRIVING';
          onSegmentComplete(workerId, nextIdx);
        }
      }
      return;
    }

    // 3. DRIVING STATE & CONGESTION DETECTION
    const path = currentSeg.path;
    const wpIdx = waypointIdxRef.current;

    // Check segment arrival
    if (wpIdx >= path.length - 1) {
      if (currentSeg.isDock) {
        stateRef.current = 'DOCK_IDLE';
        onTripComplete(workerId);
      } else {
        stateRef.current = 'PICKING';
        pauseTimerRef.current = Math.max(0.12, 0.65 / Math.min(simSpeed, 8));
      }
      return;
    }

    const currentWp = path[wpIdx];
    const nextWp = path[wpIdx + 1];

    // CONGESTION CHECK: Check if any higher priority worker is within 1.2 grid units
    if (otherPickersRef && otherPickersRef.current) {
      const otherPositions = otherPickersRef.current;
      for (const [otherId, otherPos] of Object.entries(otherPositions)) {
        if (parseInt(otherId, 10) < workerId && otherPos) {
          const dx = nextWp.x - otherPos.gx;
          const dy = nextWp.y - otherPos.gy;
          const gridDist = Math.sqrt(dx * dx + dy * dy);
          if (gridDist < 1.25) {
            // Enter YIELDING state for 1.2s
            stateRef.current = 'YIELDING';
            yieldingTimerRef.current = Math.max(0.2, 1.2 / Math.min(simSpeed, 4));
            setIsYieldingBadge(true);
            onCongestionEvent(workerId);
            return;
          }
        }
      }
    }

    // Normal driving interpolation
    const p0 = gridToWorld(currentWp.x, currentWp.y, 0);
    const p1 = gridToWorld(nextWp.x, nextWp.y, 0);
    const edgeDist = CELL_SIZE;
    const stepSpeed = PICKER_SPEED * simSpeed;
    const progressInc = (stepSpeed * delta) / edgeDist;

    progressRef.current += progressInc;

    if (progressRef.current >= 1.0) {
      progressRef.current = 0;
      waypointIdxRef.current += 1;
    }

    const t = Math.min(1.0, Math.max(0.0, progressRef.current));
    const posX = p0[0] + (p1[0] - p0[0]) * t;
    const posZ = p0[2] + (p1[2] - p0[2]) * t;

    const dx = p1[0] - p0[0];
    const dz = p1[2] - p0[2];
    if (Math.abs(dx) > 0.001 || Math.abs(dz) > 0.001) {
      angleRef.current = Math.atan2(dx, dz);
    }

    // Mutate position and rotation directly (Zero React state overhead)
    if (rootGroupRef.current) {
      rootGroupRef.current.position.set(posX, 0, posZ);
      rootGroupRef.current.rotation.y = THREE.MathUtils.lerp(
        rootGroupRef.current.rotation.y,
        angleRef.current,
        0.25
      );
    }

    // Report grid position to shared ref for neighbor congestion detection
    if (otherPickersRef && otherPickersRef.current) {
      otherPickersRef.current[workerId] = {
        gx: currentWp.x + (nextWp.x - currentWp.x) * t,
        gy: currentWp.y + (nextWp.y - currentWp.y) * t,
        world: [posX, 0, posZ],
      };
    }

    // Articulate human arms and legs smoothly during walking
    const walkCycle = Math.sin(clock.elapsedTime * 9 * Math.min(simSpeed, 3));
    if (leftLegRef.current) leftLegRef.current.rotation.x = walkCycle * 0.55;
    if (rightLegRef.current) rightLegRef.current.rotation.x = -walkCycle * 0.55;
    if (leftArmRef.current) leftArmRef.current.rotation.x = -walkCycle * 0.45;
    if (rightArmRef.current) rightArmRef.current.rotation.x = walkCycle * 0.45;

    if (isFpvActive && fpvStateRef && rootGroupRef.current) {
      const yaw = rootGroupRef.current.rotation.y;
      const fwdX = Math.sin(yaw);
      const fwdZ = Math.cos(yaw);
      fpvStateRef.current = {
        workerId,
        position: [posX, 0, posZ],
        eyePosition: [posX + fwdX * 0.2, 1.56, posZ + fwdZ * 0.2],
        yaw,
        forward: [fwdX, 0, fwdZ],
        lookAhead: [posX + fwdX * 2.5, 1.4, posZ + fwdZ * 2.5],
        isWalking: true,
        isPicking: false,
        walkPhase: clock.elapsedTime * 9,
      };
    }
  });

  return (
    <group ref={rootGroupRef} position={gridToWorld(DOCK_COORD.x, DOCK_COORD.y, 0)} raycast={() => null}>
      {/* Floating Congestion Yielding Badge */}
      {isYieldingBadge && (
        <Html position={[0, 2.4, 0]} center distanceFactor={14} zIndexRange={[10, 1]}>
          <div className="bg-amber-500 text-slate-950 font-black px-2 py-0.5 rounded text-[10px] tracking-wide shadow-xl uppercase animate-bounce whitespace-nowrap">
            ⚠️ AISLE CONGESTION - YIELDING
          </div>
        </Html>
      )}

      {/* 1. INDUSTRIAL AGV PICKING CART (Pushed in front of worker) */}
      <group position={[0, 0, 0.4]}>
        {/* Cart Base Chassis (shadow caster) */}
        <mesh position={[0, 0.22, 0]} castShadow receiveShadow>
          <boxGeometry args={[0.95, 0.22, 1.25]} />
          <meshStandardMaterial color="#0284c7" metalness={0.72} roughness={0.28} />
        </mesh>

        {/* Merged 4 Wheels (1 draw call, no shadow cast) */}
        {mergedWheelsGeo && (
          <mesh geometry={mergedWheelsGeo}>
            <meshStandardMaterial color="#0f172a" roughness={0.78} metalness={0.18} />
          </mesh>
        )}

        {/* Upright Handlebar & Tablet Screen */}
        <mesh position={[0, 0.72, -0.55]}>
          <boxGeometry args={[0.75, 0.85, 0.06]} />
          <meshStandardMaterial color="#334155" metalness={0.82} roughness={0.32} />
        </mesh>
        <mesh position={[0, 1.1, -0.52]}>
          <boxGeometry args={[0.38, 0.24, 0.04]} />
          <meshStandardMaterial color="#38bdf8" emissive="#38bdf8" emissiveIntensity={0.8} roughness={0.2} metalness={0.1} />
        </mesh>

        {/* Flashing Amber / Worker Color Safety Beacon */}
        <group position={[0, 1.3, -0.55]} ref={beaconRef}>
          <mesh>
            <cylinderGeometry args={[0.07, 0.07, 0.15, 12]} />
            <meshStandardMaterial
              color={isYieldingBadge ? '#f59e0b' : vestColor}
              emissive={isYieldingBadge ? '#f59e0b' : vestColor}
              emissiveIntensity={isYieldingBadge ? 2.5 : 1.2}
              roughness={0.25}
              metalness={0.2}
            />
          </mesh>
        </group>

        {/* Instanced Stacked Corrugated Cardboard Boxes on Cart (1 draw call, no shadow cast) */}
        <group position={[0, 0.44, 0.15]}>
          <instancedMesh
            ref={cartBoxesRef}
            args={[cartBoxGeo, cartBoxMat, 8]}
            visible={carriedBoxCount > 0}
            frustumCulled={false}
          />
        </group>
      </group>

      {/* 2. ARTICULATED HUMAN WORKER (Behind Cart) */}
      <group position={[0, 0, -0.5]}>
        {/* Left Leg */}
        <group ref={leftLegRef} position={[-0.15, 0.55, 0]}>
          <mesh position={[0, -0.28, 0]}>
            <cylinderGeometry args={[0.08, 0.08, 0.56, 12]} />
            <meshStandardMaterial color="#1e293b" roughness={0.78} metalness={0.06} />
          </mesh>
        </group>

        {/* Right Leg */}
        <group ref={rightLegRef} position={[0.15, 0.55, 0]}>
          <mesh position={[0, -0.28, 0]}>
            <cylinderGeometry args={[0.08, 0.08, 0.56, 12]} />
            <meshStandardMaterial color="#1e293b" roughness={0.78} metalness={0.06} />
          </mesh>
        </group>

        {/* Torso with High-Vis Safety Vest (shadow caster) */}
        <mesh position={[0, 0.98, 0]} castShadow receiveShadow>
          <boxGeometry args={[0.44, 0.58, 0.28]} />
          <meshStandardMaterial color={vestColor} roughness={0.52} metalness={0.08} />
        </mesh>
        {/* Reflective silver vest stripe */}
        <mesh position={[0, 1.0, 0.15]}>
          <planeGeometry args={[0.4, 0.09]} />
          <meshStandardMaterial color="#e2e8f0" roughness={0.25} metalness={0.85} />
        </mesh>

        {/* Left Arm */}
        <group ref={leftArmRef} position={[-0.26, 1.15, 0]}>
          <mesh position={[0, -0.22, 0]}>
            <cylinderGeometry args={[0.06, 0.06, 0.44, 10]} />
            <meshStandardMaterial color="#1e293b" roughness={0.76} metalness={0.05} />
          </mesh>
        </group>

        {/* Right Arm */}
        <group ref={rightArmRef} position={[0.26, 1.15, 0]}>
          <mesh position={[0, -0.22, 0]}>
            <cylinderGeometry args={[0.06, 0.06, 0.44, 10]} />
            <meshStandardMaterial color="#1e293b" roughness={0.76} metalness={0.05} />
          </mesh>
        </group>

        {/* Head & White Safety Hard Hat */}
        <mesh position={[0, 1.45, 0]}>
          <sphereGeometry args={[0.14, 16, 16]} />
          <meshStandardMaterial color="#fcd34d" roughness={0.65} metalness={0.02} />
        </mesh>
        <mesh position={[0, 1.54, 0]}>
          <cylinderGeometry args={[0.19, 0.18, 0.1, 16]} />
          <meshStandardMaterial color="#ffffff" metalness={0.25} roughness={0.28} />
        </mesh>
      </group>
    </group>
  );
}

// Analytical rack bay AABBs & perimeter bounds for instant zero-raycast TPV collision pullback
const RACK_BAY_AABBS = [
  [2, 3],
  [6, 7],
  [10, 11],
  [14, 15],
  [18, 19],
].map(([c0, c1]) => {
  const minX = (c0 - GRID_W / 2 + 0.5) * CELL_SIZE - 0.85;
  const maxX = (c1 - GRID_W / 2 + 0.5) * CELL_SIZE + 0.85;
  const minZ = (3 - GRID_H / 2 + 0.5) * CELL_SIZE - 0.85;
  const maxZ = (12 - GRID_H / 2 + 0.5) * CELL_SIZE + 0.85;
  return { minX, maxX, minZ, maxZ, maxY: 2.4 };
});

const SHELL_BOUNDS = {
  minX: (-0.8 - GRID_W / 2 + 0.5) * CELL_SIZE + 0.55,
  maxX: (22.8 - GRID_W / 2 + 0.5) * CELL_SIZE - 0.55,
  minZ: (-0.8 - GRID_H / 2 + 0.5) * CELL_SIZE + 0.55,
  maxZ: (14.5 - GRID_H / 2 + 0.5) * CELL_SIZE - 0.55,
  maxY: 4.95,
};

function pointHitsObstacle(x, y, z) {
  if (
    x < SHELL_BOUNDS.minX ||
    x > SHELL_BOUNDS.maxX ||
    z < SHELL_BOUNDS.minZ ||
    z > SHELL_BOUNDS.maxZ ||
    y > SHELL_BOUNDS.maxY ||
    y < 0.25
  ) {
    return true;
  }
  if (y <= 2.4) {
    for (let i = 0; i < RACK_BAY_AABBS.length; i++) {
      const b = RACK_BAY_AABBS[i];
      if (x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * FollowerCameraRig
 * Smoothly follows the active worker in either FPV (eye level with outstretched arms + cart)
 * or TPV (2.5m behind, 2.4m above with analytical rack/wall/roof collision pullback).
 * Supports bounded mouse-drag freelook that springs cleanly back to 0 on release.
 */
function FollowerCameraRig({ viewMode, fpvStateRef, freelookRef }) {
  const initializedRef = useRef(false);
  const posSmoothRef = useRef(new THREE.Vector3());
  const quatTargetRef = useRef(new THREE.Quaternion());
  const lookMatrixRef = useRef(new THREE.Matrix4());
  const camTargetVecRef = useRef(new THREE.Vector3());
  const lookTargetVecRef = useRef(new THREE.Vector3());
  const upVecRef = useRef(new THREE.Vector3(0, 1, 0));

  useFrame(({ camera }, rawDelta) => {
    const delta = Math.min(rawDelta, 0.1);
    const state = fpvStateRef.current;
    if (!state) return;

    // Exponentially spring freelook offsets back to 0 when mouse button is released
    const fl = freelookRef.current;
    if (!fl.dragging) {
      const springDecay = Math.exp(-8 * delta);
      fl.yaw *= springDecay;
      fl.pitch *= springDecay;
      if (Math.abs(fl.yaw) < 0.0005) fl.yaw = 0;
      if (Math.abs(fl.pitch) < 0.0005) fl.pitch = 0;
    }

    const baseYaw = state.yaw ?? 0;
    const [px, , pz] = state.position || [0, 0, 0];

    const desiredPos = camTargetVecRef.current;
    const desiredLook = lookTargetVecRef.current;

    if (viewMode === 'FPV') {
      const [ex, ey, ez] = state.eyePosition || [px, 1.56, pz];
      const bob = state.isWalking ? Math.sin(state.walkPhase || 0) * 0.015 : 0;
      desiredPos.set(ex, ey + bob, ez);

      // Compute look direction from path look-ahead blended with freelook yaw/pitch
      const [lx, ly, lz] = state.lookAhead || [
        ex + Math.sin(baseYaw) * 2.5,
        1.08,
        ez + Math.cos(baseYaw) * 2.5,
      ];
      const pathYaw = Math.atan2(lx - ex, lz - ez);
      const basePitch = Math.atan2(ly - ey, Math.hypot(lx - ex, lz - ez));
      const totalYaw = pathYaw + fl.yaw;
      const totalPitch = THREE.MathUtils.clamp(
        basePitch + fl.pitch,
        THREE.MathUtils.degToRad(-45),
        THREE.MathUtils.degToRad(65)
      );

      const cosP = Math.cos(totalPitch);
      desiredLook.set(
        desiredPos.x + Math.sin(totalYaw) * cosP * 2.5,
        desiredPos.y + Math.sin(totalPitch) * 2.5,
        desiredPos.z + Math.cos(totalYaw) * cosP * 2.5
      );
    } else {
      // TPV chase camera: 2.5m behind and 2.4m above worker, looking slightly ahead
      const chaseYaw = baseYaw + fl.yaw;
      const chaseDist = 2.5;
      const chaseHeight = THREE.MathUtils.clamp(2.4 - fl.pitch * 1.4, 1.25, 3.6);

      const pivotX = px;
      const pivotY = 1.4;
      const pivotZ = pz;

      const idealX = px - Math.sin(chaseYaw) * chaseDist;
      const idealY = chaseHeight;
      const idealZ = pz - Math.cos(chaseYaw) * chaseDist;

      // Analytical pullback if rack, wall, or roof intersects chase ray
      let safeT = 1.0;
      const samples = 24;
      for (let s = 1; s <= samples; s++) {
        const t = s / samples;
        const sx = pivotX + (idealX - pivotX) * t;
        const sy = pivotY + (idealY - pivotY) * t;
        const sz = pivotZ + (idealZ - pivotZ) * t;
        if (pointHitsObstacle(sx, sy, sz)) {
          safeT = Math.max(0.28, (s - 1) / samples);
          break;
        }
      }

      desiredPos.set(
        pivotX + (idealX - pivotX) * safeT,
        pivotY + (idealY - pivotY) * safeT,
        pivotZ + (idealZ - pivotZ) * safeT
      );

      desiredLook.set(
        px + Math.sin(chaseYaw) * 1.6,
        1.25 + fl.pitch * 1.2,
        pz + Math.cos(chaseYaw) * 1.6
      );
    }

    if (!initializedRef.current) {
      posSmoothRef.current.copy(desiredPos);
      camera.position.copy(desiredPos);
      lookMatrixRef.current.lookAt(desiredPos, desiredLook, upVecRef.current);
      camera.quaternion.setFromRotationMatrix(lookMatrixRef.current);
      initializedRef.current = true;
      return;
    }

    // Lock FPV position directly onto eyePosition once settled (zero trailing lag into shoulders
    // even at 2x speed), while still smoothing TPV <-> FPV view switches and TPV chase motion.
    const camDist = posSmoothRef.current.distanceTo(desiredPos);
    const posAlpha =
      viewMode === 'FPV' && camDist < 0.55 ? 1.0 : 1 - Math.exp(-10 * delta);
    const rotAlpha = 1 - Math.exp(-(viewMode === 'FPV' ? 14 : 8) * delta);

    posSmoothRef.current.lerp(desiredPos, posAlpha);
    camera.position.copy(posSmoothRef.current);

    lookMatrixRef.current.lookAt(camera.position, desiredLook, upVecRef.current);
    quatTargetRef.current.setFromRotationMatrix(lookMatrixRef.current);
    camera.quaternion.slerp(quatTargetRef.current, rotAlpha);
  }, 0);

  return null;
}

// ==========================================
// 9. MAIN APPLICATION COMPONENT
// ==========================================
export default function App() {
  const [products, setProducts] = useState([]);
  const [orders, setOrders] = useState([]);
  const [dataLoaded, setDataLoaded] = useState(false);
  const [errorMsg, setErrorMsg] = useState(null);

  const [baselineLayout, setBaselineLayout] = useState({});
  const [customLayout, setCustomLayout] = useState({});
  const [activeLayoutView, setActiveLayoutView] = useState('CUSTOM');

  // Stretch Goals Configuration
  const [batchSize, setBatchSize] = useState(3);
  const [fleetSize, setFleetSize] = useState(1); // Phase 2 starts at 1 Picker; user can test 2 or 3
  const [selectedFpvWorkerId, setSelectedFpvWorkerId] = useState(0);
  const activeFpvWorkerId = selectedFpvWorkerId < fleetSize ? selectedFpvWorkerId : 0;
  const [viewMode, setViewMode] = useState('FPV'); // 'FPV' (default) | 'TPV'
  const [isPlaying, setIsPlaying] = useState(true);
  const [isFastForward, setIsFastForward] = useState(false);

  // Speed ref (1x base, 2x while ArrowRight held) & camera refs (zero useFrame React state)
  const showLocomotionDebug = useMemo(
    () => typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('debug') === '1',
    []
  );
  const speedRef = useRef(1);
  const debugSpeedDomRef = useRef(null);
  const debugIkDomRef = useRef(null);
  const [locomotionDebug, setLocomotionDebug] = useState({
    workerId: 0,
    state: 'SPEED_UP',
    clipName: 'Walk_Loop',
    history: ['SPEED_UP'],
  });
  const handleLocomotionStateChange = useCallback(
    ({ workerId, state, clipName }) => {
      if (!showLocomotionDebug) return;
      setLocomotionDebug((prev) => ({
        workerId,
        state,
        clipName,
        history:
          prev.workerId !== workerId
            ? [state]
            : prev.history[prev.history.length - 1] === state
            ? prev.history
            : [...prev.history.slice(-5), state],
      }));
    },
    [showLocomotionDebug]
  );
  const fpvStateRef = useRef({
    workerId: 0,
    position: gridToWorld(DOCK_COORD.x, DOCK_COORD.y, 0),
    eyePosition: gridToWorld(DOCK_COORD.x, DOCK_COORD.y, 1.56),
    yaw: 0,
    forward: [0, 0, 1],
    lookAhead: gridToWorld(DOCK_COORD.x, DOCK_COORD.y + 1, 1.08),
    isWalking: false,
    isPicking: false,
    walkPhase: 0,
    groundSpeed: 0,
    ikWeight: 1,
  });

  useEffect(() => {
    if (!showLocomotionDebug) return undefined;
    const timer = window.setInterval(() => {
      const s = fpvStateRef.current;
      if (debugSpeedDomRef.current) {
        debugSpeedDomRef.current.textContent = `${(s.groundSpeed || 0).toFixed(2)} m/s`;
      }
      if (debugIkDomRef.current) {
        debugIkDomRef.current.textContent = `IK ${(s.ikWeight ?? 1).toFixed(2)}`;
      }
    }, 32);
    return () => window.clearInterval(timer);
  }, [showLocomotionDebug]);
  const freelookRef = useRef({
    dragging: false,
    lastX: 0,
    lastY: 0,
    yaw: 0,
    pitch: 0,
  });

  // UI State
  const [selectedSlotId, setSelectedSlotId] = useState(null);
  const [hoveredSlotId, setHoveredSlotId] = useState(null);
  const [miniMapExpanded, setMiniMapExpanded] = useState(false);
  const [swapFeedback, setSwapFeedback] = useState(null);
  const [leftPanelOpen, setLeftPanelOpen] = useState(false); // Collapsed by default per Q6
  const [rightPanelOpen, setRightPanelOpen] = useState(true);
  const [highGraphics, setHighGraphics] = useState(false);

  // Clear freelook drag immediately whenever mini-map opens
  useEffect(() => {
    if (miniMapExpanded) {
      freelookRef.current.dragging = false;
    }
  }, [miniMapExpanded]);

  useEffect(() => {
    const cancelSimReady = scheduleSimReadyAssetPreload();
    const cancelWorker = scheduleWorkerAssetPreload();
    return () => {
      cancelSimReady?.();
      cancelWorker?.();
    };
  }, []);

  // Global keyboard shortcuts: ArrowRight hold (2x speed), V (FPV<->TPV), 1/2/3 (avatar switch)
  useEffect(() => {
    const isInputFocused = (target) => {
      if (!target) return false;
      const tag = target.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
    };

    const resetTransientInputs = () => {
      speedRef.current = 1;
      setIsFastForward(false);
      freelookRef.current.dragging = false;
    };

    const onKeyDown = (e) => {
      if (isInputFocused(e.target)) return;

      if (e.code === 'ArrowRight') {
        e.preventDefault();
        if (!e.repeat) {
          speedRef.current = 2;
          setIsFastForward(true);
        }
        return;
      }

      if (!e.repeat && e.code === 'KeyV') {
        e.preventDefault();
        setViewMode((prev) => (prev === 'FPV' ? 'TPV' : 'FPV'));
        return;
      }

      if (!e.repeat && e.code === 'KeyM') {
        e.preventDefault();
        setMiniMapExpanded((prev) => !prev);
        return;
      }

      if (!e.repeat && e.code === 'Escape') {
        if (selectedSlotId !== null) {
          e.preventDefault();
          setSelectedSlotId(null);
        } else if (miniMapExpanded) {
          e.preventDefault();
          setMiniMapExpanded(false);
        }
        return;
      }

      if (!e.repeat && fleetSize > 1) {
        if (e.code === 'Digit1') setSelectedFpvWorkerId(0);
        else if (e.code === 'Digit2' && fleetSize >= 2) setSelectedFpvWorkerId(1);
        else if (e.code === 'Digit3' && fleetSize >= 3) setSelectedFpvWorkerId(2);
      }
    };

    const onKeyUp = (e) => {
      if (e.code === 'ArrowRight') {
        speedRef.current = 1;
        setIsFastForward(false);
      }
    };

    const onVisibilityChange = () => {
      if (document.hidden) resetTransientInputs();
    };

    const onPointerRelease = () => {
      freelookRef.current.dragging = false;
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', resetTransientInputs);
    window.addEventListener('pointerup', onPointerRelease);
    window.addEventListener('pointercancel', onPointerRelease);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', resetTransientInputs);
      window.removeEventListener('pointerup', onPointerRelease);
      window.removeEventListener('pointercancel', onPointerRelease);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [fleetSize, miniMapExpanded, selectedSlotId]);

  // Shared Procedural Textures (Memoized once)
  const textures = useProceduralTextures();

  // Multi-Picker Fleet State
  // Picker 0 = Emerald (#10b981), Picker 1 = Cyan (#06b6d4), Picker 2 = Amber (#f59e0b)
  const workerConfigs = useMemo(
    () => [
      { id: 0, vestColor: '#10b981', ribbonColor: '#10b981', label: 'Picker 1 (Emerald)' },
      { id: 1, vestColor: '#06b6d4', ribbonColor: '#06b6d4', label: 'Picker 2 (Cyan)' },
      { id: 2, vestColor: '#f59e0b', ribbonColor: '#f59e0b', label: 'Picker 3 (Amber)' },
    ],
    []
  );

  const [pickerStates, setPickerStates] = useState({
    0: { batchStart: 0, segIdx: 0, carriedBoxes: 0, activeStop: null },
    1: { batchStart: 3, segIdx: 0, carriedBoxes: 0, activeStop: null },
    2: { batchStart: 6, segIdx: 0, carriedBoxes: 0, activeStop: null },
  });

  // Shared ref holding live coordinates for congestion checks
  const otherPickersRef = useRef({});

  // Telemetry: Congestion counter
  const [congestionStats, setCongestionStats] = useState({
    eventsCount: 0,
    totalDelaySec: 0,
  });

  // Live cumulative counters
  const [liveStats, setLiveStats] = useState({
    tripsCompleted: 0,
    ordersProcessed: 0,
    distanceWalkedM: 0,
  });

  const slotsWithDistances = useMemo(() => {
    return WAREHOUSE_SLOTS.map((slot) => {
      const dist = getCachedDistance(DOCK_COORD, { x: slot.pickX, y: slot.pickY });
      return { ...slot, dockDistance: dist };
    });
  }, []);

  useEffect(() => {
    fetch('/orders.json')
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`);
        return res.json();
      })
      .then((data) => {
        const prods = data.products || [];
        const ords = data.orders || [];
        setProducts(prods);
        setOrders(ords);

        const sortedSlots = [...slotsWithDistances].sort((a, b) => a.dockDistance - b.dockDistance);
        const baseMap = {};
        const custMap = {};

        sortedSlots.forEach((slot, idx) => {
          if (idx < prods.length) {
            baseMap[slot.slotId] = prods[idx];
            custMap[slot.slotId] = prods[idx];
          }
        });

        setBaselineLayout(baseMap);
        setCustomLayout(custMap);
        setDataLoaded(true);
      })
      .catch((err) => {
        console.error('Failed to load orders.json:', err);
        setErrorMsg('Failed to load orders.json from public directory.');
      });
  }, [slotsWithDistances]);

  const baselineProdToSlot = useMemo(() => {
    const map = new Map();
    for (const [slotId, prod] of Object.entries(baselineLayout)) {
      if (prod) map.set(prod.stock_code, parseInt(slotId, 10));
    }
    return map;
  }, [baselineLayout]);

  const customProdToSlot = useMemo(() => {
    const map = new Map();
    for (const [slotId, prod] of Object.entries(customLayout)) {
      if (prod) map.set(prod.stock_code, parseInt(slotId, 10));
    }
    return map;
  }, [customLayout]);

  // Instant Full-Month Benchmark across all 1,367 orders (Under 30ms)
  const monthlyBenchmark = useMemo(() => {
    if (!dataLoaded || orders.length === 0) return null;

    const baselineSingle = calculateFullMonthMetrics(
      orders,
      baselineProdToSlot,
      slotsWithDistances,
      1,
      getCachedDistance
    );

    const customSingle = calculateFullMonthMetrics(
      orders,
      customProdToSlot,
      slotsWithDistances,
      1,
      getCachedDistance
    );

    const benchmarkBatchSize = batchSize > 1 ? batchSize : 3;
    const customBatched = calculateFullMonthMetrics(
      orders,
      customProdToSlot,
      slotsWithDistances,
      benchmarkBatchSize,
      getCachedDistance
    );

    const distSavedVsCustomSingle = customSingle.distanceM - customBatched.distanceM;
    const distSavedVsCustomSinglePct = ((distSavedVsCustomSingle / customSingle.distanceM) * 100).toFixed(1);
    const timeSavedVsCustomSingleHours = (customSingle.timeSec - customBatched.timeSec) / 3600;

    return {
      baselineSingle,
      customSingle,
      customBatched,
      benchmarkBatchSize,
      distSavedVsCustomSingleKm: (distSavedVsCustomSingle / 1000).toFixed(1),
      distSavedVsCustomSinglePct,
      timeSavedVsCustomSingleHours: timeSavedVsCustomSingleHours.toFixed(1),
    };
  }, [dataLoaded, orders, baselineProdToSlot, customProdToSlot, slotsWithDistances, batchSize]);

  // Pure trip builder taking an explicit layout snapshot so active workers never teleport on swap/layout change
  const buildTripSnapshot = useCallback(
    (startIdx, prodToSlotMap, bSize, orderList) => {
      if (!orderList || orderList.length === 0 || !prodToSlotMap) {
        return { segments: [], stops: [], fullWaypoints: [] };
      }

      const batchOrders = orderList.slice(startIdx, Math.min(startIdx + bSize, orderList.length));
      const uniqueSlotMap = new Map();

      for (const ord of batchOrders) {
        for (const line of ord.lines) {
          const sId = prodToSlotMap.get(line.stock_code);
          if (sId !== undefined) {
            const slot = slotsWithDistances.find((s) => s.slotId === sId);
            if (slot) {
              if (!uniqueSlotMap.has(sId)) {
                uniqueSlotMap.set(sId, {
                  ...slot,
                  items: [{ stock_code: line.stock_code, description: line.description, quantity: line.quantity }],
                  totalUnits: line.quantity,
                  orderIds: [ord.order_id],
                });
              } else {
                const existing = uniqueSlotMap.get(sId);
                existing.items.push({ stock_code: line.stock_code, description: line.description, quantity: line.quantity });
                existing.totalUnits += line.quantity;
                if (!existing.orderIds.includes(ord.order_id)) existing.orderIds.push(ord.order_id);
              }
            }
          }
        }
      }

      const rawStops = Array.from(uniqueSlotMap.values());
      const orderedStops =
        bSize > 1 ? solveNearestNeighborTSP(DOCK_COORD, rawStops, getCachedDistance) : rawStops;
      const stopsWithNum = orderedStops.map((s, idx) => ({ ...s, stopNumber: idx + 1 }));

      const segments = [];
      let startP = DOCK_COORD;

      for (let i = 0; i < stopsWithNum.length; i++) {
        const stop = stopsWithNum[i];
        const endP = { x: stop.pickX, y: stop.pickY };
        const path = findAStarPath(startP, endP);

        segments.push({
          segmentIndex: i,
          start: startP,
          end: endP,
          path,
          targetSlot: stop,
          items: stop.items,
          totalUnits: stop.totalUnits,
          isDock: false,
          stopNumber: i + 1,
        });

        startP = endP;
      }

      const returnPath = findAStarPath(startP, DOCK_COORD);
      segments.push({
        segmentIndex: stopsWithNum.length,
        start: startP,
        end: DOCK_COORD,
        path: returnPath,
        targetSlot: null,
        items: [],
        totalUnits: 0,
        isDock: true,
        stopNumber: null,
      });

      const fullWaypoints = [];
      segments.forEach((seg, sIdx) => {
        if (seg.path && seg.path.length > 0) {
          if (sIdx === 0) fullWaypoints.push(...seg.path);
          else fullWaypoints.push(...seg.path.slice(1));
        }
      });

      return { segments, stops: stopsWithNum, fullWaypoints };
    },
    [slotsWithDistances]
  );

  // Snapshotted trips currently executed by active fleet workers (updated per-worker only on trip completion or explicit reset)
  const [fleetTrips, setFleetTrips] = useState({});
  const fleetTripsRef = useRef({});
  const batchStartsRef = useRef({ 0: 0, 1: 3, 2: 6 });
  const latestSnapshotParamsRef = useRef({
    orders: [],
    batchSize: 3,
    fleetSize: 1,
    activeLayoutView: 'CUSTOM',
    baselineProdToSlot: new Map(),
    customProdToSlot: new Map(),
  });

  useEffect(() => {
    fleetTripsRef.current = fleetTrips;
  }, [fleetTrips]);

  useEffect(() => {
    latestSnapshotParamsRef.current = {
      orders,
      batchSize,
      fleetSize,
      activeLayoutView,
      baselineProdToSlot,
      customProdToSlot,
    };
  }, [orders, batchSize, fleetSize, activeLayoutView, baselineProdToSlot, customProdToSlot]);

  // Seed initial snapshotted trips once orders & baseline/custom maps load
  useEffect(() => {
    if (!dataLoaded || orders.length === 0) return;
    if (Object.keys(fleetTripsRef.current).length > 0) return;
    const activeMap = activeLayoutView === 'BASELINE' ? baselineProdToSlot : customProdToSlot;
    const seeded = {};
    for (let i = 0; i < fleetSize; i++) {
      const startIdx = (i * batchSize) % orders.length;
      batchStartsRef.current[i] = startIdx;
      seeded[i] = buildTripSnapshot(startIdx, activeMap, batchSize, orders);
    }
    fleetTripsRef.current = seeded;
    setFleetTrips(seeded);
  }, [dataLoaded, orders, fleetSize, batchSize, activeLayoutView, baselineProdToSlot, customProdToSlot, buildTripSnapshot]);

  // Congestion event handler
  const handleCongestionEvent = useCallback((_wId) => {
    setCongestionStats((prev) => ({
      eventsCount: prev.eventsCount + 1,
      totalDelaySec: prev.totalDelaySec + 1.2,
    }));
  }, []);

  // Segment progression handler
  const handleSegmentComplete = useCallback((wId, nextSegIdx) => {
    setPickerStates((prev) => ({
      ...prev,
      [wId]: { ...prev[wId], segIdx: nextSegIdx },
    }));
  }, []);

  // Pick item handler
  const handlePickAction = useCallback((wId) => {
    setPickerStates((prev) => ({
      ...prev,
      [wId]: { ...prev[wId], carriedBoxes: (prev[wId]?.carriedBoxes || 0) + 1 },
    }));
  }, []);

  // Trip complete handler: snapshots latest layout ONLY for this worker's next trip (no teleporting)
  const handleTripComplete = useCallback(
    (wId) => {
      const snap = latestSnapshotParamsRef.current;
      const curOrders = snap.orders;
      const curBatchSize = snap.batchSize;
      const curFleetSize = snap.fleetSize;
      const trip = fleetTripsRef.current[wId];

      let dist = 0;
      if (trip && trip.segments) {
        trip.segments.forEach((seg) => {
          dist += Math.max(0, seg.path.length - 1) * CELL_SIZE;
        });
      }

      setLiveStats((prev) => ({
        tripsCompleted: prev.tripsCompleted + 1,
        ordersProcessed: prev.ordersProcessed + curBatchSize,
        distanceWalkedM: prev.distanceWalkedM + dist,
      }));

      const prevStart = batchStartsRef.current[wId] ?? wId * curBatchSize;
      const nextStart = curOrders.length > 0 ? (prevStart + curFleetSize * curBatchSize) % curOrders.length : 0;
      batchStartsRef.current[wId] = nextStart;

      const latestProdMap =
        snap.activeLayoutView === 'BASELINE' ? snap.baselineProdToSlot : snap.customProdToSlot;
      const nextTrip = buildTripSnapshot(nextStart, latestProdMap, curBatchSize, curOrders);

      setPickerStates((prev) => ({
        ...prev,
        [wId]: { batchStart: nextStart, segIdx: 0, carriedBoxes: 0 },
      }));
      setFleetTrips((prev) => {
        const updated = { ...prev, [wId]: nextTrip };
        fleetTripsRef.current = updated;
        return updated;
      });
    },
    [buildTripSnapshot]
  );

  const resetSimulation = useCallback(
    (nextFleetSize = fleetSize, nextBatchSize = batchSize) => {
      const snap = latestSnapshotParamsRef.current;
      const curOrders = snap.orders;
      const activeMap =
        snap.activeLayoutView === 'BASELINE' ? snap.baselineProdToSlot : snap.customProdToSlot;

      const s0 = 0;
      const s1 = curOrders.length > 0 ? nextBatchSize % curOrders.length : nextBatchSize;
      const s2 = curOrders.length > 0 ? (nextBatchSize * 2) % curOrders.length : nextBatchSize * 2;
      batchStartsRef.current = { 0: s0, 1: s1, 2: s2 };

      setPickerStates({
        0: { batchStart: s0, segIdx: 0, carriedBoxes: 0 },
        1: { batchStart: s1, segIdx: 0, carriedBoxes: 0 },
        2: { batchStart: s2, segIdx: 0, carriedBoxes: 0 },
      });

      const rebuilt = {};
      if (curOrders.length > 0) {
        for (let i = 0; i < nextFleetSize; i++) {
          rebuilt[i] = buildTripSnapshot(batchStartsRef.current[i], activeMap, nextBatchSize, curOrders);
        }
      }
      fleetTripsRef.current = rebuilt;
      setFleetTrips(rebuilt);
      setLiveStats({ tripsCompleted: 0, ordersProcessed: 0, distanceWalkedM: 0 });
      setCongestionStats({ eventsCount: 0, totalDelaySec: 0 });
    },
    [fleetSize, batchSize, buildTripSnapshot]
  );

  // Slot swap handler wired to 2D SlottingMiniMap: updates 3D racks & benchmark immediately,
  // while active workers finish their current snapshotted trip cleanly without teleporting
  const handleSlotSelect = useCallback(
    (slotId) => {
      if (activeLayoutView !== 'CUSTOM') {
        setSwapFeedback({ type: 'warning', text: 'Switch to Custom Layout view to swap slots!' });
        setTimeout(() => setSwapFeedback(null), 3000);
        return;
      }

      if (selectedSlotId === null) {
        setSelectedSlotId(slotId);
      } else if (selectedSlotId === slotId) {
        setSelectedSlotId(null);
      } else {
        setCustomLayout((prev) => {
          const updated = { ...prev };
          const prodA = updated[selectedSlotId];
          const prodB = updated[slotId];
          updated[selectedSlotId] = prodB;
          updated[slotId] = prodA;
          return updated;
        });

        const prodA = customLayout[selectedSlotId];
        const prodB = customLayout[slotId];
        setSwapFeedback({
          type: 'success',
          text: `Swapped Slot #${selectedSlotId} (${prodA?.stock_code || 'Empty'}) with Slot #${slotId} (${prodB?.stock_code || 'Empty'})! Active trips finish before switching.`,
        });
        setSelectedSlotId(null);
        setTimeout(() => setSwapFeedback(null), 3500);
      }
    },
    [activeLayoutView, selectedSlotId, customLayout]
  );

  const handleResetToBaseline = useCallback(() => {
    setCustomLayout({ ...baselineLayout });
    setSelectedSlotId(null);
    setSwapFeedback({ type: 'info', text: 'Reset custom layout to Optimal Baseline (applies on next trip)!' });
    setTimeout(() => setSwapFeedback(null), 3000);
  }, [baselineLayout]);

  const handleRandomizeLayout = useCallback(() => {
    const slotKeys = Object.keys(customLayout);
    const prodValues = Object.values(customLayout);
    for (let i = prodValues.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [prodValues[i], prodValues[j]] = [prodValues[j], prodValues[i]];
    }
    const randomized = {};
    slotKeys.forEach((key, idx) => {
      randomized[key] = prodValues[idx];
    });
    setCustomLayout(randomized);
    setSelectedSlotId(null);
    setSwapFeedback({ type: 'info', text: 'Randomized rack layout (applies on each worker next trip)!' });
    setTimeout(() => setSwapFeedback(null), 3000);
  }, [customLayout]);

  const handleInvertLayout = useCallback(() => {
    const sortedSlots = [...slotsWithDistances].sort((a, b) => b.dockDistance - a.dockDistance);
    const inverted = {};
    sortedSlots.forEach((slot, idx) => {
      if (idx < products.length) {
        inverted[slot.slotId] = products[idx];
      }
    });
    setCustomLayout(inverted);
    setSelectedSlotId(null);
    setSwapFeedback({ type: 'warning', text: 'Inverted layout (applies on each worker next trip)!' });
    setTimeout(() => setSwapFeedback(null), 3000);
  }, [slotsWithDistances, products]);

  const handleCanvasPointerDown = useCallback(
    (e) => {
      if (e.button !== 0 || miniMapExpanded) return;
      freelookRef.current.dragging = true;
      freelookRef.current.lastX = e.clientX;
      freelookRef.current.lastY = e.clientY;
    },
    [miniMapExpanded]
  );

  const handleCanvasPointerMove = useCallback(
    (e) => {
      if (miniMapExpanded) {
        freelookRef.current.dragging = false;
        return;
      }
      const fl = freelookRef.current;
      if (!fl.dragging) return;
      const dx = e.clientX - fl.lastX;
      const dy = e.clientY - fl.lastY;
      fl.lastX = e.clientX;
      fl.lastY = e.clientY;
      const maxYaw = THREE.MathUtils.degToRad(viewMode === 'TPV' ? 180 : 60);
      const minPitch = THREE.MathUtils.degToRad(viewMode === 'TPV' ? -35 : -45);
      const maxPitch = THREE.MathUtils.degToRad(viewMode === 'TPV' ? 35 : 65);
      fl.yaw = THREE.MathUtils.clamp(fl.yaw - dx * 0.006, -maxYaw, maxYaw);
      fl.pitch = THREE.MathUtils.clamp(fl.pitch - dy * 0.0045, minPitch, maxPitch);
    },
    [viewMode, miniMapExpanded]
  );

  const handleCanvasPointerRelease = useCallback(() => {
    freelookRef.current.dragging = false;
  }, []);

  const activeLayoutMap = activeLayoutView === 'BASELINE' ? baselineLayout : customLayout;

  if (errorMsg) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-slate-950 text-white p-6">
        <div className="bg-red-950/80 border border-red-500 p-6 rounded-xl max-w-lg text-center">
          <h2 className="text-xl font-bold text-red-400">Data Loading Error</h2>
          <p className="mt-2 text-sm text-red-200">{errorMsg}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="relative w-screen h-screen overflow-hidden bg-[#050508] select-none">
      {/* ====================================================
          1. 3D CANVAS SCENE: FIRST / THIRD PERSON WAREHOUSE
      ==================================================== */}
      <div
        className="relative z-0 w-full h-full touch-none cursor-grab active:cursor-grabbing"
        onPointerDown={handleCanvasPointerDown}
        onPointerMove={handleCanvasPointerMove}
        onPointerUp={handleCanvasPointerRelease}
        onPointerLeave={handleCanvasPointerRelease}
        onPointerCancel={handleCanvasPointerRelease}
      >
        <Canvas
          dpr={[1, 1.25]}
          shadows={highGraphics ? 'soft' : 'basic'}
          gl={{
            antialias: true,
            toneMapping: THREE.ACESFilmicToneMapping,
            toneMappingExposure: 1.05,
          }}
          camera={{ position: [0, 1.56, -11], fov: 65, near: 0.08, far: 140 }}
          className="w-full h-full"
        >
          {/* Black Void Scene Atmosphere & Fog */}
          <color attach="background" args={['#050508']} />
          <fog attach="fog" args={['#050508', 50, 125]} />

          {/* HDRI IBL, Key/Fill Directional Lighting & Toggleable N8AO + Bloom */}
          <WarehouseLightingAndPost highGraphics={highGraphics} />

          {/* Industrial Architectural Shell, PBR Concrete Floor & High-Bay LEDs */}
          <WarehouseShell
            GRID_W={GRID_W}
            GRID_H={GRID_H}
            CELL_SIZE={CELL_SIZE}
            DOCK_COORD={DOCK_COORD}
            gridToWorld={gridToWorld}
          />

          {/* Instanced Perimeter Staging Pallets, Crates, Safety Barriers & Roll-Up Dock Doors */}
          <WarehouseProps
            GRID_W={GRID_W}
            GRID_H={GRID_H}
            CELL_SIZE={CELL_SIZE}
            DOCK_COORD={DOCK_COORD}
            gridToWorld={gridToWorld}
          />

          {/* Upgraded Packing & Dispatch Dock */}
          <UpgradedPackingDock textures={textures} />

          {/* 100 Instanced SimReady Storage Racks, Pallets, Boxes, Crates & Velocity LEDs */}
          <InstancedWarehouseRacks
            slots={slotsWithDistances}
            activeLayoutMap={activeLayoutMap}
            selectedSlotId={selectedSlotId}
            gridToWorld={gridToWorld}
            getVelocityLEDColor={getVelocityLEDColor}
            activeBatchStops={fleetTrips[activeFpvWorkerId]?.stops || EMPTY_BATCH_STOPS}
            highGraphics={highGraphics}
          />

          {/* Numbered Floating Badges for active worker's batch */}
          {fleetTrips[activeFpvWorkerId] && (
            <BatchTargetMarkers
              stops={fleetTrips[activeFpvWorkerId].stops}
              currentSegmentIdx={pickerStates[activeFpvWorkerId]?.segIdx || 0}
            />
          )}

          {/* Color-Coded Continuous Floor Path Ribbons for Each Active Picker */}
          {Array.from({ length: fleetSize }).map((_, i) => {
            const trip = fleetTrips[i];
            if (!trip || !trip.fullWaypoints) return null;
            return (
              <PickerPathRibbon
                key={i}
                waypoints={trip.fullWaypoints}
                color={workerConfigs[i].ribbonColor}
              />
            );
          })}

          {/* Quaternius CC0 Animated Pickers (Male/Female alternation) + Procedural Fallback */}
          {Array.from({ length: fleetSize }).map((_, i) => {
            const trip = fleetTrips[i];
            const isFpv = i === activeFpvWorkerId;
            const fallbackNode = (
              <ArticulatedPickerUnit
                workerId={i}
                vestColor={workerConfigs[i].vestColor}
                segments={trip?.segments || []}
                currentSegmentIdx={pickerStates[i]?.segIdx || 0}
                isPlaying={isPlaying}
                speedRef={speedRef}
                carriedBoxCount={pickerStates[i]?.carriedBoxes || 0}
                textures={textures}
                otherPickersRef={otherPickersRef}
                fpvStateRef={fpvStateRef}
                isFpvActive={isFpv}
                onSegmentComplete={handleSegmentComplete}
                onTripComplete={handleTripComplete}
                onPickAction={handlePickAction}
                onCongestionEvent={handleCongestionEvent}
              />
            );

            return (
              <QuaterniusWorker
                key={i}
                workerId={i}
                variant={i % 2 === 0 ? 'male' : 'female'}
                vestColor={workerConfigs[i].vestColor}
                segments={trip?.segments || []}
                currentSegmentIdx={pickerStates[i]?.segIdx || 0}
                isPlaying={isPlaying}
                speedRef={speedRef}
                carriedBoxCount={pickerStates[i]?.carriedBoxes || 0}
                textures={textures}
                otherPickersRef={otherPickersRef}
                fpvStateRef={fpvStateRef}
                isFpvActive={isFpv}
                viewMode={viewMode}
                pickerSpeed={PICKER_SPEED}
                gridToWorld={gridToWorld}
                dockCoord={DOCK_COORD}
                cellSize={CELL_SIZE}
                onSegmentComplete={handleSegmentComplete}
                onTripComplete={handleTripComplete}
                onPickAction={handlePickAction}
                onCongestionEvent={handleCongestionEvent}
                onLocomotionStateChange={handleLocomotionStateChange}
                fallback={fallbackNode}
              />
            );
          })}

          <FollowerCameraRig
            viewMode={viewMode}
            fpvStateRef={fpvStateRef}
            freelookRef={freelookRef}
          />
        </Canvas>
      </div>

      {/* ====================================================
          2. TOAST NOTIFICATION
      ==================================================== */}
      {swapFeedback && (
        <div className="absolute top-16 left-1/2 -translate-x-1/2 z-30 pointer-events-none transition-all">
          <div
            className={`px-4 py-2 rounded-xl text-xs font-semibold shadow-2xl border ${
              swapFeedback.type === 'success'
                ? 'bg-emerald-950/90 border-emerald-500 text-emerald-200'
                : swapFeedback.type === 'warning'
                ? 'bg-amber-950/90 border-amber-500 text-amber-200'
                : 'bg-indigo-950/90 border-indigo-500 text-indigo-200'
            }`}
          >
            {swapFeedback.text}
          </div>
        </div>
      )}

      {/* ====================================================
          3. TOP FLOATING HUD BAR (COMPACT & SLEEK)
      ==================================================== */}
      <header className="absolute top-3 left-4 right-4 flex items-center justify-between gap-2 pointer-events-none z-20">
        {/* Title & Mode */}
        <div className="flex items-center gap-2 bg-slate-900/95 px-3.5 py-1.5 rounded-xl border border-slate-700/60 shadow-xl pointer-events-auto">
          <div className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse" />
          <span className="text-xs font-black tracking-wide text-white">NEXAI TWIN</span>
          <div className="h-4 w-px bg-slate-700 mx-1" />
          <button
            type="button"
            aria-pressed={activeLayoutView === 'CUSTOM'}
            onClick={() => setActiveLayoutView((v) => (v === 'BASELINE' ? 'CUSTOM' : 'BASELINE'))}
            className={`px-2 py-0.5 rounded text-[10px] font-bold transition flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
              activeLayoutView === 'BASELINE'
                ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
                : 'bg-purple-500/20 text-purple-300 border border-purple-500/40'
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                activeLayoutView === 'BASELINE' ? 'bg-sky-400' : 'bg-purple-400'
              }`}
            />
            {activeLayoutView === 'BASELINE' ? 'Baseline View' : 'Player Custom'}
          </button>
        </div>

        {/* Fleet Size Selector (Stretch Goal) */}
        <div className="flex items-center gap-1 bg-slate-900/95 p-1 rounded-xl border border-slate-700/60 shadow-xl pointer-events-auto">
          <span className="text-[10px] font-semibold text-slate-400 px-1">Fleet:</span>
          {[1, 2, 3].map((num) => (
            <button
              key={num}
              type="button"
              aria-pressed={fleetSize === num}
              onClick={() => {
                setFleetSize(num);
                resetSimulation(num, batchSize);
              }}
              className={`px-2 py-0.5 rounded text-[10px] font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 ${
                fleetSize === num ? 'bg-emerald-600 text-white shadow' : 'text-slate-400 hover:text-white'
              }`}
            >
              {`${num} ${num === 1 ? 'Picker' : 'Pickers'}`}
            </button>
          ))}
        </div>

        {/* Batch Size Selector */}
        <div className="flex items-center gap-1 bg-slate-900/95 p-1 rounded-xl border border-slate-700/60 shadow-xl pointer-events-auto">
          <span className="text-[10px] font-semibold text-slate-400 px-1">Batch:</span>
          {[
            { size: 1, label: '1x' },
            { size: 3, label: '3x TSP' },
            { size: 5, label: '5x Mega' },
          ].map(({ size, label }) => (
            <button
              key={size}
              type="button"
              aria-pressed={batchSize === size}
              onClick={() => {
                setBatchSize(size);
                resetSimulation(fleetSize, size);
              }}
              className={`px-2 py-0.5 rounded text-[10px] font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                batchSize === size ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Play/Pause, FPV/TPV (V) Toggle, Hold-ArrowRight 2x Pill & Graphics Toggle */}
        <div className="flex items-center gap-1.5 pointer-events-auto flex-wrap justify-end">
          {/* Play/Pause & 1x/2x Speed Indicator */}
          <div className="flex items-center gap-1.5 bg-slate-900/95 p-1 rounded-xl border border-slate-700/60 shadow-xl">
            <button
              type="button"
              aria-pressed={isPlaying}
              aria-label={isPlaying ? 'Pause simulation' : 'Play simulation'}
              onClick={() => setIsPlaying(!isPlaying)}
              className={`px-2 py-0.5 rounded text-[10px] font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                isPlaying ? 'bg-amber-600/90 text-white' : 'bg-emerald-600/90 text-white'
              }`}
            >
              {isPlaying ? '⏸' : '▶'}
            </button>
            <span
              className={`px-2 py-0.5 rounded text-[10px] font-bold transition select-none ${
                isFastForward
                  ? 'bg-amber-500 text-slate-950 shadow animate-pulse'
                  : 'bg-slate-800/80 text-slate-300'
              }`}
            >
              {isFastForward ? '2x ⏩' : '1x (Hold → for 2x)'}
            </span>
          </div>

          {/* View Mode Toggle: FPV / TPV (V) */}
          <button
            type="button"
            aria-pressed={viewMode === 'TPV'}
            onClick={() => setViewMode((v) => (v === 'FPV' ? 'TPV' : 'FPV'))}
            className={`px-2.5 py-1 rounded-xl text-[10px] font-bold border shadow-xl transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
              viewMode === 'FPV'
                ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/50 hover:bg-emerald-500/30'
                : 'bg-indigo-500/20 text-indigo-300 border-indigo-500/50 hover:bg-indigo-500/30'
            }`}
          >
            {`View: ${viewMode} (V)`}
          </button>

          {/* Avatar Switcher (only shown when fleetSize > 1) */}
          {fleetSize > 1 && (
            <div className="flex items-center gap-1 bg-slate-900/95 p-1 rounded-xl border border-slate-700/60 shadow-xl">
              {Array.from({ length: fleetSize }).map((_, idx) => (
                <button
                  key={idx}
                  type="button"
                  aria-pressed={activeFpvWorkerId === idx}
                  onClick={() => setSelectedFpvWorkerId(idx)}
                  className={`px-2 py-0.5 rounded text-[10px] font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                    activeFpvWorkerId === idx
                      ? 'bg-sky-600 text-white shadow'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  {`Worker ${idx + 1}`}
                </button>
              ))}
            </div>
          )}

          <button
            type="button"
            aria-pressed={highGraphics}
            onClick={() => setHighGraphics((prev) => !prev)}
            className={`px-2.5 py-1 rounded-xl text-[10px] font-bold border shadow-xl transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-950 ${
              highGraphics
                ? 'bg-sky-500/20 text-sky-300 border-sky-500/50 hover:bg-sky-500/30'
                : 'bg-slate-900/90 text-slate-300 border-slate-700/60 hover:text-white'
            }`}
          >
            {`Graphics: ${highGraphics ? 'High' : 'Performance'}`}
          </button>
        </div>
      </header>

      {/* ====================================================
          4. LEFT COLLAPSIBLE PANEL (SLOTTING & CONTROLS - COLLAPSED BY DEFAULT)
      ==================================================== */}
      <div className="absolute top-16 left-4 z-20 pointer-events-none">
        {leftPanelOpen ? (
          <aside className="w-72 bg-slate-900/95 p-3.5 rounded-2xl border border-slate-700/60 shadow-2xl pointer-events-auto space-y-3">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2">
              <span className="text-xs font-bold text-slate-200 uppercase tracking-wide flex items-center gap-1.5">
                <span>⚙️</span> Controls & Presets
              </span>
              <button
                type="button"
                aria-label="Collapse controls panel"
                onClick={() => setLeftPanelOpen(false)}
                className="text-slate-400 hover:text-white text-xs px-1.5 py-0.5 rounded hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
              >
                ✕
              </button>
            </div>

            {/* Freelook & Shortcut Hints */}
            <div className="p-2 rounded-xl text-[11px] bg-slate-950/70 border border-slate-800 text-slate-300 space-y-1">
              <div>Drag canvas: Freelook (auto-centers)</div>
              <div>
                Hold <kbd className="px-1 bg-slate-800 rounded text-amber-300">→</kbd>: 2x speed •{' '}
                <kbd className="px-1 bg-slate-800 rounded text-sky-300">V</kbd>: FPV/TPV
              </div>
            </div>

            {/* Layout Presets */}
            <div className="space-y-1">
              <div className="text-[10px] font-semibold text-slate-400 uppercase">Layout Presets</div>
              <div className="grid grid-cols-3 gap-1">
                <button
                  type="button"
                  onClick={handleResetToBaseline}
                  className="py-1 text-[10px] font-bold rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                >
                  Optimal
                </button>
                <button
                  type="button"
                  onClick={handleRandomizeLayout}
                  className="py-1 text-[10px] font-bold rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                >
                  Randomize
                </button>
                <button
                  type="button"
                  onClick={handleInvertLayout}
                  className="py-1 text-[10px] font-bold rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                >
                  Invert
                </button>
              </div>
            </div>

            {/* Velocity Heatmap Legend */}
            <div className="pt-1 border-t border-slate-800">
              <div className="text-[9px] font-semibold text-slate-400 mb-1 uppercase">
                Pick Velocity LED Badges
              </div>
              <div className="flex justify-between text-[9px] text-slate-300">
                <span className="flex items-center gap-1">
                  <span className="w-2 h-2 rounded-sm bg-[#ef4444]" /> Top 35 (Red)
                </span>
                <span className="flex items-center gap-1">
                  <span className="w-2 h-2 rounded-sm bg-[#f59e0b]" /> 36-60 (Amber)
                </span>
                <span className="flex items-center gap-1">
                  <span className="w-2 h-2 rounded-sm bg-[#10b981]" /> 61-100 (Grn)
                </span>
              </div>
            </div>
          </aside>
        ) : (
          <button
            type="button"
            onClick={() => setLeftPanelOpen(true)}
            className="bg-slate-900/95 px-3 py-1.5 rounded-xl border border-slate-700/60 text-xs font-bold text-slate-300 shadow-xl pointer-events-auto hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          >
            ⚙️ Controls
          </button>
        )}
      </div>

      {/* ====================================================
          5. RIGHT COLLAPSIBLE PANEL (TELEMETRY & INSTANT BENCHMARK)
      ==================================================== */}
      <div className="absolute top-16 right-4 z-20 pointer-events-none">
        {rightPanelOpen ? (
          <aside className="w-84 bg-slate-900/95 p-3.5 rounded-2xl border border-slate-700/60 shadow-2xl pointer-events-auto space-y-3">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2">
              <span className="text-xs font-bold text-slate-200 uppercase tracking-wide flex items-center gap-1.5">
                <span>⚡</span> Full Month Benchmark (1,367 Orders)
              </span>
              <button
                type="button"
                aria-label="Collapse telemetry panel"
                onClick={() => setRightPanelOpen(false)}
                className="text-slate-400 hover:text-white text-xs px-1.5 py-0.5 rounded hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
              >
                ✕
              </button>
            </div>

            {/* 3-Tier Monthly Benchmark Summary */}
            {monthlyBenchmark && (
              <div className="space-y-1.5 text-xs">
                <div className="bg-slate-950/70 p-2 rounded-lg border border-sky-500/20 flex justify-between items-center">
                  <div>
                    <div className="text-[10px] text-sky-400 font-bold">1. Baseline (Single)</div>
                    <div className="text-[11px] text-slate-300">
                      {monthlyBenchmark.baselineSingle.distanceKm} km • {monthlyBenchmark.baselineSingle.timeHours} hrs
                    </div>
                  </div>
                  <span className="text-[10px] text-slate-500">Ref</span>
                </div>

                <div className="bg-slate-950/70 p-2 rounded-lg border border-purple-500/20 flex justify-between items-center">
                  <div>
                    <div className="text-[10px] text-purple-400 font-bold">2. Custom (Single)</div>
                    <div className="text-[11px] text-slate-300">
                      {monthlyBenchmark.customSingle.distanceKm} km • {monthlyBenchmark.customSingle.timeHours} hrs
                    </div>
                  </div>
                  <span className="text-[10px] text-purple-300 font-semibold">Active</span>
                </div>

                <div className="bg-indigo-950/60 p-2 rounded-lg border border-indigo-500/40 ring-1 ring-indigo-500/30 flex justify-between items-center">
                  <div>
                    <div className="text-[10px] text-emerald-400 font-bold">
                      {`3. Custom (${monthlyBenchmark.benchmarkBatchSize}x Batch + TSP)`}
                    </div>
                    <div className="text-[11px] font-extrabold text-white">
                      {monthlyBenchmark.customBatched.distanceKm} km • {monthlyBenchmark.customBatched.timeHours} hrs
                    </div>
                  </div>
                  <span className="text-[10px] font-bold bg-emerald-500/20 text-emerald-300 px-1.5 py-0.5 rounded">
                    {`-${monthlyBenchmark.distSavedVsCustomSinglePct}%`}
                  </span>
                </div>

                <div className="p-2 bg-gradient-to-r from-emerald-950/80 to-indigo-950/80 border border-emerald-500/40 rounded-lg text-center text-[11px] text-emerald-300 font-semibold">
                  {`Saves ${monthlyBenchmark.distSavedVsCustomSingleKm} km & ${monthlyBenchmark.timeSavedVsCustomSingleHours} labor hrs/mo!`}
                </div>
              </div>
            )}

            {/* Aisle Congestion & Fleet Telemetry Card */}
            <div className="space-y-2 pt-2 border-t border-slate-800">
              <div className="flex justify-between items-center text-xs">
                <span className="font-bold text-slate-300 flex items-center gap-1.5">
                  <span>🚦</span> Aisle Congestion Monitor
                </span>
                <span
                  className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                    congestionStats.eventsCount > 0 ? 'bg-amber-500/20 text-amber-300' : 'bg-slate-800 text-slate-400'
                  }`}
                >
                  {`${congestionStats.eventsCount} Events`}
                </span>
              </div>

              {/* Live Session Counters */}
              <div className="grid grid-cols-2 gap-1.5 text-center text-xs">
                <div className="bg-slate-950/60 p-1.5 rounded-lg border border-slate-800">
                  <div className="text-[9px] text-slate-400">Live Orders Picked</div>
                  <div className="font-mono text-emerald-400 font-bold">
                    {liveStats.ordersProcessed}
                  </div>
                </div>
                <div className="bg-slate-950/60 p-1.5 rounded-lg border border-slate-800">
                  <div className="text-[9px] text-slate-400">Live Dist Walked</div>
                  <div className="font-mono text-sky-400 font-bold">
                    {`${liveStats.distanceWalkedM.toFixed(0)}m`}
                  </div>
                </div>
              </div>

              {/* Congestion Metrics */}
              <div className="grid grid-cols-2 gap-1.5 text-center text-xs">
                <div className="bg-slate-950/60 p-1.5 rounded-lg border border-slate-800">
                  <div className="text-[9px] text-slate-400">Total Yield Delays</div>
                  <div className="font-mono text-amber-400 font-bold">
                    {`${congestionStats.totalDelaySec.toFixed(1)}s`}
                  </div>
                </div>
                <div className="bg-slate-950/60 p-1.5 rounded-lg border border-slate-800">
                  <div className="text-[9px] text-slate-400">Active Fleet</div>
                  <div className="font-mono text-white font-bold">{`${fleetSize} Workers`}</div>
                </div>
              </div>

              {/* Multi-Picker Live Status List */}
              <div className="space-y-1 pt-1">
                {Array.from({ length: fleetSize }).map((_, i) => {
                  const state = pickerStates[i];
                  const trip = fleetTrips[i];
                  const currentSeg = trip?.segments?.[state?.segIdx || 0];

                  return (
                    <div
                      key={i}
                      className="bg-slate-950/70 p-1.5 rounded-lg border border-slate-800 text-[10px] flex justify-between items-center"
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-full" style={{ backgroundColor: workerConfigs[i].vestColor }} />
                        <span className="font-bold text-slate-200">{`Worker ${i + 1}`}</span>
                      </div>
                      <span className="text-slate-400">
                        {currentSeg && !currentSeg.isDock
                          ? `Stop ${currentSeg.stopNumber} / ${trip?.stops?.length || 0}`
                          : 'Returning to Dock'}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          </aside>
        ) : (
          <button
            type="button"
            onClick={() => setRightPanelOpen(true)}
            className="bg-slate-900/95 px-3 py-1.5 rounded-xl border border-slate-700/60 text-xs font-bold text-slate-300 shadow-xl pointer-events-auto hover:text-white"
          >
            ⚡ Telemetry
          </button>
        )}
      </div>

      {/* ====================================================
          6. PHASE 5: 2D SLOTTING MINI-MAP (BOTTOM-LEFT)
      ==================================================== */}
      {dataLoaded && (
        <SlottingMiniMap
          gridW={GRID_W}
          gridH={GRID_H}
          dockCoord={DOCK_COORD}
          slots={slotsWithDistances}
          activeLayoutMap={activeLayoutMap}
          activeLayoutView={activeLayoutView}
          selectedSlotId={selectedSlotId}
          hoveredSlotId={hoveredSlotId}
          isExpanded={miniMapExpanded}
          onToggleExpand={() => setMiniMapExpanded((prev) => !prev)}
          onSlotClick={handleSlotSelect}
          onSlotHover={setHoveredSlotId}
          onCancelSelection={() => setSelectedSlotId(null)}
          fleetSize={fleetSize}
          activeWorkerId={activeFpvWorkerId}
          viewMode={viewMode}
          workerConfigs={workerConfigs}
          fleetTripsRef={fleetTripsRef}
          otherPickersRef={otherPickersRef}
          fpvStateRef={fpvStateRef}
          freelookRef={freelookRef}
          overlayHz={18}
        />
      )}

      {/* ====================================================
          7. COMPACT LOCOMOTION DEBUG LABEL (GATED BEHIND ?debug=1)
      ==================================================== */}
      {showLocomotionDebug && (
        <div
          data-testid="locomotion-debug"
          className="absolute bottom-3 left-1/2 -translate-x-1/2 z-20 pointer-events-none bg-slate-950/92 px-3 py-2 rounded-xl border border-slate-700/60 shadow-2xl text-[10px] font-mono text-slate-200 max-w-md"
        >
          <div className="flex items-center gap-2">
            <span className="text-slate-400 uppercase font-sans font-bold tracking-wider">
              {`W${locomotionDebug.workerId + 1}`}
            </span>
            <span
              data-testid="locomotion-state"
              className={`px-1.5 py-0.5 rounded font-bold ${
                locomotionDebug.state === 'PLACE'
                  ? 'bg-emerald-500/25 text-emerald-300 border border-emerald-500/40'
                  : locomotionDebug.state === 'TURN_TO_SHELF' || locomotionDebug.state === 'TURN_BACK'
                  ? 'bg-amber-500/25 text-amber-300 border border-amber-500/40'
                  : locomotionDebug.state === 'SLOW_DOWN' || locomotionDebug.state === 'SPEED_UP'
                  ? 'bg-sky-500/25 text-sky-300 border border-sky-500/40'
                  : 'bg-slate-800 text-slate-100 border border-slate-700'
              }`}
            >
              {locomotionDebug.state}
            </span>
            <span data-testid="locomotion-clip" className="text-indigo-300 font-semibold">
              {locomotionDebug.clipName}
            </span>
            <span className="text-slate-600">•</span>
            <span ref={debugSpeedDomRef} data-testid="locomotion-speed" className="text-cyan-300">
              0.00 m/s
            </span>
            <span className="text-slate-600">•</span>
            <span ref={debugIkDomRef} data-testid="locomotion-ik" className="text-fuchsia-300">
              IK 1.00
            </span>
          </div>
          <div
            data-testid="locomotion-trail"
            className="mt-1 text-[9px] text-slate-400 truncate"
          >
            {locomotionDebug.history.join(' → ')}
          </div>
        </div>
      )}
    </div>
  );
}
