"""Bundle Quaternius CC0 characters & pruned in-place animations into Web-ready GLBs.

Outputs to `3d-frontend/public/models/worker/`:
- `character_male.glb` (from `Superhero_Male_FullBody.gltf` with fixed PNG URIs + 1K WebP)
- `character_female.glb` (from `Superhero_Female_FullBody.gltf` with fixed PNG URIs + 1K WebP)
- `animations.glb` (from `UAL1_Standard.glb`, pruned to 7 clips with translation tracks
  kept ONLY on `pelvis` so root-motion never overrides A* translation)
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
RAW_CHAR_DIR = (
    PROJECT_ROOT
    / "raw-assets"
    / "Universal Base Characters[Standard]"
    / "Base Characters"
    / "Godot - UE"
)
RAW_ANIM_PATH = (
    PROJECT_ROOT
    / "raw-assets"
    / "Universal Animation Library[Standard]"
    / "Unreal-Godot"
    / "UAL1_Standard.glb"
)
WORKER_OUT_DIR = PROJECT_ROOT / "3d-frontend" / "public" / "models" / "worker"

KEEP_CLIPS = [
    "Idle_Loop",
    "Walk_Loop",
    "Push_Loop",
    "PickUp_Table",
    "Interact",
    "Walk_Formal_Loop",
    "A_TPose",
]

URI_FIXES = {
    "T_Eye_Normal_png.png": "T_Eye_Normal.png",
    "T_Hair_1_Normal_png.png": "T_Hair_1_Normal.png",
    "T_Hair_2_Normal_png.png": "T_Hair_2_Normal.png",
}


def find_gltf_transform_node_modules() -> Path:
    """Locate (or warm via npx) cached `@gltf-transform/cli` node_modules."""
    npx_cmd = "npx.cmd" if os.name == "nt" else "npx"
    search_roots: list[Path] = []
    if os.name == "nt" and os.environ.get("LOCALAPPDATA"):
        search_roots.append(Path(os.environ["LOCALAPPDATA"]) / "npm-cache" / "_npx")
    search_roots.append(Path.home() / ".npm" / "_npx")

    def _scan() -> Path | None:
        for root in search_roots:
            if not root.exists():
                continue
            for nm in root.glob("*/node_modules"):
                if (nm / "@gltf-transform" / "core").exists() and (nm / "sharp").exists():
                    return nm
        return None

    found = _scan()
    if found is not None:
        return found

    subprocess.run([npx_cmd, "--yes", "@gltf-transform/cli", "--version"], check=True)
    found = _scan()
    if found is None:
        raise RuntimeError("Could not locate @gltf-transform/core + sharp in npm _npx cache")
    return found


def stage_fixed_gltf(gltf_name: str, temp_dir: Path) -> Path:
    """Copy `.gltf` + `.bin` + textures to `temp_dir`, fixing broken `*_png.png` URIs."""
    src_gltf = RAW_CHAR_DIR / gltf_name
    data = json.loads(src_gltf.read_text(encoding="utf-8"))

    for img in data.get("images", []):
        uri = img.get("uri")
        if not uri:
            continue
        fixed = URI_FIXES.get(uri, uri)
        src_img = RAW_CHAR_DIR / fixed
        if not src_img.exists():
            raise FileNotFoundError(f"Missing companion texture {src_img} for {gltf_name}")
        img["uri"] = fixed
        shutil.copy2(src_img, temp_dir / fixed)

    for buf in data.get("buffers", []):
        uri = buf.get("uri")
        if uri:
            src_bin = RAW_CHAR_DIR / uri
            if not src_bin.exists():
                raise FileNotFoundError(f"Missing buffer {src_bin} for {gltf_name}")
            shutil.copy2(src_bin, temp_dir / uri)

    out_gltf = temp_dir / gltf_name
    out_gltf.write_text(json.dumps(data, indent=2), encoding="utf-8")
    return out_gltf


def main() -> None:
    if not RAW_CHAR_DIR.exists():
        raise FileNotFoundError(f"Missing character directory: {RAW_CHAR_DIR}")
    if not RAW_ANIM_PATH.exists():
        raise FileNotFoundError(f"Missing animation library: {RAW_ANIM_PATH}")

    WORKER_OUT_DIR.mkdir(parents=True, exist_ok=True)
    nm_path = find_gltf_transform_node_modules()

    with tempfile.TemporaryDirectory(prefix="quaternius_stage_") as tmp:
        tmp_dir = Path(tmp)
        male_gltf = stage_fixed_gltf("Superhero_Male_FullBody.gltf", tmp_dir)
        female_gltf = stage_fixed_gltf("Superhero_Female_FullBody.gltf", tmp_dir)

        payload = {
            "nodeModules": str(nm_path),
            "maleGltf": str(male_gltf),
            "femaleGltf": str(female_gltf),
            "animSrc": str(RAW_ANIM_PATH),
            "outDir": str(WORKER_OUT_DIR),
            "keepClips": KEEP_CLIPS,
        }

        node_script = r"""
const fs = require('fs');
const path = require('path');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const np = input.nodeModules;
const { NodeIO } = require(path.join(np, '@gltf-transform/core'));
const { ALL_EXTENSIONS } = require(path.join(np, '@gltf-transform/extensions'));
const { textureCompress, dedup, resample, prune } = require(path.join(np, '@gltf-transform/functions'));
const sharp = require(path.join(np, 'sharp'));

function summarizeDoc(doc) {
  const root = doc.getRoot();
  const meshes = root.listMeshes().map((m) => ({
    name: m.getName(),
    primitives: m.listPrimitives().length,
    tris: Math.round(
      m.listPrimitives().reduce((acc, p) => {
        const idx = p.getIndices();
        return acc + (idx ? idx.getCount() / 3 : p.getAttribute('POSITION').getCount() / 3);
      }, 0)
    ),
  }));
  const skins = root.listSkins();
  const joints = skins.length ? skins[0].listJoints().map((j) => j.getName()) : [];
  const animations = root.listAnimations().map((a) => {
    const channels = a.listChannels();
    const translationBones = Array.from(
      new Set(
        channels
          .filter((c) => c.getTargetPath() === 'translation')
          .map((c) => c.getTargetNode()?.getName())
      )
    );
    let maxTime = 0;
    for (const s of a.listSamplers()) {
      const inp = s.getInput();
      if (inp && inp.getCount() > 0) {
        const arr = inp.getArray();
        maxTime = Math.max(maxTime, arr[arr.length - 1]);
      }
    }
    return {
      name: a.getName(),
      durationSec: Number(maxTime.toFixed(3)),
      channelCount: channels.length,
      translationBones,
    };
  });
  return { meshes, joints, animations };
}

(async () => {
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const report = {};

  // 1. Bundle Male and Female characters -> self-contained 1K WebP GLBs
  for (const [label, gltfPath, outName] of [
    ['male', input.maleGltf, 'character_male.glb'],
    ['female', input.femaleGltf, 'character_female.glb'],
  ]) {
    const doc = await io.read(gltfPath);
    await doc.transform(
      dedup(),
      textureCompress({
        encoder: sharp,
        targetFormat: 'webp',
        resize: [1024, 1024],
        quality: 85,
      }),
      prune()
    );
    const outPath = path.join(input.outDir, outName);
    await io.write(outPath, doc);
    report[outName] = {
      sizeBytes: fs.statSync(outPath).size,
      ...summarizeDoc(doc),
    };
  }

  // 2. Prune UAL1_Standard.glb -> keep 7 clips, keep ONLY pelvis translation tracks
  const animDoc = await io.read(input.animSrc);
  const root = animDoc.getRoot();
  const keepSet = new Set(input.keepClips);

  for (const anim of root.listAnimations()) {
    if (!keepSet.has(anim.getName())) {
      for (const s of anim.listSamplers()) s.dispose();
      for (const c of anim.listChannels()) c.dispose();
      anim.dispose();
      continue;
    }
    for (const ch of anim.listChannels()) {
      if (ch.getTargetPath() === 'translation') {
        const boneName = ch.getTargetNode()?.getName();
        if (boneName !== 'pelvis') {
          const sampler = ch.getSampler();
          ch.dispose();
          if (sampler && sampler.listParents().length === 0) sampler.dispose();
        }
      }
    }
  }

  // Remove dummy preview meshes if any, while keeping skeleton nodes intact
  for (const mesh of root.listMeshes()) {
    mesh.dispose();
  }
  for (const skin of root.listSkins()) {
    skin.dispose();
  }
  for (const node of root.listNodes()) {
    if (node.getMesh()) node.setMesh(null);
    if (node.getSkin()) node.setSkin(null);
  }
  await animDoc.transform(resample(), dedup(), prune({ keepLeaves: true }));

  const animOutPath = path.join(input.outDir, 'animations.glb');
  await io.write(animOutPath, animDoc);
  report['animations.glb'] = {
    sizeBytes: fs.statSync(animOutPath).size,
    ...summarizeDoc(animDoc),
  };

  console.log(JSON.stringify(report, null, 2));
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
"""

        proc = subprocess.run(
            ["node", "-e", node_script],
            input=json.dumps(payload),
            text=True,
            capture_output=True,
            check=True,
        )
        print(proc.stdout)
        if proc.stderr.strip():
            print("STDERR:", proc.stderr)


if __name__ == "__main__":
    main()
