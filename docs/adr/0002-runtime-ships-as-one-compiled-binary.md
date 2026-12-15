---
status: accepted
---

# The runtime ships as one compiled binary, built with Bun

The Python runtime was standard-library-only and Python 3.9 compatible so that it could be copied into a benchmark
container and run with whatever interpreter was there. The TypeScript runtime keeps that "copy one thing in and run
it" property by compiling to a single executable with Bun, instead of requiring Node in the container. The
consequence is one binary per container architecture, and a libc constraint the Python runtime never had.
