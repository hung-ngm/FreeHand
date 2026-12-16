---
status: accepted
---

# The terminal interface is built on Effect UI with its OpenTUI host

Ticket 32 of `IMPLEMENTATION_PLAN.md`, the terminal interface, uses `effect/ui` with `@effect/ui-opentui` on
`@opentui/core`. A spike (ticket 04) compiled a program that draws a bordered box, echoes a line typed into an input,
renders a markdown element and quits on Esc. It ran as a Bun executable on every Linux target in a container with no
Bun, Node or Python. The macOS executables were built and inspected but not run. OpenTUI's native library and its
tree-sitter files are embedded in the executable, and the executable writes the library to the temporary directory
and loads it from there at startup.

The spike used Bun 1.4.4, `effect` 4.2.1, `@effect/ui-opentui` 4.2.1 and `@opentui/core` 0.9.17. The Linux arm64
runs used qemu user emulation on an x64 host. Each run drove the executable in a pseudo-terminal and read the screen.

| Target | Where it ran | Result | Size | Added by OpenTUI |
|---|---|---|---|---|
| linux-x64 | `debian:bookworm-slim` | works | 119.7 MB | 15.4 MB |
| linux-arm64 | `debian:bookworm-slim` | works | 118.7 MB | 14.4 MB |
| linux-x64-musl | `alpine:3.22` with libstdc++ and libgcc | works | 122.1 MB | 23.9 MB |
| linux-arm64-musl | `alpine:3.22` with libstdc++ and libgcc | works | 118.9 MB | 21.8 MB |
| darwin-arm64 | not run | built | 98.9 MB | 13.6 MB |
| darwin-x64 | not run | built | 108.3 MB | 14.4 MB |

The last column compares with the same echo program on Effect's `Terminal` module. Most of the addition is the
native library (6.6 MB to 8.5 MB per target) and the tree-sitter files (4.8 MB). A musl executable carries both
Linux libraries because Bun keeps the glibc one even when the musl one is selected. Each macOS executable is a
Mach-O file with a code signature, for macOS 13 or later, and holds its target's `libopentui.dylib` byte for byte.

Both screen modes that ticket 32 needs work in the executable. `screenMode: "split-footer"` keeps a live footer at
the bottom of the normal screen and puts text written to stdout above it in the scrollback. Today's interface
works the same way when it is not full screen. `screenMode: "alternate-screen"`, the default, gives the full-screen
mode.

## Considered options

- Render on Effect's `Terminal` module. The same echo program worked on all four Linux targets and adds 0.2 MB.
  Rejected because ticket 32 would then write its own line editor, layout, markdown rendering and pickers, which
  OpenTUI already has as `input`, `textarea`, `box`, `scrollbox`, `markdown` and `select`. It stays the fallback
  if OpenTUI stops loading on a target.

## Consequences

- Each Linux build passes `--define 'process.env.OPENTUI_LIBC="glibc"'` or `"musl"`. Without it, OpenTUI loads the
  glibc library on musl. The glibc library fails to load on linux-x64-musl and loads on linux-arm64-musl only by
  accident.
- The build machine runs `bun install --os='*' --cpu='*' --libc='*'`, so that every target's native package exists.
- The executable needs a temporary directory that it can write to and execute from. It uses `TMPDIR`. A read-only
  `/tmp` or one mounted `noexec` stops the interface with "Failed to initialize OpenTUI render library".
- In split-footer mode, output goes through `process.stdout.write`. Bun's `console.log`, which `Console.log` uses,
  writes past OpenTUI's capture and lands inside the footer.
- OpenTUI asks the terminal for the cursor position at startup. A pseudo-terminal test driver must answer
  `ESC [ 6 n`, or the footer starts at the top row and overwrites earlier output.
- Split-footer mode turns on mouse tracking. Today's interface leaves the mouse alone outside full screen, so ticket
  32 sets `useMouse: false` there.
- Every Bun musl executable needs `libstdc++.so.6` and `libgcc_s.so.1`, including the runtime from ticket 20. On a
  bare `alpine:3.22` the spike and a program that only prints its version both stop with
  "Error loading shared library libstdc++.so.6".
- The macOS targets are proven to build, not to run. The first macOS CI run of ticket 32 is their first real test.
