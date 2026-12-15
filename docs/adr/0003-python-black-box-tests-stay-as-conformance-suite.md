---
status: accepted
---

# The Python black-box tests stay as the conformance suite for the TypeScript port

Tests that drive FreeHand from outside (the fake provider servers, the pseudo-terminal driver, the real-browser
tests) stay in Python and run against the TypeScript binary; only tests that import Python internals are rewritten
alongside the file they cover. Rewriting the tests at the same time as the code would remove the only independent
proof that the port behaves the same. Python is therefore a development-only dependency until the port is complete.
