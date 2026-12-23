#!/usr/bin/env python3
"""Sandboxed CAD runner CLI for Overseeker.

Clean-room Apache-2.0 entrypoint executed inside a locked-down `--network=none`
container. Supports two subcommands:

  build
      Reads `/work/script.py` and optional `/work/params.json`, injects `PARAMS`
      and validated finite numeric globals into the script namespace, executes
      the script expecting `result` (Part, Compound, BuildPart, Shape, or
      Solid), and writes:
        /work/out/model.step
        /work/out/model.stl
        /work/out/model.3mf
        /work/out/model.glb
        /work/out/meta.json

  convert <input_filename>
      Imports `.step`/`.stp` (via `build123d.import_step`) or
      `.stl`/`.3mf`/`.glb` (via `trimesh`) from strictly inside `/work` and
      writes normalized `/work/out/model.glb` + `/work/out/meta.json`.
"""

from __future__ import annotations

import argparse
import json
import keyword
import math
import os
import re
import sys
import tempfile
import zipfile
from pathlib import Path
from typing import Any
import xml.etree.ElementTree as ET

WORK_DIR = Path("/work").resolve()
OUT_SUBDIR = "out"
ALLOWED_INPUT_EXTENSIONS = frozenset({".step", ".stp", ".stl", ".3mf", ".glb"})
MAX_INPUT_BYTES = 25 * 1024 * 1024
MAX_SCRIPT_CHARS = 200_000
MAX_PARAMS_COUNT = 200
MAX_3MF_ZIP_ENTRIES = 2_000
MAX_3MF_UNCOMPRESSED_BYTES = 100 * 1024 * 1024

_PARAM_ID_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,63}$")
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
    if name in {"PARAMS", "result"}:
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
        if not isinstance(key, str) or not _PARAM_ID_RE.match(key):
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
    """Export build123d Shape to binary glTF (.glb), falling back to trimesh."""
    try:
        from build123d import export_gltf

        export_gltf(shape, str(glb_path), binary=True)
        if _is_valid_glb_file(glb_path):
            return
    except Exception:
        pass

    glb_bytes = fallback_scene.export(file_type="glb")
    if not isinstance(glb_bytes, (bytes, bytearray)) or len(glb_bytes) < 12 or glb_bytes[:4] != b"glTF":
        raise CadCliError("Failed to export valid binary glTF (.glb) geometry.")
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


def _write_meta_json(
    out_dir: Path,
    bounds_mm: dict[str, float] | None,
    parts: list[dict[str, Any]],
    triangle_count: int,
) -> None:
    meta: dict[str, Any] = {
        "boundsMm": bounds_mm if bounds_mm is not None else {"x": 0.0, "y": 0.0, "z": 0.0},
        "parts": parts,
        "triangleCount": max(0, int(triangle_count)),
    }
    meta_path = out_dir / "meta.json"
    meta_path.write_text(json.dumps(meta, indent=2, allow_nan=False) + "\n", encoding="utf-8")


def cmd_build() -> None:
    """Execute `/work/script.py` with optional `/work/params.json` and export CAD artifacts."""
    from build123d import export_step, export_stl

    script_path = resolve_work_path("script.py")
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
    params_path = resolve_work_path("params.json")
    if params_path.is_file():
        if params_path.stat().st_size > 1 * 1024 * 1024:
            raise CadCliError("params.json exceeds 1 MiB size limit.", exit_code=2)
        try:
            raw_params = json.loads(params_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise CadCliError(f"Invalid JSON in params.json: {exc.msg}", exit_code=2) from exc
        params = validate_params(raw_params)

    out_dir = resolve_work_path(OUT_SUBDIR)
    out_dir.mkdir(parents=True, exist_ok=True)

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

    _write_meta_json(out_dir, bounds_mm, parts_meta, triangle_count)


def cmd_convert(input_filename: str) -> None:
    """Convert an input `.step`/`.stp`/`.stl`/`.3mf`/`.glb` inside `/work` to GLB + meta.json."""
    input_path = resolve_work_path(input_filename)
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

    out_dir = resolve_work_path(OUT_SUBDIR)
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
        _write_meta_json(out_dir, bounds_mm, parts_meta, triangle_count)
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

    bounds_mm, parts_meta, triangle_count = _extract_scene_meta(scene)
    glb_bytes = scene.export(file_type="glb")
    if not isinstance(glb_bytes, (bytes, bytearray)) or len(glb_bytes) < 12 or glb_bytes[:4] != b"glTF":
        raise CadCliError("Failed to export normalized binary glTF (.glb).")
    glb_path.write_bytes(bytes(glb_bytes))
    _write_meta_json(out_dir, bounds_mm, parts_meta, triangle_count)


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="runner.py",
        description="Overseeker sandboxed CAD build and conversion runner.",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)
    subparsers.add_parser("build", help="Execute /work/script.py and export CAD files.")
    convert_parser = subparsers.add_parser("convert", help="Convert a CAD file in /work to GLB.")
    convert_parser.add_argument("input_filename", help="Filename inside /work to convert.")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    try:
        args = parser.parse_args(argv)
        if args.command == "build":
            cmd_build()
        elif args.command == "convert":
            cmd_convert(args.input_filename)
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
