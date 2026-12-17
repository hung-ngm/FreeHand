import pytest

from . import harness


@pytest.mark.parametrize("name", harness.names())
def test_scenario(name, request, tmp_path):
    impl = request.config.getoption("--impl")
    if harness.headless(name):
        if impl != "python" and not harness.EXECUTABLE.is_file():
            pytest.skip(f"no compiled command line at {harness.EXECUTABLE}: build it with `bun run build`")
        if impl == "compare":
            problems = harness.diff(harness.run_headless(name, "python", tmp_path / "python"),
                                    harness.run_headless(name, "binary", tmp_path / "binary"), ("python", "binary"))
        else:
            observed = harness.run_headless(name, impl, tmp_path)
            if request.config.getoption("--update-expected"):
                harness.record(name, observed)
            problems = harness.diff(harness.expected(name), observed)
        if problems:
            pytest.fail(problems, pytrace=False)
        return
    binary = harness.Binary(request.config.getoption("--binary") or harness.BINARY,
                            request.config.getoption("--container"))
    if impl != "python" and not binary.path.is_file():
        pytest.skip(f"no compiled runtime at {binary.path}: build it with `bun run build:runtime`")
    if impl == "compare":
        problems = harness.diff(harness.run(name, "python", tmp_path / "python", binary),
                                harness.run(name, "binary", tmp_path / "binary", binary), ("python", "binary"))
    else:
        observed = harness.run(name, impl, tmp_path, binary)
        if request.config.getoption("--update-expected"):
            harness.record(name, observed)
        problems = harness.diff(harness.expected(name), observed)
    if problems:
        pytest.fail(problems, pytrace=False)
