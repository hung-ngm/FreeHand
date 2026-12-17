---
status: accepted
---

# Attachments are resized with Jimp and decoded from WebP with jSquash, not Pillow

The Python harness shrinks an attached image with Pillow. The executable cannot carry a native library, so the port
uses `@jimp/core` with its PNG, JPEG and GIF codecs and its resize plugin, all plain JavaScript, and decodes WebP with
`@jsquash/webp`, whose decoder is WebAssembly. The `.wasm` file is imported as a file, so `bun build --compile` embeds
it; the executable builds for linux-x64, linux-arm64, their musl variants, darwin-x64 and darwin-arm64 with both
libraries inside, and decodes WebP and GIF there. They live in `attachments.ts`, above the runtime, which still imports
only `effect` and `@effect/platform-bun`.

What stays the same as Pillow: the first bound (4096 pixels on the long side, with Pillow's `thumbnail` rounding,
checked against Pillow on 3000 random sizes), the EXIF orientation, Lanczos resampling, the output format (a JPEG
stays JPEG at quality 90; anything else becomes an RGBA PNG) and the rule for each further step (scale by
`min(0.9, sqrt(limit / size) * 0.96)`, at most eight times). What differs: the encoders write a different number of
bytes for the same pixels, so when the first encoding is over the limit the following steps can land a few percent
apart from Pillow's. The tests check the budget, the format and the aspect ratio, not exact sizes.
