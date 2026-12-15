import pytest

from . import harness


@pytest.mark.parametrize("name", harness.names())
def test_scenario(name, request, tmp_path):
    impl = request.config.getoption("--impl")
    if impl != "python" and not harness.BINARY.is_file():
        pytest.skip(f"no compiled runtime at {harness.BINARY}: build it with `bun run build:runtime`")
    if impl == "compare":
        problems = harness.diff(harness.run(name, "python", tmp_path / "python"),
                                harness.run(name, "binary", tmp_path / "binary"), ("python", "binary"))
    else:
        observed = harness.run(name, impl, tmp_path)
        if request.config.getoption("--update-expected"):
            harness.record(name, observed)
        problems = harness.diff(harness.expected(name), observed)
    if problems:
        pytest.fail(problems, pytrace=False)
