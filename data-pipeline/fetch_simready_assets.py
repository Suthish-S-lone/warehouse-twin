"""Fetch, decimate, and verify SimReady 3D warehouse GLB assets and Poly Haven CC0 PBR textures.

Inspects the `codepawl/simready-glb` Hugging Face dataset via `manifest.jsonl`
(and `HfApi().list_repo_files` when needed), selects web-ready `.glb` assets
under 5 MB (preferring `glb/` over `glb_ktx2/`, and `< 3 MB` where available),
downloads them to `3d-frontend/public/models/`, decimates each GLB via
`@gltf-transform` + `meshoptimizer` to strict triangle budgets while keeping
UVs and WebP PBR textures intact, fetches 1K CC0 warehouse HDRI + concrete PBR
maps from Poly Haven (with local 1024x1024 procedural PBR fallback), and writes
`3d-frontend/public/models/assets_manifest.json`.
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlparse

# Disable hf_xet before importing huggingface_hub so standard HTTPS/LFS is used
# cleanly even when xethub CAS endpoints are unreachable.
os.environ.setdefault("HF_HUB_DISABLE_XET", "1")

import numpy as np
import requests
from huggingface_hub import HfApi, hf_hub_download
from PIL import Image

REPO_ID = "codepawl/simready-glb"
REPO_TYPE = "dataset"
MAX_FILE_BYTES = 5 * 1024 * 1024
PREFERRED_MAX_BYTES = 3 * 1024 * 1024

PROJECT_ROOT = Path(__file__).resolve().parent.parent
MODELS_DIR = PROJECT_ROOT / "3d-frontend" / "public" / "models"
TEXTURES_DIR = PROJECT_ROOT / "3d-frontend" / "public" / "textures"
MANIFEST_OUTPUT_PATH = MODELS_DIR / "assets_manifest.json"

# Ordered preference lists and post-decimation triangle budgets per asset slot.
MODEL_SPECS: dict[str, dict[str, Any]] = {
    "rack.glb": {
        "description": "Industrial pallet rack / warehouse shelving",
        "candidates": [
            "rack_large_empty_a01",
            "rack_long_empty_a01",
            "rack_f04",
            "rack_f10",
            "rack_h3m_s02",
            "rack_bulk_storage_a03",
            "shelve_steel_heavyDuty_a06",
            "storage_shelf_basic_b01",
        ],
        "maxTriangles": 1500,
        "decimate": {"mode": "sloppy", "ratio": 0.028, "error": 0.5, "minPrimTris": 80},
    },
    "pallet.glb": {
        "description": "Wooden Euro / warehouse pallet",
        "candidates": [
            "pallet_a01",
            "pallet_b01",
            "pallet_wood_recycled_a05",
            "pallet_block_a02",
        ],
        "maxTriangles": 400,
        "decimate": {"mode": "simplify", "ratio": 0.15, "error": 0.1, "stripNormals": False},
    },
    "box_a.glb": {
        "description": "Cardboard shipping box A",
        "candidates": [
            "box_cardboard_a01",
            "box_cardboard_b01",
            "box_cardboard_c01",
            "box_cardboard_large_b01",
        ],
        "maxTriangles": 250,
        "decimate": {"mode": "simplify", "ratio": 0.35, "error": 0.1, "stripNormals": False},
    },
    "box_b.glb": {
        "description": "Cardboard shipping box B (distinct low-tri variant)",
        "candidates": [
            "box_cardboard_b01",
            "box_cardboard_c01",
            "box_corrugated_brown_b04",
            "box_corrugated_white_a08",
        ],
        "maxTriangles": 250,
        "decimate": {"mode": "simplify", "ratio": 0.35, "error": 0.1, "stripNormals": False},
    },
    "crate.glb": {
        "description": "Warehouse storage crate (low-tri SimReady GLB)",
        "candidates": [
            "crate_plywood_a04",
            "box_blue_a01",
            "crate_blue_a02",
            "crate_gray_a08",
        ],
        "maxTriangles": 250,
        "decimate": {"mode": "simplify", "ratio": 0.04, "error": 0.25, "stripNormals": True},
    },
    "dock_prop.glb": {
        "description": "Warehouse safety barrier / loading dock prop",
        "candidates": [
            "barrier_fence_metal_a02",
            "barrier_gate_safetyDock_a02",
            "barrier_fence_metal_a03",
            "barrier_gate_safety_a02",
        ],
        "maxTriangles": 600,
        "decimate": {"mode": "simplify", "ratio": 0.15, "error": 0.1, "stripNormals": False},
    },
}

HDRI_CANDIDATES = ["empty_warehouse_01", "industrial_workshop_foundry"]
CONCRETE_CANDIDATES = ["concrete_floor_02", "concrete_floor_worn_001"]

_ORIG_GETADDRINFO = socket.getaddrinfo
_DOH_OVERRIDES: dict[str, str] = {}


def _patched_getaddrinfo(
    host: str,
    port: Any,
    family: int = 0,
    type: int = 0,
    proto: int = 0,
    flags: int = 0,
) -> list[Any]:
    if host in _DOH_OVERRIDES:
        return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (_DOH_OVERRIDES[host], int(port)))]
    return _ORIG_GETADDRINFO(host, port, family, type, proto, flags)


socket.getaddrinfo = _patched_getaddrinfo


def resolve_a_records_doh(hostname: str) -> list[str]:
    """Resolve IPv4 A records via Cloudflare DoH as a resilient DNS fallback."""
    resp = requests.get(
        "https://cloudflare-dns.com/dns-query",
        params={"name": hostname, "type": "A"},
        headers={"Accept": "application/dns-json"},
        timeout=10,
    )
    resp.raise_for_status()
    answers = resp.json().get("Answer", [])
    return [ans["data"] for ans in answers if ans.get("type") == 1 and ans.get("data")]


def load_hf_catalog() -> tuple[set[str] | None, dict[str, dict[str, Any]]]:
    """Fetch `manifest.jsonl` keyed by asset name; lazily fetch repo tree if needed."""
    manifest_by_asset: dict[str, dict[str, Any]] = {}
    local_manifest = hf_hub_download(REPO_ID, "manifest.jsonl", repo_type=REPO_TYPE)
    with open(local_manifest, "r", encoding="utf-8") as fh:
        for line in fh:
            if not line.strip():
                continue
            row = json.loads(line)
            asset_name = row.get("asset")
            if asset_name:
                manifest_by_asset[asset_name] = row

    return None, manifest_by_asset


def resolve_glb_candidate(
    candidates: list[str],
    repo_files: set[str] | None,
    manifest_by_asset: dict[str, dict[str, Any]],
) -> tuple[str, str, dict[str, Any], set[str] | None]:
    """Select the first valid non-KTX2 `.glb` candidate under the size budget."""
    for max_limit in (PREFERRED_MAX_BYTES, MAX_FILE_BYTES):
        for asset_name in candidates:
            meta = manifest_by_asset.get(asset_name)
            if meta is None:
                continue
            opt_bytes = meta.get("optimized", {}).get("bytes")
            if opt_bytes and opt_bytes <= max_limit:
                return asset_name, f"glb/{asset_name}.glb", meta, repo_files

    if repo_files is None:
        repo_files = set(HfApi().list_repo_files(REPO_ID, repo_type=REPO_TYPE))

    for asset_name in candidates:
        meta = manifest_by_asset.get(asset_name, {})
        for rel_path in (
            f"glb/{asset_name}.glb",
            f"lods/{asset_name}/{asset_name}_lod1.glb",
            f"lods/{asset_name}/{asset_name}_lod2.glb",
        ):
            if rel_path in repo_files:
                return asset_name, rel_path, meta, repo_files

    raise RuntimeError(f"No valid <5MB GLB candidate found among: {candidates}")


def download_url_to_file(url: str, dest_path: Path, timeout: int = 20) -> int:
    """Stream-download a URL to `dest_path` with DoH IP retry, enforcing < 5 MB."""
    target_url = url
    for _ in range(5):
        probe = requests.get(target_url, stream=True, allow_redirects=False, timeout=timeout)
        is_redir = probe.is_redirect
        loc = probe.headers.get("location")
        probe.close()
        if not is_redir or not loc:
            break
        target_url = urljoin(target_url, loc)

    host = urlparse(target_url).hostname or ""
    candidate_ips: list[str | None] = [None]
    try:
        candidate_ips.extend(resolve_a_records_doh(host)[:6])
    except Exception:
        pass

    last_exc: Exception | None = None
    tmp_path = dest_path.with_suffix(dest_path.suffix + ".part")
    for ip in candidate_ips:
        if ip is not None:
            _DOH_OVERRIDES[host] = ip
        else:
            _DOH_OVERRIDES.pop(host, None)

        try:
            resp = requests.get(target_url, stream=True, timeout=timeout)
            resp.raise_for_status()
            total = 0
            with open(tmp_path, "wb") as fh:
                for chunk in resp.iter_content(chunk_size=65536):
                    if not chunk:
                        continue
                    total += len(chunk)
                    if total >= MAX_FILE_BYTES:
                        tmp_path.unlink(missing_ok=True)
                        raise ValueError(f"Download exceeded 5 MB limit: {url}")
                    fh.write(chunk)
            if total == 0:
                tmp_path.unlink(missing_ok=True)
                raise ValueError(f"Empty response from {url}")
            os.replace(tmp_path, dest_path)
            _DOH_OVERRIDES.pop(host, None)
            return total
        except Exception as exc:
            tmp_path.unlink(missing_ok=True)
            last_exc = exc

    _DOH_OVERRIDES.pop(host, None)
    raise RuntimeError(f"Failed to download {url}: {last_exc}")


def find_gltf_transform_node_modules() -> Path:
    """Locate (or warm via npx) the cached `@gltf-transform/cli` node_modules directory."""
    npx_cmd = "npx.cmd" if os.name == "nt" else "npx"
    search_roots = []
    if os.name == "nt" and os.environ.get("LOCALAPPDATA"):
        search_roots.append(Path(os.environ["LOCALAPPDATA"]) / "npm-cache" / "_npx")
    search_roots.append(Path.home() / ".npm" / "_npx")

    def _scan() -> Path | None:
        for root in search_roots:
            if not root.exists():
                continue
            for nm in root.glob("*/node_modules"):
                if (nm / "@gltf-transform" / "core").exists() and (nm / "meshoptimizer").exists():
                    return nm
        return None

    found = _scan()
    if found is not None:
        return found

    subprocess.run([npx_cmd, "--yes", "@gltf-transform/cli", "--version"], check=True)
    found = _scan()
    if found is None:
        raise RuntimeError("Could not locate @gltf-transform/core in npm _npx cache")
    return found


def decimate_models_in_place() -> dict[str, dict[str, Any]]:
    """Decimate downloaded GLBs via @gltf-transform + meshoptimizer to triangle budgets."""
    nm_path = find_gltf_transform_node_modules()
    payload = {
        "nodeModules": str(nm_path),
        "modelsDir": str(MODELS_DIR),
        "specs": {name: {"decimate": spec["decimate"], "maxTriangles": spec["maxTriangles"]} for name, spec in MODEL_SPECS.items()},
    }

    node_script = r"""
const fs = require('fs');
const path = require('path');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const np = input.nodeModules;
const { NodeIO } = require(path.join(np, '@gltf-transform/core'));
const { ALL_EXTENSIONS } = require(path.join(np, '@gltf-transform/extensions'));
const { dedup, flatten, join, dequantize, weld, simplify, normals, prune } = require(path.join(np, '@gltf-transform/functions'));
const { MeshoptDecoder, MeshoptSimplifier } = require(path.join(np, 'meshoptimizer'));

function countPrimTris(p) {
  return p.getIndices() ? p.getIndices().getCount() / 3 : p.getAttribute('POSITION').getCount() / 3;
}

(async () => {
  await MeshoptDecoder.ready;
  await MeshoptSimplifier.ready;
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  const results = {};

  for (const [name, cfg] of Object.entries(input.specs)) {
    const filePath = path.join(input.modelsDir, name);
    const doc = await io.read(filePath);
    for (const ext of doc.getRoot().listExtensionsUsed()) {
      if (ext.extensionName === 'EXT_meshopt_compression') ext.dispose();
    }

    await doc.transform(dequantize(), dedup(), flatten(), join());

    const d = cfg.decimate;
    if (d.mode === 'sloppy') {
      for (const m of doc.getRoot().listMeshes()) {
        for (const p of m.listPrimitives()) {
          const pos = p.getAttribute('POSITION').getArray();
          const idx = p.getIndices().getArray();
          const curTris = idx.length / 3;
          const targetTris = Math.max(d.minPrimTris || 60, Math.floor(curTris * d.ratio));
          const [newIdx] = MeshoptSimplifier.simplifySloppy(
            new Uint32Array(idx),
            new Float32Array(pos),
            3,
            null,
            targetTris * 3,
            d.error
          );
          p.getIndices().setArray(new Uint16Array(newIdx));
        }
      }
      await doc.transform(weld({ tolerance: 0.0001 }), prune());
    } else {
      if (d.stripNormals) {
        for (const m of doc.getRoot().listMeshes()) {
          for (const p of m.listPrimitives()) {
            p.setAttribute('COLOR_0', null);
            p.setAttribute('NORMAL', null);
          }
        }
      }
      await doc.transform(
        weld({ tolerance: d.stripNormals ? 0.002 : 0.0001 }),
        simplify({ simplifier: MeshoptSimplifier, ratio: d.ratio, error: d.error, lockBorder: false }),
        ...(d.stripNormals ? [normals({ overwrite: true }), weld()] : []),
        prune()
      );
    }

    await io.write(filePath, doc);

    let totalTris = 0;
    let totalVerts = 0;
    let drawCalls = 0;
    for (const m of doc.getRoot().listMeshes()) {
      for (const p of m.listPrimitives()) {
        totalTris += countPrimTris(p);
        totalVerts += p.getAttribute('POSITION').getCount();
        drawCalls += 1;
      }
    }
    const sizeBytes = fs.statSync(filePath).size;
    if (totalTris >= cfg.maxTriangles) {
      throw new Error(`${name} exceeded triangle budget: ${totalTris} >= ${cfg.maxTriangles}`);
    }
    results[name] = {
      triangles: Math.round(totalTris),
      vertices: totalVerts,
      drawCalls,
      sizeBytes,
    };
  }

  process.stdout.write(JSON.stringify(results));
})();
"""
    proc = subprocess.run(
        ["node", "-e", node_script],
        input=json.dumps(payload),
        text=True,
        capture_output=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Node decimation failed (exit {proc.returncode}):\n{proc.stderr}\n{proc.stdout}")
    # Extract the JSON object from stdout (prune/extension logs may precede it on stderr/stdout).
    for line in reversed(proc.stdout.strip().splitlines()):
        line = line.strip()
        if line.startswith("{") and line.endswith("}"):
            return json.loads(line)
    raise RuntimeError(f"Unexpected node decimation output: {proc.stdout}\n{proc.stderr}")


def download_simready_models(
    repo_files: set[str] | None,
    manifest_by_asset: dict[str, dict[str, Any]],
) -> dict[str, dict[str, Any]]:
    """Download curated `.glb` models, decimate them to budget, and validate sizes."""
    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    entries: dict[str, dict[str, Any]] = {}

    for target_filename, spec in MODEL_SPECS.items():
        asset_name, source_path, meta, repo_files = resolve_glb_candidate(
            spec["candidates"], repo_files, manifest_by_asset
        )
        dest_path = MODELS_DIR / target_filename
        resolve_url = f"https://huggingface.co/datasets/{REPO_ID}/resolve/main/{source_path}"

        try:
            cached_path = hf_hub_download(
                REPO_ID, source_path, repo_type=REPO_TYPE, local_files_only=True
            )
            shutil.copy2(cached_path, dest_path)
            size_bytes = dest_path.stat().st_size
        except Exception:
            size_bytes = download_url_to_file(resolve_url, dest_path, timeout=20)

        if size_bytes == 0 or size_bytes >= MAX_FILE_BYTES:
            raise ValueError(
                f"{target_filename} ({source_path}) has invalid size {size_bytes} bytes"
            )

        opt = meta.get("optimized", {})
        entries[target_filename] = {
            "publicPath": f"/models/{target_filename}",
            "localPath": str(dest_path),
            "sourceRepo": REPO_ID,
            "sourcePath": source_path,
            "assetName": asset_name,
            "description": spec["description"],
            "sourceSizeBytes": size_bytes,
            "sourceTriangles": opt.get("triangles"),
            "sourceDrawCalls": opt.get("drawCalls"),
            "bounds": meta.get("bounds"),
        }
        print(
            f"[DOWNLOAD] {target_filename:14s} <- {source_path:34s} "
            f"({size_bytes:,} bytes, {opt.get('triangles')} tris)",
            flush=True,
        )

    print("Decimating models with @gltf-transform + meshoptimizer...", flush=True)
    decimated = decimate_models_in_place()
    for target_filename, stats in decimated.items():
        entry = entries[target_filename]
        size_bytes = stats["sizeBytes"]
        if size_bytes == 0 or size_bytes >= MAX_FILE_BYTES:
            raise ValueError(f"Decimated {target_filename} invalid size {size_bytes}")
        entry.update(
            {
                "sizeBytes": size_bytes,
                "sizeMB": round(size_bytes / (1024 * 1024), 4),
                "triangles": stats["triangles"],
                "vertices": stats["vertices"],
                "drawCalls": stats["drawCalls"],
                "triangleBudget": MODEL_SPECS[target_filename]["maxTriangles"],
            }
        )
        print(
            f"[DECIMATED] {target_filename:13s} {stats['triangles']:>4} tris "
            f"(< {MODEL_SPECS[target_filename]['maxTriangles']}), "
            f"{stats['drawCalls']} prim(s), {size_bytes:,} bytes ({entry['sizeMB']:.3f} MB)",
            flush=True,
        )

    return entries


def write_fallback_warehouse_hdr(dest_path: Path, width: int = 128, height: int = 64) -> int:
    """Write a valid procedural Radiance RGBE `.hdr` indoor warehouse environment map."""
    y_coords = np.linspace(1.0, -1.0, height, dtype=np.float32)[:, None]
    x_coords = np.linspace(0.0, 2.0 * np.pi, width, dtype=np.float32)[None, :]

    sky = np.clip(0.5 + 0.5 * y_coords, 0.0, 1.0)
    led_strips = ((np.sin(x_coords * 4.0) > 0.85) & (y_coords > 0.45) & (y_coords < 0.85)).astype(np.float32)
    r = 0.08 + 0.14 * sky + 4.5 * led_strips
    g = 0.10 + 0.16 * sky + 4.8 * led_strips
    b = 0.13 + 0.20 * sky + 5.2 * led_strips
    rgb = np.stack([r, g, b], axis=-1)

    max_c = np.max(rgb, axis=-1)
    rgbe = np.zeros((height, width, 4), dtype=np.uint8)
    nonzero = max_c > 1e-32
    mantissa, exponent = np.frexp(max_c[nonzero])
    scale = (mantissa * 256.0) / max_c[nonzero]
    rgbe[nonzero, 0] = np.clip(rgb[nonzero, 0] * scale, 0, 255).astype(np.uint8)
    rgbe[nonzero, 1] = np.clip(rgb[nonzero, 1] * scale, 0, 255).astype(np.uint8)
    rgbe[nonzero, 2] = np.clip(rgb[nonzero, 2] * scale, 0, 255).astype(np.uint8)
    rgbe[nonzero, 3] = np.clip(exponent + 128, 0, 255).astype(np.uint8)

    header = f"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y {height} +X {width}\n".encode("ascii")
    with open(dest_path, "wb") as fh:
        fh.write(header)
        fh.write(rgbe.tobytes())
    return dest_path.stat().st_size


def generate_procedural_concrete_maps(size: int = 1024) -> dict[str, dict[str, Any]]:
    """Generate seamless 1024x1024 procedural concrete PBR maps as PNG fallbacks."""
    rng = np.random.default_rng(42)

    base = np.zeros((size, size), dtype=np.float32)
    for freq, amp in ((8, 0.45), (24, 0.28), (64, 0.17), (160, 0.10)):
        grid = rng.normal(0.0, 1.0, (freq, freq)).astype(np.float32)
        pil_grid = Image.fromarray(
            ((grid - grid.min()) / (grid.max() - grid.min() + 1e-6) * 255).astype(np.uint8)
        )
        upsampled = np.asarray(
            pil_grid.resize((size, size), Image.Resampling.BICUBIC), dtype=np.float32
        ) / 255.0
        base += (upsampled - 0.5) * amp

    joint_mask = np.ones((size, size), dtype=np.float32)
    joint_mask[:3, :] = 0.72
    joint_mask[:, :3] = 0.72

    albedo_luma = np.clip((0.36 + base * 0.18) * joint_mask, 0.15, 0.65)
    albedo_rgb = np.stack([albedo_luma * 0.96, albedo_luma * 0.98, albedo_luma * 1.02], axis=-1)
    albedo_img = Image.fromarray((albedo_rgb * 255.0).astype(np.uint8), mode="RGB")

    height = albedo_luma
    dx = np.roll(height, -1, axis=1) - np.roll(height, 1, axis=1)
    dy = np.roll(height, -1, axis=0) - np.roll(height, 1, axis=0)
    strength = 2.2
    nx = -dx * strength
    ny = -dy * strength
    nz = np.ones_like(height)
    norm_len = np.sqrt(nx * nx + ny * ny + nz * nz) + 1e-6
    normal_rgb = np.stack(
        [(nx / norm_len) * 0.5 + 0.5, (ny / norm_len) * 0.5 + 0.5, (nz / norm_len) * 0.5 + 0.5],
        axis=-1,
    )
    normal_img = Image.fromarray(np.clip(normal_rgb * 255.0, 0, 255).astype(np.uint8), mode="RGB")

    rough = np.clip(0.58 - base * 0.20 + (1.0 - joint_mask) * 0.25, 0.42, 0.85)
    rough_img = Image.fromarray((rough * 255.0).astype(np.uint8), mode="L")

    outputs = {
        "concrete_albedo.png": (albedo_img, "Procedural 1024x1024 concrete albedo map"),
        "concrete_normal.png": (normal_img, "Procedural 1024x1024 concrete OpenGL normal map"),
        "concrete_roughness.png": (rough_img, "Procedural 1024x1024 concrete roughness map"),
    }
    results: dict[str, dict[str, Any]] = {}
    for fname, (img, desc) in outputs.items():
        out_path = TEXTURES_DIR / fname
        img.save(out_path, format="PNG", optimize=True)
        sz = out_path.stat().st_size
        results[fname] = {
            "publicPath": f"/textures/{fname}",
            "localPath": str(out_path),
            "source": "procedural-pil-fallback",
            "description": desc,
            "sizeBytes": sz,
            "sizeMB": round(sz / (1024 * 1024), 4),
        }
        print(f"[TEXTURE-FALLBACK] {fname:24s} ({sz:,} bytes)", flush=True)
    return results


def download_polyhaven_textures() -> dict[str, dict[str, Any]]:
    """Fetch 1K warehouse `.hdr` and concrete PBR maps from Poly Haven with fallback."""
    TEXTURES_DIR.mkdir(parents=True, exist_ok=True)
    results: dict[str, dict[str, Any]] = {}

    hdr_dest = TEXTURES_DIR / "warehouse.hdr"
    hdr_downloaded = False
    for slug in HDRI_CANDIDATES:
        try:
            resp = requests.get(f"https://api.polyhaven.com/files/{slug}", timeout=20)
            resp.raise_for_status()
            data = resp.json()
            hdr_info = data.get("hdri", {}).get("1k", {}).get("hdr")
            if not hdr_info or not hdr_info.get("url"):
                continue
            size_bytes = download_url_to_file(hdr_info["url"], hdr_dest)
            results["warehouse.hdr"] = {
                "publicPath": "/textures/warehouse.hdr",
                "localPath": str(hdr_dest),
                "source": hdr_info["url"],
                "polyhavenSlug": slug,
                "license": "CC0",
                "sizeBytes": size_bytes,
                "sizeMB": round(size_bytes / (1024 * 1024), 4),
            }
            print(f"[TEXTURE] {'warehouse.hdr':24s} <- {slug} ({size_bytes:,} bytes)", flush=True)
            hdr_downloaded = True
            break
        except Exception as exc:
            print(f"[WARN] HDRI fetch failed for {slug}: {exc}", flush=True)

    if not hdr_downloaded:
        size_bytes = write_fallback_warehouse_hdr(hdr_dest)
        results["warehouse.hdr"] = {
            "publicPath": "/textures/warehouse.hdr",
            "localPath": str(hdr_dest),
            "source": "procedural-hdr-fallback",
            "license": "CC0",
            "sizeBytes": size_bytes,
            "sizeMB": round(size_bytes / (1024 * 1024), 4),
        }
        print(f"[TEXTURE-FALLBACK] {'warehouse.hdr':24s} ({size_bytes:,} bytes)", flush=True)

    map_channels = [
        ("concrete_albedo", ["Diffuse", "albedo"], "Concrete floor albedo"),
        ("concrete_normal", ["nor_gl", "nor_dx"], "Concrete floor OpenGL normal"),
        ("concrete_roughness", ["Rough", "roughness"], "Concrete floor roughness"),
    ]
    concrete_ok = False
    for slug in CONCRETE_CANDIDATES:
        try:
            resp = requests.get(f"https://api.polyhaven.com/files/{slug}", timeout=20)
            resp.raise_for_status()
            data = resp.json()
            downloaded_maps: dict[str, dict[str, Any]] = {}
            for base_name, channel_keys, desc in map_channels:
                channel_data = next((data[k] for k in channel_keys if k in data), None)
                if not channel_data or "1k" not in channel_data:
                    raise KeyError(f"Missing 1k {channel_keys} in {slug}")
                res_1k = channel_data["1k"]
                fmt_choice = None
                for fmt in ("jpg", "png"):
                    info = res_1k.get(fmt)
                    if info and info.get("url") and info.get("size", 0) < MAX_FILE_BYTES:
                        fmt_choice = (fmt, info["url"])
                        break
                if not fmt_choice:
                    raise ValueError(f"No <5MB jpg/png for {base_name} in {slug}")

                ext, url = fmt_choice
                out_name = f"{base_name}.{ext}"
                out_path = TEXTURES_DIR / out_name
                size_bytes = download_url_to_file(url, out_path)
                downloaded_maps[out_name] = {
                    "publicPath": f"/textures/{out_name}",
                    "localPath": str(out_path),
                    "source": url,
                    "polyhavenSlug": slug,
                    "license": "CC0",
                    "description": desc,
                    "sizeBytes": size_bytes,
                    "sizeMB": round(size_bytes / (1024 * 1024), 4),
                }
                print(f"[TEXTURE] {out_name:24s} <- {slug} ({size_bytes:,} bytes)", flush=True)

            results.update(downloaded_maps)
            concrete_ok = True
            break
        except Exception as exc:
            print(f"[WARN] Concrete texture fetch failed for {slug}: {exc}", flush=True)

    if not concrete_ok:
        results.update(generate_procedural_concrete_maps(1024))

    return results


def verify_public_directories() -> None:
    """Assert every generated model and texture file is non-empty and under 5 MB."""
    for folder in (MODELS_DIR, TEXTURES_DIR):
        for file_path in sorted(folder.iterdir()):
            if not file_path.is_file():
                continue
            size_bytes = file_path.stat().st_size
            if size_bytes == 0:
                raise AssertionError(f"Empty asset file detected: {file_path}")
            if size_bytes >= MAX_FILE_BYTES:
                raise AssertionError(f"Asset exceeds 5 MB limit ({size_bytes} bytes): {file_path}")


def main() -> None:
    print("Inspecting codepawl/simready-glb on Hugging Face...", flush=True)
    repo_files, manifest_by_asset = load_hf_catalog()
    models = download_simready_models(repo_files, manifest_by_asset)

    print("Fetching CC0 1K warehouse HDRI and concrete PBR maps from Poly Haven...", flush=True)
    textures = download_polyhaven_textures()

    manifest = {
        "models": models,
        "textures": textures,
        "constraints": {
            "maxFileBytes": MAX_FILE_BYTES,
            "preferredMaxBytes": PREFERRED_MAX_BYTES,
        },
    }
    with open(MANIFEST_OUTPUT_PATH, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, indent=2)

    verify_public_directories()
    print(f"Wrote asset manifest to {MANIFEST_OUTPUT_PATH}", flush=True)
    print("All models and textures verified non-empty and < 5 MB.", flush=True)


if __name__ == "__main__":
    main()
