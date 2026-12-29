# Asset & Dataset Credits

All third-party 3D models, PBR environment maps, character rigs, and transactional datasets used in **NexAI Warehouse Twin** are attributed below in accordance with their respective open licenses.

---

## 1. Warehouse 3D Models (NVIDIA SimReady / `codepawl/simready-glb`)

* **Source Dataset:** [`codepawl/simready-glb`](https://huggingface.co/datasets/codepawl/simready-glb) (curated web-ready `.glb` exports derived from NVIDIA PhysicalAI SimReady warehouse assets)
* **License:** **Creative Commons Attribution 4.0 International (CC BY 4.0)**
* **Processing Applied:** Downloaded and decimated via [`data-pipeline/fetch_simready_assets.py`](./data-pipeline/fetch_simready_assets.py) using `@gltf-transform` + `meshoptimizer` to stay strictly under per-asset triangle budgets while preserving UVs and WebP PBR textures. Full bounds and triangle metadata are recorded in [`3d-frontend/public/models/assets_manifest.json`](./3d-frontend/public/models/assets_manifest.json).

| Local Asset Path (`3d-frontend/public/models/`) | Upstream Source (`codepawl/simready-glb`) | Decimated Tris | File Size |
| :--- | :--- | :---: | :---: |
| `rack.glb` | `glb/rack_large_empty_a01.glb` | 1,124 | 464,224 B (0.443 MB) |
| `pallet.glb` | `glb/pallet_a01.glb` | 306 | 245,208 B (0.234 MB) |
| `box_a.glb` | `glb/box_cardboard_a01.glb` | 192 | 59,344 B (0.057 MB) |
| `box_b.glb` | `glb/box_cardboard_b01.glb` | 196 | 74,548 B (0.071 MB) |
| `crate.glb` | `glb/crate_plywood_a04.glb` | 160 | 348,880 B (0.333 MB) |
| `dock_prop.glb` | `glb/barrier_fence_metal_a02.glb` | 507 | 205,328 B (0.196 MB) |

---

## 2. Character Rigs & Animation Library (Quaternius)

* **Author:** Quaternius (`@Quaternius`)
* **Packs Used:** *Universal Base Characters Kit [Standard]* & *Universal Animation Library [Standard]*
* **License:** [**CC0 1.0 Universal (Public Domain Dedication)**](https://creativecommons.org/publicdomain/zero/1.0/)
* **Processing Applied:** Bundled via [`data-pipeline/prepare_worker_assets.py`](./data-pipeline/prepare_worker_assets.py). Fixed upstream `*_png.png` texture URI mismatches, compressed embedded textures to 1K WebP, and pruned `UAL1_Standard.glb` to 7 in-place clips (`Idle_Loop`, `Walk_Loop`, `Push_Loop`, `PickUp_Table`, `Interact`, `Walk_Formal_Loop`, `A_TPose`) with translation tracks retained exclusively on `pelvis` so A\* pathfinding governs all world-space movement.

| Local Asset Path (`3d-frontend/public/models/worker/`) | Upstream Source | File Size |
| :--- | :--- | :---: |
| `character_male.glb` | `Superhero_Male_FullBody.gltf` (bundled + 1K WebP) | 879,308 B (0.839 MB) |
| `character_female.glb` | `Superhero_Female_FullBody.gltf` (bundled + 1K WebP) | 933,208 B (0.890 MB) |
| `animations.glb` | `UAL1_Standard.glb` (pruned to 7 clips) | 342,608 B (0.327 MB) |

---

## 3. HDRI Lighting & Concrete PBR Textures (Poly Haven)

* **Source:** [Poly Haven](https://polyhaven.com/) (1K HDRI & PBR Texture Maps)
* **License:** **CC0 1.0 Universal (Public Domain Dedication)**

| Local Asset Path (`3d-frontend/public/textures/`) | Poly Haven Asset Slug | Role | File Size |
| :--- | :--- | :--- | :---: |
| `warehouse.hdr` | `empty_warehouse_01` | 1K indoor warehouse HDRI environment map | 1,672,140 B (1.595 MB) |
| `concrete_albedo.jpg` | `concrete_floor_02` | Concrete slab albedo map (1K) | 776,097 B (0.740 MB) |
| `concrete_normal.jpg` | `concrete_floor_02` | Concrete slab OpenGL normal map (1K) | 192,757 B (0.184 MB) |
| `concrete_roughness.jpg` | `concrete_floor_02` | Concrete slab roughness map (1K) | 318,550 B (0.304 MB) |

---

## 4. Transactional Order Dataset (UCI Machine Learning Repository)

* **Dataset:** [Online Retail II Dataset](https://archive.ics.uci.edu/dataset/502/online+retail+ii) (University of California, Irvine)
* **License:** **Creative Commons Attribution 4.0 International (CC BY 4.0)**
* **Slice Bundled:** December 2009 cleaned subset (`3d-frontend/public/orders.json`, 1,874,332 B / 1.788 MB) containing the Top 100 SKUs and 1,367 chronological picking orders (9,543 order lines).
