#!/usr/bin/env python3
"""Sandboxed CAD runner CLI for MoreHelm.

Clean-room Apache-2.0 entrypoint executed inside a locked-down `--network=none`
container. Supports two subcommands, each runnable either directly against
`/work` or via `--stdio` tar streaming (zero host bind mounts):

  build [--stdio]
      Reads `/work/script.py` and optional `/work/params.json`, injects `PARAMS`
      and validated finite numeric globals into the script namespace, executes
      the script expecting `result` (Part, Compound, BuildPart, Shape, or
      Solid), and writes:
        /work/out/model.step
        /work/out/model.stl
        /work/out/model.3mf
        /work/out/model.glb
        /work/out/meta.json
        /work/out/preview.png  (four views; left out if it cannot be drawn)

  convert [--stdio] <input_filename>
      Imports `.step`/`.stp` (via `build123d.import_step`) or
      `.stl`/`.3mf`/`.glb` (via `trimesh`) from strictly inside `/work` and
      writes normalized `/work/out/model.glb` + `/work/out/meta.json`.

When `--stdio` is supplied, reads a tar stream of input files from stdin into
`/work` (rejecting traversal, symlinks, and special files), runs the command
with script/library stdout redirected to stderr, and writes a USTAR tar archive
of `/work/out/*` to stdout.
"""

from __future__ import annotations

import argparse
import builtins
import json
import keyword
import math
import os
import re
import stat
import struct
import sys
import tarfile
import tempfile
import time
import zipfile
import zlib
from pathlib import Path
from typing import Any, BinaryIO
import xml.etree.ElementTree as ET

WORK_DIR = Path("/work").resolve()
OUT_SUBDIR = "out"
ALLOWED_INPUT_EXTENSIONS = frozenset({".step", ".stp", ".stl", ".3mf", ".glb"})
MAX_INPUT_BYTES = 25 * 1024 * 1024
MAX_OUTPUT_FILE_BYTES = MAX_INPUT_BYTES
MAX_META_JSON_BYTES = 1 * 1024 * 1024
MAX_STDIO_INPUT_TAR_BYTES = MAX_INPUT_BYTES + 2 * 1024 * 1024
MAX_STDIO_OUTPUT_TAR_BYTES = MAX_OUTPUT_FILE_BYTES * 4 + 2 * 1024 * 1024
MAX_STDIO_TAR_ENTRIES = 16
MAX_SCRIPT_CHARS = 200_000
MAX_PARAMS_COUNT = 200
MAX_3MF_ZIP_ENTRIES = 2_000
MAX_3MF_UNCOMPRESSED_BYTES = 100 * 1024 * 1024

_PARAM_ID_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,63}$")
_RESERVED_PARAM_NAMES = frozenset({"constructor", "prototype", "__proto__"})
_SAFE_PART_ID_RE = re.compile(r"[^A-Za-z0-9_.-]+")


class CadCliError(Exception):
    """Structured error raised for user/input/script failures."""

    def __init__(self, message: str, exit_code: int = 1) -> None:
        super().__init__(message)
        self.exit_code = exit_code


def _has_control_chars(value: str) -> bool:
    return any(ord(ch) < 32 or ord(ch) == 127 for ch in value)


def resolve_work_path(raw_path: str, work_dir: Path = WORK_DIR) -> Path:
    """Resolve a path strictly inside `work_dir`, rejecting traversal or escape."""
    if not isinstance(raw_path, str) or not raw_path.strip():
        raise CadCliError("Path must be a non-empty string.", exit_code=2)
    if _has_control_chars(raw_path) or "\\" in raw_path:
        raise CadCliError("Path contains forbidden control characters or backslashes.", exit_code=2)

    base_dir = work_dir.resolve()
    candidate_raw = Path(raw_path)

    if ".." in candidate_raw.parts:
        raise CadCliError("Path traversal ('..') is forbidden outside /work.", exit_code=2)

    if candidate_raw.is_absolute():
        try:
            candidate_raw.relative_to(base_dir)
        except ValueError as exc:
            raise CadCliError("Absolute paths outside /work are forbidden.", exit_code=2) from exc
        combined = candidate_raw
    else:
        combined = base_dir / candidate_raw

    resolved = combined.resolve(strict=False)
    if resolved == base_dir or not resolved.is_relative_to(base_dir):
        raise CadCliError("Resolved path escapes /work boundary.", exit_code=2)

    return resolved


def is_safe_param_identifier(name: str) -> bool:
    """Return True when `name` is safe to bind as a Python global identifier."""
    if not isinstance(name, str):
        return False
    if not _PARAM_ID_RE.match(name):
        return False
    if keyword.iskeyword(name):
        return False
    if hasattr(builtins, name):
        return False
    if name in {"PARAMS", "result"} or name in _RESERVED_PARAM_NAMES:
        return False
    return True


def validate_params(raw_params: Any) -> dict[str, float]:
    """Validate parameter map loaded from `/work/params.json`."""
    if raw_params is None:
        return {}
    if not isinstance(raw_params, dict):
        raise CadCliError("params.json must contain a JSON object of numeric parameters.", exit_code=2)
    if len(raw_params) > MAX_PARAMS_COUNT:
        raise CadCliError(f"Too many parameters (max {MAX_PARAMS_COUNT}).", exit_code=2)

    validated: dict[str, float] = {}
    for key, val in raw_params.items():
        if not isinstance(key, str) or not _PARAM_ID_RE.match(key) or key in _RESERVED_PARAM_NAMES:
            raise CadCliError(f"Invalid parameter name: {key!r}", exit_code=2)
        if isinstance(val, bool) or not isinstance(val, (int, float)):
            raise CadCliError(f"Parameter {key!r} must be a finite number.", exit_code=2)
        num = float(val)
        if not math.isfinite(num):
            raise CadCliError(f"Parameter {key!r} must be finite.", exit_code=2)
        validated[key] = num
    return validated


def _round_mm(val: float) -> float:
    num = float(val)
    if not math.isfinite(num):
        return 0.0
    return round(max(0.0, num), 4)


def _sanitize_part_id(name: str, index: int, seen: set[str]) -> str:
    cleaned = _SAFE_PART_ID_RE.sub("_", name.strip()).strip("_.-")
    if not cleaned:
        cleaned = f"part_{index + 1}"
    candidate = cleaned
    suffix = 2
    while candidate in seen:
        candidate = f"{cleaned}_{suffix}"
        suffix += 1
    seen.add(candidate)
    return candidate


def _shape_bounds_mm(shape: Any) -> dict[str, float] | None:
    try:
        bbox = shape.bounding_box()
        size = bbox.size
        dims = {
            "x": _round_mm(size.X),
            "y": _round_mm(size.Y),
            "z": _round_mm(size.Z),
        }
        return dims
    except Exception:
        return None


def _extract_build123d_shape(raw_result: Any) -> Any:
    """Normalize `result` from a build123d script into a Shape/Part/Compound."""
    from build123d import Compound, Shape

    if raw_result is None:
        raise CadCliError(
            "Script must assign a build123d Part, Compound, BuildPart, Shape, or Solid to `result`."
        )

    # Context managers such as BuildPart / BuildSketch / BuildLine.
    for attr in ("part", "sketch", "line"):
        if hasattr(raw_result, attr) and not isinstance(raw_result, Shape):
            extracted = getattr(raw_result, attr)
            if isinstance(extracted, Shape):
                return extracted

    if isinstance(raw_result, Shape):
        return raw_result

    if isinstance(raw_result, (list, tuple)):
        shapes = [item for item in raw_result if isinstance(item, Shape)]
        if shapes:
            return Compound(children=shapes)

    raise CadCliError(
        f"Unsupported `result` type {type(raw_result).__name__}: expected build123d Part, Compound, BuildPart, Shape, or Solid."
    )


def _extract_parts_from_shape(shape: Any) -> tuple[list[dict[str, Any]], list[tuple[str, Any]]]:
    """Extract part metadata and named child shapes for assembly export."""
    from build123d import Compound

    candidate_shapes: list[Any] = []
    if isinstance(shape, Compound):
        children = list(getattr(shape, "children", []) or [])
        if children:
            candidate_shapes = children
        else:
            solids = list(shape.solids()) if hasattr(shape, "solids") else []
            candidate_shapes = solids if solids else [shape]
    else:
        solids = list(shape.solids()) if hasattr(shape, "solids") else []
        candidate_shapes = solids if len(solids) > 1 else [shape]

    parts_meta: list[dict[str, Any]] = []
    named_shapes: list[tuple[str, Any]] = []
    seen_ids: set[str] = set()

    for idx, child in enumerate(candidate_shapes):
        raw_label = getattr(child, "label", None)
        if isinstance(raw_label, str) and raw_label.strip():
            name = raw_label.strip()
        elif len(candidate_shapes) == 1:
            name = "model"
        else:
            name = f"part_{idx + 1}"

        part_id = _sanitize_part_id(name, idx, seen_ids)
        bounds = _shape_bounds_mm(child)
        entry: dict[str, Any] = {"id": part_id, "name": name}
        if bounds is not None:
            entry["boundsMm"] = bounds
        parts_meta.append(entry)
        named_shapes.append((part_id, child))

    return parts_meta, named_shapes


def _read_joints(raw: Any, parts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Check the script's optional `JOINTS` list and name its parts by id."""
    if raw is None:
        return []
    if not isinstance(raw, (list, tuple)) or len(raw) > 100:
        raise CadCliError("JOINTS must be a list of at most 100 movements.")
    ids = {p["id"]: p["id"] for p in parts}
    ids.update({p["name"]: p["id"] for p in parts if p["name"] not in ids})
    out: list[dict[str, Any]] = []
    for n, joint in enumerate(raw):
        where = f"JOINTS[{n}]"
        try:
            kind = joint["type"]
            names = [joint["parts"]] if isinstance(joint["parts"], str) else list(joint["parts"])
            origin = [float(v) for v in tuple(joint.get("origin", (0, 0, 0)))]
            axis = [float(v) for v in tuple(joint["axis"])]
            low, high = float(joint.get("min", 0)), float(joint["max"])
            label = str(joint.get("name") or names[0])[:200]
        except Exception as exc:
            raise CadCliError(f"{where} needs type, parts, axis and max ({type(exc).__name__}: {exc}).") from exc
        if kind not in ("hinge", "slide"):
            raise CadCliError(f"{where} type must be 'hinge' or 'slide'.")
        missing = [name for name in names if name not in ids]
        if not names or missing:
            raise CadCliError(f"{where} names parts the model does not have: {missing}. Parts: {sorted(ids)}")
        numbers = [*origin, *axis, low, high]
        if len(origin) != 3 or len(axis) != 3 or not all(math.isfinite(v) for v in numbers) or not any(axis):
            raise CadCliError(f"{where} origin and axis must be three finite numbers, and axis not zero.")
        if not (low <= 0 <= high and low < high):
            raise CadCliError(f"{where} needs min <= 0 <= max: 0 is the pose you modelled.")
        out.append(
            {"name": label, "type": kind, "parts": [ids[name] for name in names],
             "origin": origin, "axis": axis, "min": low, "max": high}
        )
    return out


def _read_steps(raw: Any, parts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Check the script's optional `STEPS` (assembly order) and name its parts by id."""
    if raw is None:
        return []
    if not isinstance(raw, (list, tuple)) or len(raw) > 100:
        raise CadCliError("STEPS must be a list of at most 100 build steps.")
    ids = {p["id"]: p["id"] for p in parts}
    ids.update({p["name"]: p["id"] for p in parts if p["name"] not in ids})
    out: list[dict[str, Any]] = []
    for n, step in enumerate(raw):
        where = f"STEPS[{n}]"
        try:
            names = [step["parts"]] if isinstance(step["parts"], str) else list(step["parts"])
            label = str(step.get("name") or f"Step {n + 1}")[:200]
        except Exception as exc:
            raise CadCliError(f"{where} needs parts ({type(exc).__name__}: {exc}).") from exc
        missing = [name for name in names if name not in ids]
        if not names or missing:
            raise CadCliError(f"{where} names parts the model does not have: {missing}. Parts: {sorted(ids)}")
        out.append({"name": label, "parts": [ids[name] for name in names]})
    return out


def _tessellate_shape_to_trimesh(shape: Any, tolerance: float = 0.1) -> Any:
    """Convert a build123d Shape into a trimesh.Trimesh."""
    import numpy as np
    import trimesh
    from build123d import export_stl

    if hasattr(shape, "tessellate"):
        try:
            verts, tris = shape.tessellate(tolerance)
            if verts and tris:
                v_arr = np.asarray([(float(v.X), float(v.Y), float(v.Z)) for v in verts], dtype=np.float64)
                f_arr = np.asarray(tris, dtype=np.int64)
                if len(v_arr) > 0 and len(f_arr) > 0:
                    return trimesh.Trimesh(vertices=v_arr, faces=f_arr, process=False)
        except Exception:
            pass

    # Fallback via temporary STL in /tmp
    with tempfile.NamedTemporaryFile(suffix=".stl", delete=False) as tmp:
        tmp_path = Path(tmp.name)
    try:
        export_stl(shape, str(tmp_path))
        loaded = trimesh.load(str(tmp_path), force="mesh")
        if isinstance(loaded, trimesh.Scene):
            return loaded.dump(concatenate=True)
        return loaded
    finally:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass


def _build_scene_from_named_shapes(named_shapes: list[tuple[str, Any]], fallback_stl: Path | None = None) -> Any:
    """Create a named trimesh.Scene from build123d parts (or fallback STL)."""
    import trimesh

    scene = trimesh.Scene()
    for part_id, sub_shape in named_shapes:
        try:
            mesh = _tessellate_shape_to_trimesh(sub_shape)
            if mesh is not None and hasattr(mesh, "faces") and len(mesh.faces) > 0:
                scene.add_geometry(mesh, node_name=part_id, geom_name=part_id)
        except Exception:
            continue

    if len(scene.geometry) == 0 and fallback_stl is not None and fallback_stl.is_file():
        loaded = trimesh.load(str(fallback_stl), force="scene")
        if isinstance(loaded, trimesh.Scene):
            return loaded
        scene.add_geometry(loaded, node_name="model", geom_name="model")

    return scene


def _count_scene_triangles(scene: Any) -> int:
    total = 0
    if hasattr(scene, "geometry") and isinstance(scene.geometry, dict):
        # Count per geometry instance in graph if available, else sum unique geometries.
        nodes_geom = getattr(scene.graph, "nodes_geometry", None)
        if nodes_geom:
            for node_name in nodes_geom:
                try:
                    _, geom_name = scene.graph[node_name]
                    geom = scene.geometry.get(geom_name)
                    if geom is not None and hasattr(geom, "faces") and geom.faces is not None:
                        total += int(len(geom.faces))
                except Exception:
                    continue
        if total == 0:
            for geom in scene.geometry.values():
                if hasattr(geom, "faces") and geom.faces is not None:
                    total += int(len(geom.faces))
    elif hasattr(scene, "faces") and scene.faces is not None:
        total = int(len(scene.faces))
    return max(0, total)


def _extract_scene_meta(scene: Any) -> tuple[dict[str, float] | None, list[dict[str, Any]], int]:
    """Extract boundsMm, parts, and triangleCount from a trimesh.Scene."""
    bounds_mm: dict[str, float] | None = None
    try:
        extents = scene.extents
        if extents is not None and len(extents) == 3:
            bounds_mm = {
                "x": _round_mm(extents[0]),
                "y": _round_mm(extents[1]),
                "z": _round_mm(extents[2]),
            }
    except Exception:
        bounds_mm = None

    parts: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    geometries = getattr(scene, "geometry", {})
    if isinstance(geometries, dict):
        for idx, (geom_name, geom) in enumerate(geometries.items()):
            name = str(geom_name).strip() or f"part_{idx + 1}"
            part_id = _sanitize_part_id(name, idx, seen_ids)
            entry: dict[str, Any] = {"id": part_id, "name": name}
            try:
                g_extents = geom.extents
                if g_extents is not None and len(g_extents) == 3:
                    entry["boundsMm"] = {
                        "x": _round_mm(g_extents[0]),
                        "y": _round_mm(g_extents[1]),
                        "z": _round_mm(g_extents[2]),
                    }
            except Exception:
                pass
            parts.append(entry)

    if not parts:
        entry = {"id": "model", "name": "model"}
        if bounds_mm is not None:
            entry["boundsMm"] = bounds_mm
        parts.append(entry)

    triangle_count = _count_scene_triangles(scene)
    return bounds_mm, parts, triangle_count


def _is_valid_glb_file(path: Path) -> bool:
    if not path.is_file():
        return False
    size = path.stat().st_size
    if size < 12 or size > MAX_INPUT_BYTES:
        return False
    with path.open("rb") as fh:
        return fh.read(4) == b"glTF"


def _write_3mf_from_scene(scene: Any, dest_path: Path) -> None:
    """Export a trimesh.Scene to a valid 3MF OPC ZIP package."""
    # First try trimesh's native 3MF exporter when available.
    try:
        exported = scene.export(file_type="3mf")
        if isinstance(exported, (bytes, bytearray)) and len(exported) >= 4 and exported[:4] == b"PK\x03\x04":
            dest_path.write_bytes(bytes(exported))
            return
    except Exception:
        pass

    # Clean-room Core 3MF 1.2.3 XML + ZIP writer.
    content_types_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n'
        '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n'
        '  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>\n'
        '</Types>\n'
    )
    rels_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
        '  <Relationship Target="/3D/3dmodel.model" Id="rel0" '
        'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n'
        '</Relationships>\n'
    )

    model_el = ET.Element(
        "model",
        attrib={
            "unit": "millimeter",
            "xml:lang": "en-US",
            "xmlns": "http://schemas.microsoft.com/3dmanufacturing/core/2015/02",
        },
    )
    resources_el = ET.SubElement(model_el, "resources")
    build_el = ET.SubElement(model_el, "build")

    obj_id = 1
    geometries = getattr(scene, "geometry", {})
    items = list(geometries.items()) if isinstance(geometries, dict) else [("model", scene)]
    for name, geom in items:
        vertices = getattr(geom, "vertices", None)
        faces = getattr(geom, "faces", None)
        if vertices is None or faces is None or len(vertices) == 0 or len(faces) == 0:
            continue

        obj_el = ET.SubElement(
            resources_el,
            "object",
            attrib={"id": str(obj_id), "type": "model", "name": str(name)},
        )
        mesh_el = ET.SubElement(obj_el, "mesh")
        verts_el = ET.SubElement(mesh_el, "vertices")
        for v in vertices:
            ET.SubElement(
                verts_el,
                "vertex",
                attrib={
                    "x": f"{float(v[0]):.6f}",
                    "y": f"{float(v[1]):.6f}",
                    "z": f"{float(v[2]):.6f}",
                },
            )
        tris_el = ET.SubElement(mesh_el, "triangles")
        for f in faces:
            ET.SubElement(
                tris_el,
                "triangle",
                attrib={
                    "v1": str(int(f[0])),
                    "v2": str(int(f[1])),
                    "v3": str(int(f[2])),
                },
            )
        ET.SubElement(build_el, "item", attrib={"objectid": str(obj_id)})
        obj_id += 1

    model_bytes = b'<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(model_el, encoding="utf-8")

    with zipfile.ZipFile(dest_path, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types_xml)
        zf.writestr("_rels/.rels", rels_xml)
        zf.writestr("3D/3dmodel.model", model_bytes)


def _export_shape_to_glb(shape: Any, glb_path: Path, fallback_scene: Any) -> None:
    """Export named trimesh.Scene directly to binary glTF (.glb) in millimeters.

    Avoids `build123d.export_gltf`, which scales millimeter geometry by 0.001x
    into meters and splits each B-Rep face into separate mesh primitives
    (breaking viewer camera framing, 3D pinning, sectioning, and Explode).
    """
    _ = shape
    if fallback_scene is None:
        raise CadCliError("Failed to export valid binary glTF (.glb) geometry: empty scene.")

    glb_bytes = fallback_scene.export(file_type="glb")
    if (
        not isinstance(glb_bytes, (bytes, bytearray))
        or len(glb_bytes) < 20
        or glb_bytes[:4] != b"glTF"
        or int.from_bytes(glb_bytes[4:8], "little") != 2
    ):
        raise CadCliError("Failed to export valid binary glTF (.glb) geometry.")
    if len(glb_bytes) > MAX_OUTPUT_FILE_BYTES:
        raise CadCliError(f"Exported GLB exceeds {MAX_OUTPUT_FILE_BYTES} byte limit.")
    glb_path.write_bytes(bytes(glb_bytes))


def _validate_3mf_zip(path: Path) -> None:
    """Guard against 3MF zip bombs and zip-slip entries before trimesh loads."""
    try:
        with zipfile.ZipFile(path, mode="r") as zf:
            infos = zf.infolist()
            if len(infos) > MAX_3MF_ZIP_ENTRIES:
                raise CadCliError(
                    f"3MF archive has too many entries ({len(infos)} > {MAX_3MF_ZIP_ENTRIES}).",
                    exit_code=2,
                )
            total_uncompressed = 0
            for info in infos:
                name = info.filename
                if name.startswith("/") or name.startswith("\\") or ".." in Path(name).parts:
                    raise CadCliError("3MF archive contains unsafe entry path.", exit_code=2)
                total_uncompressed += max(0, int(info.file_size))
                if total_uncompressed > MAX_3MF_UNCOMPRESSED_BYTES:
                    raise CadCliError("3MF archive uncompressed size exceeds limit.", exit_code=2)
    except zipfile.BadZipFile as exc:
        raise CadCliError("Invalid 3MF ZIP archive.", exit_code=2) from exc


# Same order as the viewer's part colours, so the agent and the person name them alike.
_PART_COLOURS = [
    ("blue", (0x6F, 0x9C, 0xEB)), ("orange", (0xE8, 0xA0, 0x4C)), ("green", (0x5C, 0xBF, 0x8A)),
    ("red", (0xD9, 0x74, 0x7C)), ("purple", (0xA9, 0x8B, 0xE0)), ("teal", (0x4F, 0xB8, 0xC4)),
    ("yellow", (0xC9, 0xB4, 0x58)), ("brown", (0xB3, 0x88, 0x6A)),
]
# Where the eye is for each quarter of the picture (Z is up).
_PREVIEW_VIEWS = [(1.0, -1.0, 0.8), (0.0, -1.0, 0.0), (0.0, 0.0, 1.0), (1.0, 0.0, 0.0)]
_PREVIEW_PANE_PX = 400
MAX_PREVIEW_TRIANGLES = 1_000_000
MAX_OVERLAP_PAIRS = 300
OVERLAP_BUDGET_S = 10.0


def _find_overlaps(named_shapes: list[tuple[str, Any]]) -> tuple[list[dict[str, Any]], int]:
    """Exact shared volume between parts whose boxes meet, and how many pairs went unchecked."""
    boxes = [shape.bounding_box() for _, shape in named_shapes]
    started = time.monotonic()
    overlaps: list[dict[str, Any]] = []
    checked = skipped = 0
    for i, (first, shape_a) in enumerate(named_shapes):
        for j in range(i + 1, len(named_shapes)):
            a, b = boxes[i], boxes[j]
            if (
                a.max.X <= b.min.X or b.max.X <= a.min.X
                or a.max.Y <= b.min.Y or b.max.Y <= a.min.Y
                or a.max.Z <= b.min.Z or b.max.Z <= a.min.Z
            ):
                continue
            if checked >= MAX_OVERLAP_PAIRS or time.monotonic() - started > OVERLAP_BUDGET_S:
                skipped += 1
                continue
            checked += 1
            second, shape_b = named_shapes[j]
            try:
                common = shape_a.intersect(shape_b)
                pieces = [] if common is None else common if isinstance(common, list) else [common]
                volume = sum(float(solid.volume) for piece in pieces for solid in piece.solids())
            except Exception:
                skipped += 1
                continue
            if volume > 0.001:
                overlaps.append({"a": first, "b": second, "volumeMm3": round(volume, 3)})
    return overlaps, skipped


def _draw_view(tris: Any, colours: Any, eye: tuple[float, float, float]) -> Any:
    """Flat-shaded orthographic z-buffer drawing of triangles (n, 3, 3) as seen from `eye`."""
    import numpy as np

    size = _PREVIEW_PANE_PX
    forward = np.asarray(eye) / np.linalg.norm(eye)
    up = np.array([0.0, 1.0, 0.0]) if abs(forward[2]) > 0.99 else np.array([0.0, 0.0, 1.0])
    right = np.cross(up, forward)
    right /= np.linalg.norm(right)
    up = np.cross(forward, right)
    view = tris @ np.stack([right, up, forward], axis=1)

    low = view.reshape(-1, 3).min(axis=0)
    high = view.reshape(-1, 3).max(axis=0)
    scale = (size * 0.9) / max(float((high - low)[:2].max()), 1e-9)
    mid = (low + high) / 2
    px = (view[:, :, 0] - mid[0]) * scale + size / 2
    py = size / 2 - (view[:, :, 1] - mid[1]) * scale
    depth = view[:, :, 2]

    normals = np.cross(tris[:, 1] - tris[:, 0], tris[:, 2] - tris[:, 0])
    normals /= np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-12)
    light = forward + 0.5 * up - 0.3 * right
    light /= np.linalg.norm(light)
    shade = 0.45 + 0.55 * np.abs(normals @ light)

    x0, y0 = np.floor(px.min(axis=1)).astype(int), np.floor(py.min(axis=1)).astype(int)
    span = np.maximum(np.ceil(px.max(axis=1)) - x0, np.ceil(py.max(axis=1)) - y0).astype(int) + 1
    bucket = 2 ** np.ceil(np.log2(span)).astype(int)
    area = (px[:, 1] - px[:, 0]) * (py[:, 2] - py[:, 0]) - (px[:, 2] - px[:, 0]) * (py[:, 1] - py[:, 0])

    zbuffer = np.full(size * size, -np.inf)
    image = np.full((size * size, 3), 255, dtype=np.uint8)
    # Triangles of a like size are drawn together so numpy does the pixel loop.
    for width in np.unique(bucket):
        members = np.nonzero((bucket == width) & (np.abs(area) > 1e-9))[0]
        step = max(1, 2_000_000 // int(width * width))
        ox, oy = [o.ravel() for o in np.meshgrid(np.arange(width), np.arange(width))]
        for start in range(0, len(members), step):
            ids = members[start : start + step]
            x = x0[ids, None] + ox[None, :]
            y = y0[ids, None] + oy[None, :]
            cx, cy = x + 0.5, y + 0.5
            ax, ay = px[ids], py[ids]
            w = [
                ((ax[:, j, None] - cx) * (ay[:, k, None] - cy) - (ax[:, k, None] - cx) * (ay[:, j, None] - cy))
                / area[ids, None]
                for j, k in ((1, 2), (2, 0), (0, 1))
            ]
            inside = (w[0] >= -1e-6) & (w[1] >= -1e-6) & (w[2] >= -1e-6)
            inside &= (x >= 0) & (x < size) & (y >= 0) & (y < size)
            z = sum(w[c] * depth[ids, c, None] for c in range(3))
            pixel = (y * size + x)[inside]
            found = z[inside]
            colour = np.broadcast_to((colours[ids] * shade[ids, None])[:, None, :], x.shape + (3,))[inside]
            np.maximum.at(zbuffer, pixel, found)
            front = found >= zbuffer[pixel]
            image[pixel[front]] = colour[front].astype(np.uint8)
    return image.reshape(size, size, 3)


def _write_preview_png(scene: Any, path: Path) -> list[dict[str, str]]:
    """Four views of the model in one PNG; returns which colour each part was drawn in."""
    import numpy as np

    tris, colours, legend = [], [], []
    for index, (name, geom) in enumerate(scene.geometry.items()):
        part = np.asarray(geom.triangles, dtype=np.float64)
        colour_name, rgb = _PART_COLOURS[index % len(_PART_COLOURS)]
        tris.append(part)
        colours.append(np.tile(np.asarray(rgb, dtype=np.float64), (len(part), 1)))
        legend.append({"id": str(name), "colour": colour_name})
    all_tris = np.concatenate(tris)
    if not 0 < len(all_tris) <= MAX_PREVIEW_TRIANGLES:
        return []
    all_colours = np.concatenate(colours)
    panes = [_draw_view(all_tris, all_colours, eye) for eye in _PREVIEW_VIEWS]
    image = np.vstack([np.hstack(panes[:2]), np.hstack(panes[2:])])
    image[_PREVIEW_PANE_PX - 1 : _PREVIEW_PANE_PX + 1, :] = 160
    image[:, _PREVIEW_PANE_PX - 1 : _PREVIEW_PANE_PX + 1] = 160

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    height, width = image.shape[:2]
    rows = b"".join(b"\x00" + row.tobytes() for row in image)
    path.write_bytes(
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(rows, 6))
        + chunk(b"IEND", b"")
    )
    return legend


def _review_model(
    out_dir: Path, scene: Any, named_shapes: list[tuple[str, Any]] | None
) -> dict[str, Any]:
    """Extra facts for the agent. Never fails the build: whatever cannot be worked out is left out."""
    review: dict[str, Any] = {}
    try:
        if named_shapes is not None:
            parts = []
            for part_id, shape in named_shapes:
                box = shape.bounding_box()
                parts.append(
                    {
                        "id": part_id,
                        "minMm": [round(box.min.X, 3), round(box.min.Y, 3), round(box.min.Z, 3)],
                        "maxMm": [round(box.max.X, 3), round(box.max.Y, 3), round(box.max.Z, 3)],
                        "volumeMm3": round(float(shape.volume), 3),
                    }
                )
            review["parts"] = parts
            review["overlaps"], review["overlapPairsSkipped"] = _find_overlaps(named_shapes)
    except Exception as exc:
        print(f"cad-runner: part check failed ({type(exc).__name__}): {exc}", file=sys.stderr)
    try:
        legend = _write_preview_png(scene, out_dir / "preview.png")
        if legend:
            review["colours"] = legend
    except Exception as exc:
        print(f"cad-runner: picture failed ({type(exc).__name__}): {exc}", file=sys.stderr)
    return review


def _write_meta_json(
    out_dir: Path,
    bounds_mm: dict[str, float] | None,
    parts: list[dict[str, Any]],
    triangle_count: int,
    review: dict[str, Any] | None = None,
    joints: list[dict[str, Any]] | None = None,
    steps: list[dict[str, Any]] | None = None,
) -> None:
    meta: dict[str, Any] = {
        "boundsMm": bounds_mm if bounds_mm is not None else {"x": 0.0, "y": 0.0, "z": 0.0},
        "parts": parts,
        "triangleCount": max(0, int(triangle_count)),
    }
    if review:
        meta["review"] = review
    if joints is not None:
        meta["joints"] = joints
    if steps:
        meta["steps"] = steps
    meta_path = out_dir / "meta.json"
    meta_path.write_text(json.dumps(meta, indent=2, allow_nan=False) + "\n", encoding="utf-8")


class _BoundedReader:
    """File-like wrapper capping total bytes read from a stdio tar stream."""

    def __init__(self, raw: BinaryIO, max_bytes: int) -> None:
        self._raw = raw
        self._max_bytes = max_bytes
        self._read = 0

    def read(self, size: int = -1) -> bytes:
        remaining = self._max_bytes - self._read + 1
        if remaining <= 0:
            raise CadCliError(
                f"Input tar stream exceeds {self._max_bytes} byte limit.",
                exit_code=2,
            )
        to_read = remaining if size is None or size < 0 else min(size, remaining)
        chunk = self._raw.read(to_read)
        self._read += len(chunk)
        if self._read > self._max_bytes:
            raise CadCliError(
                f"Input tar stream exceeds {self._max_bytes} byte limit.",
                exit_code=2,
            )
        return chunk


def _sanitize_tar_member_name(raw_name: str) -> str:
    """Validate a flat input tar entry name strictly inside `/work`."""
    if not isinstance(raw_name, str) or not raw_name:
        raise CadCliError("Input tar contains empty entry name.", exit_code=2)
    if _has_control_chars(raw_name) or "\\" in raw_name:
        raise CadCliError("Input tar entry contains forbidden characters.", exit_code=2)
    cleaned = raw_name[2:] if raw_name.startswith("./") else raw_name
    if not cleaned or cleaned in {".", ".."} or cleaned.startswith("/") or "/" in cleaned:
        raise CadCliError(f"Input tar entry path is forbidden: {raw_name!r}", exit_code=2)
    return cleaned


def _extract_stdin_tar(stream: BinaryIO, work_dir: Path = WORK_DIR) -> list[str]:
    """Extract a flat tar stream strictly into `work_dir`, rejecting traversal/symlinks/specials."""
    base_dir = work_dir.resolve()
    if base_dir.is_symlink() or not base_dir.is_dir():
        raise CadCliError("Workspace directory /work is unavailable.", exit_code=2)

    bounded = _BoundedReader(stream, MAX_STDIO_INPUT_TAR_BYTES)
    extracted: list[str] = []
    seen: set[str] = set()
    total_extracted = 0

    try:
        with tarfile.open(fileobj=bounded, mode="r|*") as tf:
            for member in tf:
                if len(extracted) >= MAX_STDIO_TAR_ENTRIES:
                    raise CadCliError(
                        f"Input tar contains too many entries (max {MAX_STDIO_TAR_ENTRIES}).",
                        exit_code=2,
                    )
                if member.issym() or member.islnk() or not member.isreg():
                    raise CadCliError(
                        f"Input tar entry {member.name!r} must be a regular file (symlinks and special files are forbidden).",
                        exit_code=2,
                    )
                clean_name = _sanitize_tar_member_name(member.name)
                if clean_name in seen:
                    raise CadCliError(f"Duplicate input tar entry: {clean_name!r}", exit_code=2)
                seen.add(clean_name)

                if member.size < 0 or member.size > MAX_INPUT_BYTES:
                    raise CadCliError(
                        f"Input tar entry {clean_name!r} exceeds {MAX_INPUT_BYTES} byte limit.",
                        exit_code=2,
                    )
                total_extracted += member.size
                if total_extracted > MAX_STDIO_INPUT_TAR_BYTES:
                    raise CadCliError("Input tar total extracted size exceeds limit.", exit_code=2)

                dest = resolve_work_path(clean_name, base_dir)
                if dest.exists() or dest.is_symlink():
                    raise CadCliError(
                        f"Refusing to overwrite existing workspace file: {clean_name!r}",
                        exit_code=2,
                    )

                src = tf.extractfile(member)
                if src is None:
                    raise CadCliError(f"Unable to read input tar entry: {clean_name!r}", exit_code=2)

                written = 0
                flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
                fd = os.open(dest, flags, 0o600)
                try:
                    with os.fdopen(fd, "wb") as out_fh:
                        while True:
                            chunk = src.read(65_536)
                            if not chunk:
                                break
                            written += len(chunk)
                            if written > MAX_INPUT_BYTES:
                                raise CadCliError(
                                    f"Input tar entry {clean_name!r} exceeds {MAX_INPUT_BYTES} byte limit.",
                                    exit_code=2,
                                )
                            out_fh.write(chunk)
                except Exception:
                    try:
                        dest.unlink(missing_ok=True)
                    except OSError:
                        pass
                    raise
                extracted.append(clean_name)
    except CadCliError:
        raise
    except (tarfile.TarError, EOFError, OSError) as exc:
        raise CadCliError(f"Invalid input tar stream: {exc}", exit_code=2) from exc

    if not extracted:
        raise CadCliError("Input tar stream contained no files.", exit_code=2)
    return extracted


def _write_out_tar(out_dir: Path, stream: BinaryIO) -> int:
    """Stream regular files in `out_dir` as a bounded USTAR tar archive to `stream`."""
    if out_dir.is_symlink() or not out_dir.is_dir():
        raise CadCliError("CAD output directory /work/out is missing or invalid.")

    entries = sorted(out_dir.iterdir(), key=lambda p: p.name)
    file_specs: list[tuple[str, Path, int]] = []
    total_tar_bytes = 1024  # Two 512-byte EOF blocks

    for entry in entries:
        try:
            st = os.lstat(entry)
        except OSError as exc:
            raise CadCliError(f"Failed to inspect output file {entry.name!r}: {exc}") from exc

        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            raise CadCliError(
                f"CAD output {entry.name!r} must be a regular file (symlinks are forbidden)."
            )
        if (
            _has_control_chars(entry.name)
            or "/" in entry.name
            or "\\" in entry.name
            or entry.name in {".", ".."}
        ):
            raise CadCliError(f"Unsafe CAD output filename: {entry.name!r}")

        max_bytes = MAX_META_JSON_BYTES if entry.name == "meta.json" else MAX_OUTPUT_FILE_BYTES
        if st.st_size <= 0:
            raise CadCliError(f"CAD output {entry.name!r} is empty.")
        if st.st_size > max_bytes:
            raise CadCliError(f"CAD output {entry.name!r} exceeds {max_bytes} byte limit.")

        padded = ((st.st_size + 511) // 512) * 512
        total_tar_bytes += 512 + padded
        if total_tar_bytes > MAX_STDIO_OUTPUT_TAR_BYTES:
            raise CadCliError(
                f"Combined CAD output tar exceeds {MAX_STDIO_OUTPUT_TAR_BYTES} byte limit."
            )
        file_specs.append((entry.name, entry, st.st_size))

    if not file_specs:
        raise CadCliError("CAD runner produced no output files in /work/out.")

    written_files = 0
    with tarfile.open(fileobj=stream, mode="w|", format=tarfile.USTAR_FORMAT) as tf:
        for name, path, size in file_specs:
            info = tarfile.TarInfo(name=name)
            info.size = size
            info.mode = 0o644
            info.mtime = 0
            info.uid = 0
            info.gid = 0
            info.uname = ""
            info.gname = ""
            info.type = tarfile.REGTYPE
            flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
            fd = os.open(path, flags)
            with os.fdopen(fd, "rb") as src:
                tf.addfile(info, src)
            written_files += 1
    stream.flush()
    return written_files


def cmd_build(work_dir: Path = WORK_DIR) -> None:
    """Execute `/work/script.py` with optional `/work/params.json` and export CAD artifacts."""
    from build123d import export_step, export_stl

    script_path = resolve_work_path("script.py", work_dir)
    if not script_path.is_file():
        raise CadCliError("Missing /work/script.py.", exit_code=2)
    if script_path.stat().st_size > MAX_SCRIPT_CHARS * 4:
        raise CadCliError(f"/work/script.py exceeds {MAX_SCRIPT_CHARS} character limit.", exit_code=2)

    script_source = script_path.read_text(encoding="utf-8")
    if not script_source.strip():
        raise CadCliError("/work/script.py is empty.", exit_code=2)
    if len(script_source) > MAX_SCRIPT_CHARS:
        raise CadCliError(f"/work/script.py exceeds {MAX_SCRIPT_CHARS} character limit.", exit_code=2)

    params: dict[str, float] = {}
    params_path = resolve_work_path("params.json", work_dir)
    if params_path.is_file():
        if params_path.stat().st_size > MAX_META_JSON_BYTES:
            raise CadCliError("params.json exceeds 1 MiB size limit.", exit_code=2)
        try:
            raw_params = json.loads(params_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise CadCliError(f"Invalid JSON in params.json: {exc.msg}", exit_code=2) from exc
        params = validate_params(raw_params)

    namespace: dict[str, Any] = {
        "__name__": "__main__",
        "__file__": str(script_path),
        "PARAMS": dict(params),
    }
    for key, value in params.items():
        if is_safe_param_identifier(key):
            namespace[key] = value

    try:
        compiled = compile(script_source, str(script_path), "exec")
        exec(compiled, namespace, namespace)  # noqa: S102 — executed inside hardened --network=none container
    except CadCliError:
        raise
    except Exception as exc:
        raise CadCliError(f"build123d script error ({type(exc).__name__}): {exc}") from exc

    shape = _extract_build123d_shape(namespace.get("result"))

    out_dir = resolve_work_path(OUT_SUBDIR, work_dir)
    if out_dir.is_symlink():
        raise CadCliError("Output directory /work/out must not be a symlink.")
    out_dir.mkdir(parents=True, exist_ok=True)

    step_path = out_dir / "model.step"
    stl_path = out_dir / "model.stl"
    threemf_path = out_dir / "model.3mf"
    glb_path = out_dir / "model.glb"

    export_step(shape, str(step_path))
    export_stl(shape, str(stl_path))

    bounds_mm = _shape_bounds_mm(shape)
    parts_meta, named_shapes = _extract_parts_from_shape(shape)
    scene = _build_scene_from_named_shapes(named_shapes, fallback_stl=stl_path)

    _export_shape_to_glb(shape, glb_path, scene)
    _write_3mf_from_scene(scene, threemf_path)

    triangle_count = _count_scene_triangles(scene)
    if triangle_count == 0:
        import trimesh

        try:
            loaded_glb = trimesh.load(str(glb_path), force="scene")
            triangle_count = _count_scene_triangles(loaded_glb)
        except Exception:
            pass

    review = _review_model(out_dir, scene, named_shapes)
    joints = _read_joints(namespace.get("JOINTS"), parts_meta)
    steps = _read_steps(namespace.get("STEPS"), parts_meta)
    _write_meta_json(out_dir, bounds_mm, parts_meta, triangle_count, review, joints, steps)


def cmd_convert(input_filename: str, work_dir: Path = WORK_DIR) -> None:
    """Convert an input `.step`/`.stp`/`.stl`/`.3mf`/`.glb` inside `/work` to GLB + meta.json."""
    input_path = resolve_work_path(input_filename, work_dir)
    ext = input_path.suffix.lower()
    if ext not in ALLOWED_INPUT_EXTENSIONS:
        raise CadCliError(f"Unsupported CAD input extension: {ext or '(none)'}", exit_code=2)
    if not input_path.is_file():
        raise CadCliError("Input CAD file does not exist inside /work.", exit_code=2)
    file_size = input_path.stat().st_size
    if file_size <= 0:
        raise CadCliError("Input CAD file is empty.", exit_code=2)
    if file_size > MAX_INPUT_BYTES:
        raise CadCliError(f"Input CAD file exceeds {MAX_INPUT_BYTES} byte limit.", exit_code=2)

    out_dir = resolve_work_path(OUT_SUBDIR, work_dir)
    if out_dir.is_symlink():
        raise CadCliError("Output directory /work/out must not be a symlink.")
    out_dir.mkdir(parents=True, exist_ok=True)
    glb_path = out_dir / "model.glb"

    if ext in {".step", ".stp"}:
        from build123d import import_step
        import trimesh

        shape = import_step(str(input_path))
        bounds_mm = _shape_bounds_mm(shape)
        parts_meta, named_shapes = _extract_parts_from_shape(shape)
        scene = _build_scene_from_named_shapes(named_shapes)
        _export_shape_to_glb(shape, glb_path, scene)

        triangle_count = _count_scene_triangles(scene)
        if triangle_count == 0:
            try:
                loaded_glb = trimesh.load(str(glb_path), force="scene")
                triangle_count = _count_scene_triangles(loaded_glb)
            except Exception:
                pass
        review = _review_model(out_dir, scene, named_shapes)
        _write_meta_json(out_dir, bounds_mm, parts_meta, triangle_count, review)
        return

    if ext == ".3mf":
        _validate_3mf_zip(input_path)

    import trimesh

    loaded = trimesh.load(str(input_path), force="scene")
    if isinstance(loaded, trimesh.Scene):
        scene = loaded
    else:
        scene = trimesh.Scene()
        scene.add_geometry(loaded, node_name=input_path.stem or "model", geom_name=input_path.stem or "model")
    # A 3MF states its unit and trimesh keeps the raw numbers; everything downstream reads millimetres.
    if ext == ".3mf" and scene.units not in (None, "millimeter", "millimeters", "mm"):
        scene = scene.convert_units("millimeter")

    bounds_mm, parts_meta, triangle_count = _extract_scene_meta(scene)
    glb_bytes = scene.export(file_type="glb")
    if (
        not isinstance(glb_bytes, (bytes, bytearray))
        or len(glb_bytes) < 20
        or glb_bytes[:4] != b"glTF"
        or int.from_bytes(glb_bytes[4:8], "little") != 2
    ):
        raise CadCliError("Failed to export normalized binary glTF (.glb).")
    if len(glb_bytes) > MAX_OUTPUT_FILE_BYTES:
        raise CadCliError(f"Exported GLB exceeds {MAX_OUTPUT_FILE_BYTES} byte limit.")
    glb_path.write_bytes(bytes(glb_bytes))
    review = _review_model(out_dir, scene, None)
    _write_meta_json(out_dir, bounds_mm, parts_meta, triangle_count, review)


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="runner.py",
        description="MoreHelm sandboxed CAD build and conversion runner.",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)
    build_parser = subparsers.add_parser("build", help="Execute /work/script.py and export CAD files.")
    build_parser.add_argument(
        "--stdio",
        action="store_true",
        help="Read input tar from stdin into /work and write output tar of /work/out/* to stdout.",
    )
    convert_parser = subparsers.add_parser("convert", help="Convert a CAD file in /work to GLB.")
    convert_parser.add_argument(
        "--stdio",
        action="store_true",
        help="Read input tar from stdin into /work and write output tar of /work/out/* to stdout.",
    )
    convert_parser.add_argument("input_filename", help="Filename inside /work to convert.")
    return parser


def main(argv: list[str] | None = None, work_dir: Path = WORK_DIR) -> int:
    parser = build_arg_parser()
    try:
        args = parser.parse_args(argv)
        if getattr(args, "stdio", False):
            # Preserve the original stdout file descriptor exclusively for the binary
            # output tar stream; redirect Python & native library stdout to stderr so
            # script print() calls or C/C++ logs can never corrupt the tar header.
            sys.stdout.flush()
            sys.stderr.flush()
            orig_stdout = sys.stdout
            tar_fd = os.dup(1)
            try:
                os.dup2(2, 1)
                sys.stdout = sys.stderr
                _extract_stdin_tar(sys.stdin.buffer, work_dir)
                if args.command == "build":
                    cmd_build(work_dir)
                elif args.command == "convert":
                    cmd_convert(args.input_filename, work_dir)
                else:
                    raise CadCliError(f"Unknown command: {args.command}", exit_code=2)
                sys.stderr.flush()
                with os.fdopen(tar_fd, "wb", closefd=False) as tar_out:
                    _write_out_tar(resolve_work_path(OUT_SUBDIR, work_dir), tar_out)
            finally:
                try:
                    sys.stderr.flush()
                except Exception:
                    pass
                os.dup2(tar_fd, 1)
                os.close(tar_fd)
                sys.stdout = orig_stdout
            return 0

        if args.command == "build":
            cmd_build(work_dir)
        elif args.command == "convert":
            cmd_convert(args.input_filename, work_dir)
        else:
            raise CadCliError(f"Unknown command: {args.command}", exit_code=2)
        return 0
    except CadCliError as exc:
        print(f"cad-runner error: {exc}", file=sys.stderr)
        return exc.exit_code
    except SystemExit as exc:
        return int(exc.code) if isinstance(exc.code, int) else 2
    except Exception as exc:
        print(f"cad-runner unexpected error ({type(exc).__name__}): {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
