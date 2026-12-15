---
status: accepted
---

# The runtime ships as one compiled binary, built with Bun

The Python runtime was standard-library-only and Python 3.9 compatible so that it could be copied into a benchmark
container and run with whatever interpreter was there. The TypeScript runtime keeps that "copy one thing in and run
it" property by compiling to a single executable with Bun, instead of requiring Node in the container.

## Consequences

- The rule "`runtime/` is standard-library-only" becomes "`runtime/` depends on `effect` and Effect's Bun platform
  package, and nothing else", so the container binary stays pure TypeScript. Code above `runtime/` may use other
  packages; Copilot and Google sign-in, which need vendor libraries, therefore live above it.
- A compiled binary has no "optional if installed" imports: a dependency is bundled or absent.
- There is one binary per target, which the Python runtime never needed: Linux x64 and arm64, each for glibc and
  musl (Alpine-based task containers), and macOS arm64 and x64. Windows is not a target, as before.
- In container mode the session directory no longer holds the runtime's source, which the model could previously
  read there.
