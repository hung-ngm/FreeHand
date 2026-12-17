import { Database } from "bun:sqlite"
import { chmodSync, mkdirSync, statSync } from "node:fs"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as auth from "./runtime/auth.ts"
import { dumps, isDict, loads, path_join, utf8_encode } from "./runtime/pycompat.ts"

export const KEYS = new Set(["folded", "next", "theme", "sidebar", "drawer", "codeWrap", "wide", "noside"])
export const LIMIT = 48_000_000

export class InvalidState extends Data.TaggedError("InvalidState")<{ readonly message: string }> {}

const invalid = (message: string): never => {
  throw new InvalidState({ message })
}

const database_path: Effect.Effect<string, never, FileSystem.FileSystem> = Effect.map(
  auth.home,
  (home) => path_join(home, "workbench.sqlite3")
)

const connected = <A>(use: (db: Database) => A): Effect.Effect<A, InvalidState, FileSystem.FileSystem> =>
  Effect.flatMap(Effect.zip(auth.home, database_path), ([home, path]) =>
    Effect.try({
      try: () => {
        mkdirSync(home, { recursive: true, mode: 0o700 })
        const db = new Database(path, { create: true })
        try {
          chmodSync(path, 0o600)
          db.exec("PRAGMA busy_timeout = 10000")
          db.exec("CREATE TABLE IF NOT EXISTS ui (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
          db.exec(
            "CREATE TABLE IF NOT EXISTS revisions (key TEXT, client TEXT, seq INTEGER, PRIMARY KEY (key, client))"
          )
          return use(db)
        } finally {
          db.close()
        }
      },
      catch: (error) => {
        if (error instanceof InvalidState) return error
        throw error
      }
    }))

export const read: Effect.Effect<Record<string, string>, never, FileSystem.FileSystem> = connected((db) =>
  Object.fromEntries(
    db.query<{ key: string; value: string }, []>("SELECT key, value FROM ui").all().map((row) => [row.key, row.value])
  )
).pipe(Effect.orDie)

export const patch = (
  changes: unknown,
  client: unknown = "",
  seq: unknown = 0
): Effect.Effect<Record<string, boolean>, InvalidState, FileSystem.FileSystem> =>
  connected((db) => {
    if (!isDict(changes) || Object.keys(changes).length > 100) invalid("Invalid UI state patch.")
    if (typeof client !== "string" || client.length > 80 || typeof seq !== "number" || !Number.isInteger(seq) ||
      seq < 0) {
      invalid("Invalid draft revision.")
    }
    const writer = client as string
    const revision = seq as number
    db.exec("BEGIN IMMEDIATE")
    try {
      const newer = (key: string): boolean => {
        if (!writer) return true
        const old = db.query<{ seq: number }, [string, string]>(
          "SELECT seq FROM revisions WHERE key = ? AND client = ?"
        ).get(key, writer)
        if (old && old.seq >= revision) return false
        db.query("INSERT OR REPLACE INTO revisions VALUES (?, ?, ?)").run(key, writer, revision)
        return true
      }
      for (const [key, raw] of Object.entries(changes as Record<string, unknown>)) {
        let value = raw
        if (key.length > 200 || !(key.startsWith("freehand.") || KEYS.has(key))) invalid("Unknown UI state key.")
        if (isDict(value)) {
          const old = db.query<{ value: string }, [string]>("SELECT value FROM ui WHERE key = ?").get(key)
          let merged: Record<string, unknown> = {}
          try {
            const parsed = old ? loads(old.value) : {}
            merged = isDict(parsed) ? parsed : {}
          } catch {
            merged = {}
          }
          for (const [name, item] of Object.entries(value)) {
            if (!newer(key + "\x1f" + name)) continue
            if (item === null) delete merged[name]
            else merged[name] = item
          }
          value = dumps(merged, { ensure_ascii: false })
        } else if (!newer(key)) {
          continue
        }
        if (value === null) {
          db.query("DELETE FROM ui WHERE key = ?").run(key)
        } else if (typeof value === "string" && utf8_encode(value).length <= LIMIT) {
          db.query("INSERT OR REPLACE INTO ui VALUES (?, ?)").run(key, value)
        } else {
          invalid("UI state is too large or invalid.")
        }
      }
      const size = db.query<{ size: number }, []>(
        "SELECT COALESCE(SUM(length(CAST(value AS BLOB))), 0) AS size FROM ui"
      ).get()?.size ?? 0
      if (size > 96_000_000) invalid("Saved drafts exceed 96 MB. Remove some attachments before saving more.")
      db.exec("COMMIT")
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
    return { ok: true }
  })

export const size: Effect.Effect<number, never, FileSystem.FileSystem> = Effect.map(database_path, (path) => {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
})
