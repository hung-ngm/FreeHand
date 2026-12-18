# Benchmark runs (Harbor)

`freehand.integrations.harbor:FreehandAgent` is the Harbor adapter. It copies the compiled runtime into the task
container and starts it, so the container needs no Python, Node or Bun. The adapter reads the container's
architecture (x64 or arm64) and C library (glibc or musl) and uploads the matching executable.

Harbor is not a dependency of Freehand. It needs Python 3.12 or later, and it finds the adapter when `src/` of a
checkout is on `PYTHONPATH`. Build the runtimes in that checkout with [Bun](https://bun.sh):

```bash
bun install --frozen-lockfile
bun run build:runtimes          # build/runtime/freehand-runtime-<os>-<arch>[-musl]
PYTHONPATH=src uv run --no-project --python 3.12 --with harbor==0.28.0 \
  harbor run -p tasks/<task> -a freehand.integrations.harbor:FreehandAgent -m gpt-6-astra \
  --ak reasoning_effort=high --ak api_base=http://<proxy>/v1
```

`api_base` includes `/v1`. `--ak runtime_dir=<directory>` points the adapter at runtimes kept elsewhere than
`build/runtime/` of the checkout it runs from.

The task image needs `bash`, which runs the model's commands. A musl image also needs `libstdc++` and `libgcc`,
which every Bun executable built for musl loads (`apk add bash libstdc++ libgcc` on Alpine).

The adapter fixes a few settings so that runs are comparable with each other:

- one JSON response per request (no streaming) and no `prompt_cache_key`;
- the API key from the environment (`auth=api_key`), never a ChatGPT sign-in;
- flat prices for the cost in the model's status line ($10 / $1 / $50 per million input / cached input / output
  tokens), whatever the built-in price table says.

A benchmark session has no context window recorded, so the status line shows the context size without `/ <window>`.
