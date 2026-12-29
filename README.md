# NexAI Warehouse Twin

> Interactive browser-based 3D Warehouse Digital Twin combining real UCI e-commerce order streams, strict aisle-only A\* pathfinding, Nearest-Neighbor TSP batch optimization, and photorealistic SimReady / Quaternius character simulation at 60 FPS.

[![React](https://img.shields.io/badge/React-19.3-61dafb?logo=react)](https://react.dev/)
[![Three.js](https://img.shields.io/badge/Three.js-r186-black?logo=three.js)](https://threejs.org/)
[![React Three Fiber](https://img.shields.io/badge/R3F-v9.8-blue)](https://docs.pmnd.rs/react-three-fiber/)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-v4.3-38bdf8?logo=tailwindcss)](https://tailwindcss.com/)
[![Vite](https://img.shields.io/badge/Vite-8.3-646cff?logo=vite)](https://vite.dev/)
[![Python](https://img.shields.io/badge/Python-3.12+-3776ab?logo=python)](https://python.org/)
[![Dataset: CC BY 4.0](https://img.shields.io/badge/Dataset-CC_BY_4.0-lightgrey.svg)](https://creativecommons.org/licenses/by/4.0/)

---

## Submission & Project Links

- **GitHub Repository:** [https://github.com/Suthish-S-lone/warehouse-twin](https://github.com/Suthish-S-lone/warehouse-twin)
- **Live Deployment:** `https://warehouse-twin.vercel.app` *(Planned Vercel URL — root deployment preconfigured via [`vercel.json`](./vercel.json))*
- **Engineering Log:** [`DEV_LOG.md`](./DEV_LOG.md)
- **Asset & Dataset Licenses:** [`CREDITS.md`](./CREDITS.md)

---

## 1. Core Innovations & Features

1. **Photorealistic Enclosed Warehouse Shell ([`WarehouseEnvironment.jsx`](./3d-frontend/src/components/WarehouseEnvironment.jsx) & [`SimReadyAssets.jsx`](./3d-frontend/src/components/SimReadyAssets.jsx)):**
   - Enclosed 4-wall industrial hall (`48.4 m × 35.2 m` / `1,703.68 m²`) with full corrugated steel roof deck, steel I-beam columns, overhead trusses, emissive High-Bay LED fixtures, dispatch bay doors, and Poly Haven 1K concrete PBR maps (`warehouse.hdr` IBL, ACES Filmic tone mapping, Performance + High Graphics toggle with `N8AO` & `Bloom`).
   - All **100 pallet racks**, euro pallets, cardboard boxes (`box_a`, `box_b`), plywood crates, and dock props are decimated from NVIDIA SimReady `.glb` models and rendered via `THREE.InstancedMesh` with **12-triangle shadow proxies** in Performance mode and per-slot velocity LED bars (**Red** Ranks 1–35, **Amber** Ranks 36–60, **Emerald** Ranks 61–100).
2. **Quaternius CC0 Multi-Worker Fleet & 6-State Locomotion ([`QuaterniusWorker.jsx`](./3d-frontend/src/components/QuaterniusWorker.jsx)):**
   - Supports **1 to 3 pickers** (`SkeletonUtils.clone` with individual `THREE.AnimationMixer` instances, male/female rig variety, vertex skin-weight workwear zones, custom skinned orange high-vis vests with reflective bands, and color-coded hard hats).
   - **6-State Locomotion Machine:** `SPEED_UP → WALK → SLOW_DOWN → TURN_TO_SHELF → PLACE → TURN_BACK` (+ `YIELDING` & `DOCK_IDLE`), using rounded quadratic Bezier aisle corners, frame-rate independent `dampYaw`, analytical two-bone arm IK holding the cart handle, and smooth IK fade (`1 → 0 → 1`) driven by `AnimationMixer` `'finished'` events.
   - **Deterministic Congestion & Priority Yielding:** Lower-ID pickers hold right-of-way while yielding workers sidestep laterally with zero rack/wall or worker-to-worker pass-through (`< 1 s` observed max wait; `< 5 s` SLA).
3. **Switchable FPV & TPV Camera System ([`App.jsx`](./3d-frontend/src/App.jsx)):**
   - **First-Person View (`V`, default):** Positioned at eye height (`1.56 m`) looking down active route segments while scaling only `neck_01` to `0.001` post-mixer so arms, hands, vest, and cart remain cleanly visible without head/helmet occlusion.
   - **Third-Person View (`V`):** Chase camera (`2.5 m` behind, `2.4 m` up) with smooth transition and automatic collision pullback against racks, walls, and roof.
   - Includes damped freelook canvas drag (auto-resets on `pointerup`, `pointerleave`, and `pointercancel`) and **Hold `ArrowRight` (`→`) for `2x` speed** (`1.60 → 3.20 m/s`), automatically returning to `1x` on key release, window blur, or tab switch.
4. **Interactive 2D Slotting Mini-Map (`M`, [`SlottingMiniMap.jsx`](./3d-frontend/src/components/SlottingMiniMap.jsx)):**
   - Two-layer architecture keeping Layer 1 (dock + 100 color-coded SKU slots) memoized and Layer 2 (`<canvas>`) synced via throttled `requestAnimationFrame` (`~18 Hz`) with active A\* paths, live worker dots, and FPV/TPV view cone.
   - Supports expandable modal Click-to-Swap slotting with **zero-teleport trip snapshots** (active workers finish their in-flight trip on their snapshotted layout before adopting swaps on the very next trip).
5. **Strict A\*, Batch TSP & Instant Full-Month Benchmark ([`App.jsx`](./3d-frontend/src/App.jsx)):**
   - 4-way orthogonal A\* grid pathfinding (`22 × 16`, `CELL_SIZE = 2.2 m`) with $O(1)$ pairwise distance cache (`pathCache`), **Nearest-Neighbor TSP** batch routing (`1x`, `3x`, `5x`), and instant in-memory evaluation across all **1,367 orders (9,543 order lines)**.

---

## 2. Architecture & Folder Structure

```mermaid
flowchart LR
    XLSX["online_retail_II.xlsx\n(UCI CC BY 4.0)"] --> PY["data-pipeline/process_orders.py\n(Pandas + Calamine)"]
    PY --> JSON["3d-frontend/public/orders.json\n(100 SKUs, 1,367 Orders)"]
    HF["SimReady GLBs + Poly Haven +\nQuaternius CC0"] --> ASSETS["fetch_simready_assets.py &\nprepare_worker_assets.py"]
    ASSETS --> MODELS["3d-frontend/public/models & textures\n(6.21 MB media assets)"]
    JSON --> BRAIN["App.jsx Simulation Brain\n4-Way A* + O(1) Cache + TSP"]
    MODELS --> SCENE["R3F 3D Scene (60 FPS)\nInstanced Racks + Skinned Workers + LED Shell"]
    BRAIN --> SCENE
    BRAIN --> BENCH["Instant 1,367-Order Benchmark\n& 2-Layer 2D Mini-Map"]
```

```text
nexai-warehouse-twin/
├── README.md
├── DEV_LOG.md
├── CREDITS.md
├── vercel.json                        # Root-to-3d-frontend Vercel Vite build config
├── .gitignore
├── .env.example
├── data-pipeline/
│   ├── process_orders.py              # Filters UCI data -> Top 100 SKUs + 1,367 orders
│   ├── fetch_simready_assets.py       # Fetches & meshoptimizer-decimates SimReady GLBs + HDRI/PBR
│   ├── prepare_worker_assets.py       # Bundles Quaternius Male/Female GLBs + 7 pruned clips
│   └── requirements.txt
└── 3d-frontend/
    ├── package.json                   # React 19.3, Three r186, R3F 9.8, Tailwind v4, Vite 8.3
    ├── vite.config.js
    ├── public/
    │   ├── orders.json                # 1,874,332 B (100 products, 1,367 orders, 9,543 lines)
    │   ├── models/                    # rack, pallet, box_a, box_b, crate, dock_prop + worker/
    │   └── textures/                  # warehouse.hdr + 1K concrete albedo/normal/roughness
    └── src/
        ├── App.jsx                    # A* pathfinding, TSP, benchmark, FPV/TPV rig, HUD
        └── components/
            ├── WarehouseEnvironment.jsx   # Enclosed 4-wall/roof shell, High-Bay LEDs, N8AO/Bloom
            ├── SimReadyAssets.jsx         # Instanced SimReady racks/cargo + 12-tri shadow proxies
            ├── QuaterniusWorker.jsx       # 6-state locomotion, 2-bone IK, yielding, clothing shader
            └── SlottingMiniMap.jsx        # Expandable 2D slot-swap map + 18 Hz canvas overlay
```

---

## 3. Controls & Keyboard Shortcuts

| Input / Shortcut | Action | Notes |
| :--- | :--- | :--- |
| **`V`** or **HUD View Button** | Toggle **FPV** / **TPV** | Default `FPV`; smooth chase transition + TPV collision pullback |
| **`1` / `2` / `3`** | Switch followed worker | Active when Fleet > 1 (hidden in `1 Picker` mode) |
| **Hold `→` (`ArrowRight`)** | **`2x` Playback Speed** | Smooth `1.60 → 3.20 m/s`; resets to `1x` on keyup, blur, or tab switch |
| **`M`** or **Expand Button** | Open **2D Slotting Mini-Map** | Interactive Click-to-Swap over all 100 rack slots; pauses freelook |
| **`Esc`** | Cancel Swap / Close Map | Clears Slot A selection first; closes expanded mini-map on second press |
| **Mouse Drag (Canvas)** | Smooth Freelook | Auto-recenters on `pointerup`, `pointerleave`, or `pointercancel` |
| **`?debug=1` URL Query** | Locomotion Debug HUD | Exposes live state transitions, clip, speed, IK blend, and `window.__qaWorkers` |

---

## 4. Warehouse Specifications & Verified Benchmark Metrics

### Simulation Constants ([`App.jsx`](./3d-frontend/src/App.jsx))
- **Grid & Dimensions:** `22 × 16` cells, `CELL_SIZE = 2.2 m` (`48.4 m × 35.2 m` = `1,703.68 m²`)
- **Storage Racks:** **100 slots** across 5 double-row bays (`X ∈ {2,3, 6,7, 10,11, 14,15, 18,19}`, `Y ∈ [3..12]`), served by `10` pick-access lanes (`2.2 m` each across 2-lane corridors) and `2` cross-aisles (`Y = 2`, `Y = 13`)
- **Packing Dock:** Front center node at `(X = 10, Y = 1)`
- **Speeds & Timing:** Analytical benchmark walking speed `HUMAN_WALK_SPEED = 1.2 m/s`, pick handling time `ITEM_PICK_TIME = 4.0 s`, animated 3D worker speed `1.6 m/s` at `1x` (`3.2 m/s` at `2x`)

### Full-Month Benchmark (1,367 Orders / 9,543 Pick Lines)

| Configuration | Total Walking Distance | Total Labor Time | Avg Pick Time / Order | Distance Change vs. Baseline (1x) | Savings vs. Baseline (1x) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Inverted / Worst-Case (1x)** | 331.3 km (331,272 m) | 87.3 hrs | 229.9 s | $+18.8\%$ | $-12.2$ hrs |
| **Sequential-Bay Original (1x)** | 291.3 km (291,302 m) | 78.0 hrs | 205.5 s | $+4.5\%$ | $-2.9$ hrs |
| **Golden-Zone Baseline (1x Single Pick)** | **278.7 km** (278,736 m) | **75.1 hrs** | **197.8 s** | **Reference** | **Ref** |
| **Baseline + 3x Batch Nearest-Neighbor TSP** | **95.3 km** (95,269 m) | **32.7 hrs** | **86.0 s** | **$-65.8\%$** | **183.5 km & 42.5 hrs/mo** |
| **Baseline + 5x Batch Nearest-Neighbor TSP** | **68.0 km** (68,042 m) | **26.4 hrs** | **69.4 s** | **$-75.6\%$** | **210.7 km & 48.8 hrs/mo** |

*Note: Savings columns are computed from unrounded distance/time totals before 1-decimal display rounding.*

---

## 5. Verified Chrome DevTools Performance Telemetry

Measured on **Chrome + Intel UHD Graphics** (`1422×804`, `<Canvas dpr={[1, 1.25]}>`, **Performance** graphics preset, **0 console errors, 0 failed network requests**):

| Configuration (`Fleet · View · Mini-Map`) | Avg FPS | Avg Frame | p95 Frame | Worst Frame | Frames `> 33 ms` | Draw Calls | Triangles / Frame |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `Fleet 1 · FPV · Closed` | **60.2** | 16.61 ms | 16.8 ms | 17.5 ms | **0 / 120** | **46** | 291,471 |
| `Fleet 1 · TPV · Closed` | **60.2** | 16.61 ms | 16.8 ms | 16.9 ms | **0 / 120** | **50** | 292,283 |
| `Fleet 1 · TPV · Expanded` | **60.2** | 16.61 ms | 16.8 ms | 16.9 ms | **0 / 120** | **51** | 292,488 |
| `Fleet 1 · FPV · Expanded` | **60.2** | 16.61 ms | 16.8 ms | 17.0 ms | **0 / 120** | **46** | 291,433 |
| `Fleet 3 · FPV · Closed` | **60.2** | 16.61 ms | 16.9 ms | 23.6 ms | **0 / 120** | **70** | 353,310 |
| `Fleet 3 · TPV · Closed` *(120f / 1,100f trace)* | **60.2** | 16.61 ms | **16.8 ms** | **17.8 ms / 17.0 ms** | **0 / 1,100** | **90** | 356,434 |
| `Fleet 3 · TPV · Expanded` | **60.2** | 16.61 ms | 16.8 ms | 17.7 ms | **0 / 120** | **90** | 356,434 |
| `Fleet 3 · FPV · Expanded` | **60.2** | 16.61 ms | 16.9 ms | 17.4 ms | **0 / 120** | **70** | 353,310 |

**Post-optimization delta (`Fleet 3 · TPV` vs pre-optimization):** Raw SimReady assets (`~9.7M` tris, `340–421` draws, `11.6 FPS`) & pre-Step-2 HUD (`p95 33.2 ms`, `worst 49.7 ms`, `6/120 > 33 ms`) reduced to **`~356k` tris, `90` draws, `60.2 FPS`, `p95 16.8 ms`, `worst 17.0 ms`, and `0 / 1,100` frames `> 33 ms`**.

---

## 6. Local Development & Production Preview

### Frontend (3D Simulation App)
```powershell
cd 3d-frontend
npm install
npm run dev       # Local dev server at http://localhost:5173
npm run lint      # oxlint static check
npm run build     # Production Vite bundle -> 3d-frontend/dist/
npm run preview   # Preview production bundle locally
```

### Data & Asset Pipelines (Optional — Pre-Built Assets Included)
`3d-frontend/public/orders.json`, `/models/`, and `/textures/` are already bundled cleanly (`8.019 MB` total under `3d-frontend/public/`). To regenerate from source (with `data-pipeline/online_retail_II.xlsx` from UCI and optional Quaternius/SimReady archives in `raw-assets/`):
```powershell
pip install -r data-pipeline/requirements.txt
python data-pipeline/process_orders.py
python data-pipeline/fetch_simready_assets.py
python data-pipeline/prepare_worker_assets.py
```

### Vercel Deployment & Environment Configuration
- **Zero-Config Root Import:** [`vercel.json`](./vercel.json) configures Vercel (`framework: "vite"`) to install dependencies (`npm --prefix 3d-frontend install`), run `npm --prefix 3d-frontend run build`, and serve `3d-frontend/dist` directly from the repository root.
- **Environment Variables:** All Vite & data-pipeline constants have safe built-in defaults; see [`.env.example`](./.env.example) if overriding local ports, paths, or physics constants.

---

## 7. Team & Licensing

- **Developer:** Suthish E (Solo Developer)
- **Dataset License:** UCI Online Retail II — **Creative Commons Attribution 4.0 International (CC BY 4.0)**
- **3D Models & Textures:** NVIDIA PhysicalAI SimReady via `codepawl/simready-glb` (**CC BY 4.0**), Poly Haven 1K HDRI/concrete textures (**CC0**), and Quaternius Base Characters + Animation Library (**CC0**). See [`CREDITS.md`](./CREDITS.md) for complete per-asset provenance and byte sizes.
