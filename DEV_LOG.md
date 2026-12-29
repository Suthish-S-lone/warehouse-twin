# Engineering & Development Log: NexAI Warehouse Twin

**Project:** NexAI Warehouse Twin (Hackathon Problem Statement 4.2)  
**Author:** Suthish E (Solo Developer)  
**Repository:** [https://github.com/Suthish-S-lone/warehouse-twin](https://github.com/Suthish-S-lone/warehouse-twin)

---

## 1. Chronological Engineering Milestones

### 1.1 Rust-Accelerated Data Pipeline ([`data-pipeline/process_orders.py`](./data-pipeline/process_orders.py))
* **Challenge:** Ingest the 525,461-row, 45.6 MB UCI `online_retail_II.xlsx` workbook without sluggish Python parsing overhead.
* **Solution:** Integrated `python-calamine` (with `openpyxl` fallback), filtered to December 2009 (`45,228` rows), stripped cancelled invoices (`C*`), non-positive quantities/prices, and non-product service SKUs (`POST`, `DOT`, `M`, `D`, `BANK CHARGES`, gift vouchers, samples, tests), and isolated the **Top 100 SKUs** across **1,367 chronological picking trips (9,543 order lines)**.
* **Output:** Normalized `3d-frontend/public/orders.json` (`1,874,332` bytes / `1.788 MB`), keeping client startup lightweight.

### 1.2 Strict 4-Way Manhattan A\* Pathfinding & Nearest-Neighbor TSP ([`3d-frontend/src/App.jsx`](./3d-frontend/src/App.jsx))
* **Grid Geometry:** `22 × 16` discrete cells scaled visually by `CELL_SIZE = 2.2 m` (`48.4 m × 35.2 m`) with `100` solid rack cells across 5 bays, `10` pick-access lanes (`2.2 m` each across 2-lane corridors), `2` cross-aisles (`Y = 2, 13`), and a central Packing Dock at `(10, 1)`.
* **O(1) Distance Cache (`pathCache`):** Caches pairwise A\* aisle distances between dock and pick nodes so recalculating the entire **1,367-order / 9,543-line** benchmark on layout edits runs interactively in memory.
* **Batch Routing Engine:** Groups `1x`, `3x`, or `5x` sequential orders per trip and computes multi-stop consolidated tours using a **Nearest-Neighbor TSP** solver, reducing monthly travel distance from **278.7 km** (Golden-Zone Baseline 1x) down to **95.3 km** (`-65.8%` at 3x TSP) and **68.0 km** (`-75.6%` at 5x TSP).

### 1.3 Photorealistic Enclosed Warehouse & Optimization Breakthrough (`9.7M → ~356k` Tris, `11.6 → 60.2` FPS)
* **Visual Upgrade:** Replaced low-poly placeholder geometry with an enclosed 4-wall architectural warehouse ([`WarehouseEnvironment.jsx`](./3d-frontend/src/components/WarehouseEnvironment.jsx)), corrugated steel roof deck, steel trusses, emissive High-Bay LEDs, Poly Haven 1K HDRI + concrete PBR maps (`warehouse.hdr`, `concrete_*.jpg`), and decimated SimReady `.glb` racks, pallets, boxes, crates, and dock props ([`SimReadyAssets.jsx`](./3d-frontend/src/components/SimReadyAssets.jsx)).
* **Initial Bottleneck:** Raw `.glb` geometry + per-instance shadow casting + DOM overlays pushed Chrome Intel UHD telemetry to **`~9.7M` triangles/frame**, **`340–421` draw calls**, and **`11.6 FPS` (High) / `34.7 FPS` (Performance)**, while post-upgrade multi-worker TPV showed **`6/120` frames > 33 ms** (`p95 33.2 ms`, `worst 49.7 ms`).
* **Optimization Engineering:**
  1. Decimated all SimReady `.glb` files in [`data-pipeline/fetch_simready_assets.py`](./data-pipeline/fetch_simready_assets.py) via `@gltf-transform` + `meshoptimizer` (`rack.glb`: `44,104 → 1,124` tris; `crate.glb`: `3,542 → 160` tris; total 6 warehouse models strictly inside budgets).
  2. Rendered repeated racks, pallets, and cargo via `THREE.InstancedMesh` with **12-triangle instanced box shadow proxies** (`rackShadowProxyRef`) in Performance mode and `castShadow={false}` on roof, walls, and small cargo.
  3. Removed `<Html>` DOM portals from `BatchTargetMarkers` (previously spawning 13 per-frame DOM transform/compositor portals) and replaced them with a **1-draw-call billboarded `InstancedMesh`** sampling a procedural `512×256` `8×4` numeric canvas atlas via `onBeforeCompile` shader UV offsets.
  4. Merged each worker's hard hat (`shell + rim`) and cart frame (`chassis + 4 wheels + push handles`) via vertex-colored `mergeGeometries`, removed expensive `backdrop-blur-md` overlays over the animated WebGL canvas, capped `<Canvas dpr={[1, 1.25]}>`, and lowered `isYieldingBadge` overlay scaling overhead.
* **Verified Result (Intel UHD Graphics):** Dropped `Fleet 3 · TPV · Closed` across **1,100 traced frames** to **60.2 FPS**, **`16.8 ms` p95**, **`17.0 ms` worst frame**, **`0 / 1,100` frames `> 33 ms`**, **`90` draw calls**, and **`356,434` triangles/frame** (`0` console or network errors).

### 1.4 Quaternius CC0 Workers, 6-State Locomotion & Two-Bone IK ([`QuaterniusWorker.jsx`](./3d-frontend/src/components/QuaterniusWorker.jsx))
* **Asset Conditioning ([`prepare_worker_assets.py`](./data-pipeline/prepare_worker_assets.py)):** Fixed upstream `*_png.png` texture URI bugs, compressed male/female meshes to self-contained 1K WebP `.glb`s (`0.839 MB` / `0.890 MB`), and pruned `UAL1_Standard.glb` to 7 in-place clips (`0.327 MB`) keeping translation tracks solely on `pelvis`.
* **Outfit & Vertex Shader Workwear:** Segmented clothing zones on vertices via skin weights (navy shirt, dark trousers, 1.5 cm boot extrusion, preserved skin on head/forearms/hands) and generated a bound torso-offset `SkinnedMesh` orange hi-vis vest with reflective stripes.
* **6-State Locomotion Machine & Camera Discipline:** Implemented `SPEED_UP → WALK → SLOW_DOWN → TURN_TO_SHELF → PLACE → TURN_BACK` with `0.3 s` clip crossfades, rounded quadratic Bezier path corners, frame-rate independent yaw damping, two-bone arm IK onto the `1.02 m` cart handle (fading cleanly to `0` during shelving `PickUp_Table` / `Interact` animations finished via `AnimationMixer` `'finished'` events), neck-bone `0.001` scaling in `FPV` (default) so arms and cart stay visible without head clipping, and `TPV` camera pullback against racks/walls/roof.
* **Priority Aisle Yielding & Overlap Prevention:** Added both rack/wall envelope checks (`isPoseClearOfRacksAndWalls`) and inter-worker spacing checks (`isPoseClearOfOtherWorkers`) in sidestep choice and lateral easing so forced head-on and 3-way junctions yield cleanly (`< 1 s` max wait in verified tests, `0` rack/wall hits, `0` worker overlaps).

### 1.5 Dual-Layer 2D Slotting Mini-Map & Snapshotted Trip Rollover ([`SlottingMiniMap.jsx`](./3d-frontend/src/components/SlottingMiniMap.jsx))
* Separated the **100-slot interactive grid (`React.memo`)** from a throttled **`~18 Hz` `<canvas>` overlay** (`ResizeObserver`-synced) drawing active worker positions, routes, and FPV/TPV view cone without re-rendering the slot grid.
* Snapshotted `prodToSlot` per worker at trip start (`buildTripSnapshot`) so mid-trip Click-to-Swap edits recalculate the full-month benchmark immediately while active workers finish their current tour without teleporting and pick up the updated slotting on their next dock departure.

---

## 2. Rejected Approaches & Lessons Learned

| Rejected Approach | Cause of Failure | Final Engineering Solution |
| :--- | :--- | :--- |
| **Euclidean Straight-Line Routing** | Cut diagonally through racks and understated walking distance by 35–50%. | Strict 4-way orthogonal A\* pathfinding on blocked rack grid + rounded Bezier corners for motion. |
| **HTML5 Drag-and-Drop / 3D Hitboxes over FPV** | Conflicted with canvas drag/freelook controls and small distant racks in 3D FPV. | Dedicated 2-layer 2D Slotting Mini-Map (`M`) with Click-to-Swap + `Esc` cancellation. |
| **Many Three.js `<Html>` DOM Portals** | Caused per-frame DOM `matrix3d` updates and compositor stalls dropping TPV FPS below 60. | Single `InstancedMesh` shader-atlas billboard plane for numbered batch stop markers. |
| **Root-Motion Translation in Animation Clips** | Desynchronized visual avatar position from A\* grid coordinates and caused foot sliding. | Kept translation tracks only on `pelvis` (`prepare_worker_assets.py`) and tied `Walk_Loop.timeScale` to `groundSpeed`. |
| **Cumulative Post-Mixer Bone Rotations** | `PropertyMixer` compounded manual arm/spine tweaks frame-over-frame when no active track overwrote a bone. | Snapshot pre-override quaternions and `neck_01` scale before `mixer.update(delta)`, restoring before each frame. |
