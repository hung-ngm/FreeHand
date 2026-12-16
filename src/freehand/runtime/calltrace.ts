import { type Dict, path_join, pure_path, unported } from "./pycompat.ts"

export const HOLE = "<items>"

const parent_of = (path: string): string => {
  const at = path.lastIndexOf("/")
  return at < 0 ? "." : at === 0 ? "/" : path.slice(0, at)
}

const name_of = (path: string): string => path.slice(path.lastIndexOf("/") + 1)

export const trace_dir = (root: string): string => {
  const path = pure_path(root)
  const parent = parent_of(path)
  if (name_of(parent) === "sessions") return path_join(path_join(parent_of(parent), "trace"), name_of(path))
  return path_join(parent, `.${name_of(path)}.trace`)
}

export const mark_cache_points = (items: Array<Dict>, points: ReadonlyArray<number> | null): Array<Dict> => {
  if (!points || points.length === 0) return items
  const out = [...items]
  for (const i of points) {
    const content = [...(out[i]!.content as ReadonlyArray<Dict>)]
    content[content.length - 1] = { ...content.at(-1)!, cache_control: { type: "ephemeral" } }
    out[i] = { ...out[i]!, content }
  }
  return out
}

export class Trace {
  readonly dir: string
  n = 0

  constructor(directory: string) {
    this.dir = directory
  }

  request(_body: Dict, _key: string, _turn: number, _cache_points: ReadonlyArray<number> | null = null): number {
    this.n += 1
    return this.n
  }

  response(_n: number, _ok: boolean, _fields: Dict): void {
    return
  }

  note(_n: number | null, _kind: string, _fields: Dict): void {
    return
  }

  edit(_turn: number, _when: string, _old: ReadonlyArray<Dict>, _new: ReadonlyArray<Dict>): never {
    return unported(19, "the call trace of a context edit")
  }
}
