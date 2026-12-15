---
status: accepted
---

# Tests are translated one for one; the Python black-box tests stay as the conformance suite

About 120 of the test files import Python internals and cannot run against a TypeScript binary. Each is translated
into TypeScript with the same file name and the same test names, alongside the file it covers, so coverage of the
port can be compared mechanically against the original. The roughly 30 tests that drive FreeHand from outside (the
fake provider servers, the pseudo-terminal driver, the real-browser tests) stay in Python and run against the
TypeScript binary, as the one proof of equivalent behaviour that was not rewritten together with the code. Python is
therefore a development-only dependency until the port is complete.

## Considered Options

- Rewrite the internal tests as black-box tests in Python before porting. Stronger proof, rejected because it is a
  large refactor of code that is about to be deleted.
