/**
 * Hand edits from the 3D viewer. They are added to the model's own build123d script, so they
 * survive parameter changes and the agent reads and keeps them like any other code.
 */
import { MAX_MODEL3D_EDITS, type Model3dEdit } from '@morehelm/shared'
import { BadRequestError } from './tenancy.js'

const NEW_PART_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/

export function parseHandEdits(raw: unknown, partIds: ReadonlyArray<string>): Model3dEdit[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_MODEL3D_EDITS) {
    throw new BadRequestError(`edits must be a list of 1 to ${MAX_MODEL3D_EDITS} changes`)
  }
  const parts = new Set(partIds)
  return raw.map((item: unknown): Model3dEdit => {
    const e = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>
    const num = (v: unknown, min: number, max: number): number => {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
        throw new BadRequestError(`each number must be between ${min} and ${max}`)
      }
      return v
    }
    const vec = (v: unknown, min: number, max: number): [number, number, number] => {
      if (!Array.isArray(v) || v.length !== 3) throw new BadRequestError('expected three numbers')
      return [num(v[0], min, max), num(v[1], min, max), num(v[2], min, max)]
    }
    const point = (v: unknown) => vec(v, -100_000, 100_000)
    const size = (v: unknown) => vec(v, 0.1, 10_000)
    const part = (): string => {
      if (typeof e.part !== 'string' || !parts.has(e.part)) {
        throw new BadRequestError(`the model has no part named ${JSON.stringify(e.part ?? null)}`)
      }
      return e.part
    }
    switch (e.op) {
      case 'move':
        return { op: 'move', part: part(), by: point(e.by) }
      case 'rotate':
        return { op: 'rotate', part: part(), deg: vec(e.deg, -360, 360) }
      case 'resize':
        return { op: 'resize', part: part(), size: size(e.size) }
      case 'add': {
        const { shape, name } = e
        if (shape !== 'box' && shape !== 'cylinder') throw new BadRequestError('shape must be box or cylinder')
        if (typeof name !== 'string' || !NEW_PART_NAME.test(name) || parts.has(name)) {
          throw new BadRequestError('a new shape needs its own name: letters, digits and underscores')
        }
        parts.add(name)
        return { op: 'add', shape, name, size: size(e.size), at: point(e.at) }
      }
      case 'hole': {
        const { axis } = e
        if (axis !== 'x' && axis !== 'y' && axis !== 'z') throw new BadRequestError('axis must be x, y or z')
        return {
          op: 'hole',
          part: part(),
          axis,
          diameter: num(e.diameter, 0.1, 10_000),
          at: point(e.at),
          depth: num(e.depth, 0, 10_000),
        }
      }
      default:
        throw new BadRequestError('unknown kind of change')
    }
  })
}

// Part ids are worked out the same way as in deploy/cad-runner/runner.py, so they match the viewer's.
const APPLY = String.raw`def _hand_edit(result, ops, joints):
    import re
    from build123d import Axis, Box, Compound, Cylinder, Location, Pos, Shape, Vector, scale
    for attr in ("part", "sketch", "line"):
        if not isinstance(result, Shape) and isinstance(getattr(result, attr, None), Shape):
            result = getattr(result, attr)
    if isinstance(result, (list, tuple)):
        result = Compound(children=[s for s in result if isinstance(s, Shape)])
    kids = list(result.children) if isinstance(result, Compound) else []
    if not kids:
        solids = list(result.solids())
        kids = solids if len(solids) > 1 or (solids and isinstance(result, Compound)) else [result]
    parts = {}
    for i, kid in enumerate(kids):
        name = (getattr(kid, "label", "") or "").strip() or ("model" if len(kids) == 1 else f"part_{i + 1}")
        base = re.sub(r"[^A-Za-z0-9_.-]+", "_", name).strip("_.-") or f"part_{i + 1}"
        key, n = base, 2
        while key in parts:
            key, n = f"{base}_{n}", n + 1
        parts[key] = [name, kid]
    for op in ops:
        if op["op"] == "add":
            size = op["size"]
            made = Box(*size) if op["shape"] == "box" else Cylinder(size[0] / 2, size[2])
            parts[op["name"]] = [op["name"], Pos(*op["at"]) * made]
            continue
        if op["part"] not in parts:
            raise ValueError(f"A hand edit names the part {op['part']}, which the script no longer makes.")
        name, shape = parts[op["part"]]
        if getattr(shape, "children", None):
            shape = Compound(shape.wrapped)
        colour = getattr(shape, "color", None)
        box = shape.bounding_box()
        c = box.center()
        # A joint follows its main part (the first one it names).
        mine = []
        for j in joints:
            main = j.get("parts") if isinstance(j, dict) else None
            if (main if isinstance(main, str) else (main or [None])[0]) in (op["part"], name):
                j.setdefault("origin", (0, 0, 0))
                mine.append(j)
        if op["op"] == "move":
            shape = shape.moved(Location(tuple(op["by"])))
            for j in mine:
                j["origin"] = tuple(Vector(*j["origin"]) + Vector(*op["by"]))
        elif op["op"] == "rotate":
            for axis, deg in zip(((1, 0, 0), (0, 1, 0), (0, 0, 1)), op["deg"]):
                if not deg:
                    continue
                shape = shape.rotate(Axis(c, axis), deg)
                for j in mine:
                    at = Vector(*j["origin"]) - c
                    j["origin"] = tuple(c + at.rotate(Axis((0, 0, 0), axis), deg))
                    j["axis"] = tuple(Vector(*j["axis"]).rotate(Axis((0, 0, 0), axis), deg))
        elif op["op"] == "resize":
            # The viewer sends sizes to 0.01 mm; an axis left alone must not be stretched by that rounding.
            f = [t / s if s > 1e-6 and abs(t - s) > 0.0051 else 1 for t, s in zip(op["size"], (box.size.X, box.size.Y, box.size.Z))]
            shape = scale(shape, by=tuple(f), about=c)
            for j in mine:
                at = Vector(*j["origin"]) - c
                j["origin"] = tuple(c + Vector(at.X * f[0], at.Y * f[1], at.Z * f[2]))
        elif op["op"] == "hole":
            i = "xyz".index(op["axis"])
            at = list(op["at"])
            length = 2 * box.diagonal + 2 * max(abs(at[i] - (c.X, c.Y, c.Z)[i]), 1)
            if op["depth"]:
                length = op["depth"] + 0.01
                at[i] = (box.max.X, box.max.Y, box.max.Z)[i] - op["depth"] / 2 + 0.005
            turn = ((0, 90, 0), (90, 0, 0), (0, 0, 0))[i]
            drill = Pos(*at) * Cylinder(op["diameter"] / 2, length, rotation=turn)
            before = shape.volume
            cut = shape - drill
            shape = cut if isinstance(cut, Shape) else Compound(children=list(cut))
            if not 1e-6 < shape.volume < before - 1e-6:
                raise ValueError(f"The hole in {name} removes nothing or everything. Check where it is and how wide.")
        if colour is not None:
            shape.color = colour
        parts[op["part"]] = [name, shape]
    for name, shape in parts.values():
        shape.label = name
    return Compound(children=[shape for _, shape in parts.values()])`

export function appendHandEdits(script: string, edits: Model3dEdit[]): string {
  // JSON of validated strings and finite numbers is also a Python literal.
  return `${script.trimEnd()}

# Hand edits made in the 3D viewer. They run after the script above; keep their effect.
${APPLY}


result = _hand_edit(result, ${JSON.stringify(edits)}, globals().get("JOINTS") or [])
`
}
