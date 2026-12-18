import pytest

from . import harness


@pytest.mark.parametrize("name", harness.names())
def test_scenario(name, request, tmp_path):
    if harness.headless(name):
        if not harness.EXECUTABLE.is_file():
            pytest.skip(f"no compiled command line at {harness.EXECUTABLE}: build it with `bun run build`")
        observed = harness.run_headless(name, tmp_path)
    else:
        binary = harness.Binary(request.config.getoption("--binary") or harness.BINARY,
                                request.config.getoption("--container"))
        if not binary.path.is_file():
            pytest.skip(f"no compiled runtime at {binary.path}: build it with `bun run build:runtime`")
        observed = harness.run(name, tmp_path, binary)
    if request.config.getoption("--update-expected"):
        harness.record(name, observed)
    problems = harness.diff(harness.expected(name), observed)
    if problems:
        pytest.fail(problems, pytrace=False)
