"""Publishing must validate the release ref, not rely on an unrelated green main build."""
from pathlib import Path
import json
import re

import pytest


ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github" / "workflows"


def test_desktop_package_and_lockfile_versions_match_the_cli():
    version = json.loads((ROOT / "package.json").read_text())["version"]
    package = json.loads((ROOT / "desktop" / "package.json").read_text())
    lock = json.loads((ROOT / "desktop" / "package-lock.json").read_text())
    assert package["version"] == version
    assert lock["version"] == version
    assert lock["packages"][""]["version"] == version


def job(source, name):
    match = re.search(rf"(?ms)^  {re.escape(name)}:\n(.*?)(?=^  [\w-]+:\n|\Z)", source)
    assert match, f"Missing workflow job: {name}"
    return match.group(1)


@pytest.mark.parametrize("workflow,publisher", [("release.yml", "binaries"), ("desktop-release.yml", "package")])
def test_publishers_require_the_shared_checks_on_the_release_ref(workflow, publisher):
    source = (WORKFLOWS / workflow).read_text()
    checks = job(source, "checks")
    assert checks.strip() == "uses: ./.github/workflows/ci.yml"
    publishing = job(source, publisher)
    assert "    needs: checks\n" in publishing
    assert not re.search(r"^    (if|continue-on-error):", publishing, re.MULTILINE)
    assert "ref:" not in source


def test_shared_checks_cover_supported_platforms_browser_runtime_install_and_dependencies():
    source = (WORKFLOWS / "ci.yml").read_text()
    assert "  workflow_call:\n" in source
    tests = job(source, "python-tests")
    assert "runs-on: ubuntu-latest" in tests
    assert tests.index("bun run build") < tests.index("pytest -q --suite=core")
    quality = job(source, "quality")
    for command in ("pyflakes src tests .github/scripts", "node --check", "actionlint"):
        assert command in quality
    assert "uv build" not in source
    browser = job(source, "browser")
    assert "--suite=browser --require-browser" in browser
    assert "os: [ubuntu-latest]" in browser
    assert "shard: [1, 2, 3]" in browser
    assert "--shard=${{ matrix.shard }}/3" in browser
    assert browser.index("bun run build") < browser.index("--web-binary=build/freehand")
    assert browser.count("pytest -q") == 2 and "--deselect" not in browser
    assert "os: [ubuntu-latest, macos-15]" in job(source, "typescript")
    executable = job(source, "typescript-binary")
    assert "os: [ubuntu-latest, macos-15-intel]" in executable
    assert "--impl" not in source
    for command in ("bun run build", "pytest -q tests/conformance\n", "--terminal-binary build/freehand"):
        assert command in executable
    assert "runtime-python39" not in source and "--python 3.9" not in source
    installs = job(source, "install-script")
    assert "needs: [scope, quality, release-files]" in installs
    assert "os: [ubuntu-latest, macos-15]" in installs
    for check in ("sh install.sh", "debian:bookworm-slim", "alpine:3.22", "arm64", "arch -x86_64"):
        assert check in installs
    assert "name: release-files" in installs and "bun run build:release" in job(source, "release-files")
    dependencies = job(source, "desktop-dependencies")
    commands = ("npm ci", "python3 ../.github/scripts/npm_audit.py", "npm run test:build-deps", "npm run test:updates",
                "bun install --frozen-lockfile", "npm run bundle:cli", "npm run test:bundle")
    positions = [dependencies.index(command) for command in commands]
    assert positions == sorted(positions)
    assert "--omit" not in dependencies
    assert "continue-on-error" not in source


def test_lockfile_excludes_the_reported_vulnerable_build_dependencies():
    lock = json.loads((ROOT / "desktop" / "package-lock.json").read_text())
    seen = set()
    for path, package in lock["packages"].items():
        name = path.rsplit("/", 1)[-1]
        if name not in ("minimatch", "cross-spawn"):
            continue
        seen.add(name)
        version = tuple(int(part) for part in package["version"].split("."))
        if name == "cross-spawn":
            assert version >= (7, 1, 0), (path, version)
        else:
            assert version < (7, 0, 0) or version >= (11, 0, 1), (path, version)
    assert seen == {"minimatch", "cross-spawn"}


def test_desktop_build_node_requirement_matches_the_toolchain_and_docs():
    package = json.loads((ROOT / "desktop" / "package.json").read_text())
    assert package["engines"]["node"] == ">=22.12.0"
    for workflow in ("ci.yml", "desktop-release.yml"):
        source = (WORKFLOWS / workflow).read_text()
        assert re.search(r"node-version: [\"']22[\"']", source)
        assert not re.search(r"node-version: [\"']20[\"']", source)
    for name in ("README.md", "README.zh-CN.md", "desktop/README.md"):
        source = (ROOT / name).read_text()
        assert "Node 22.12" in source
        assert "coming soon" in source and "Linux" in source


def test_workflows_declare_least_privilege_permissions_and_pin_third_party_actions():
    sha_ref = re.compile(r"uses:\s+[\w.-]+/[\w.-]+@[0-9a-f]{40}\b")
    for path in sorted(WORKFLOWS.glob("*.yml")):
        source = path.read_text()
        assert re.search(r"(?m)^permissions:\n  contents: read\n", source), path.name
        for line in source.splitlines():
            stripped = line.strip()
            if stripped.startswith("- uses:") or stripped.startswith("uses:"):
                if "./.github/" in stripped:
                    continue
                assert sha_ref.search(stripped), (path.name, stripped)
    desktop_release = (WORKFLOWS / "desktop-release.yml").read_text()
    assert "APPLE_API_KEY_PATH" not in desktop_release
    assert re.search(r"(?ms)allow_unsigned:.*?default:\s*false\b", desktop_release)
    assert "if: runner.os == 'macOS' && !inputs.allow_unsigned" in desktop_release


def test_signing_secrets_reach_only_the_macos_build_and_publish_drops_checkout_credentials():
    source = (WORKFLOWS / "desktop-release.yml").read_text()
    package = job(source, "package")
    job_env = re.search(r"(?ms)^    env:\n(.*?)^    steps:", package).group(1)
    assert "secrets." not in job_env                            # not to uv sync, npm ci or the tests
    build = re.search(r"(?ms)^      - name: Build self-contained CLI and installers\n(.*?)(?=^      - )", package)
    assert build
    for name in ("MAC_CSC_LINK", "MAC_CSC_KEY_PASSWORD", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"):
        assert f"runner.os == 'macOS' && secrets.{name}" in build.group(1)
    assert package.index("npm ci") < package.index("secrets.MAC_CSC_LINK")
    publish = job(source, "publish")
    checkout = publish.split("- uses: actions/checkout", 1)[1].split("- ", 1)[0]
    assert "persist-credentials: false" in checkout
    assert "npm ci --ignore-scripts" in publish


def test_desktop_main_ipc_handlers_validate_trusted_sender():
    main = (ROOT / "desktop" / "main.js").read_text()
    blocks = re.findall(r"(?ms)^ipcMain\.(?:handle|on)\(\"([^\"]+)\",(.*?)(?=^\}\);|(?<=\);\n)|\Z)", main)
    assert blocks
    for channel, body in blocks:
        if channel.startswith("notice-"):
            assert "event.sender" in body, channel
        else:
            assert "trusted(event)" in body or "assertTrusted(event)" in body, channel


def test_one_required_result_checks_skips_and_failures_without_skipping_the_workflow():
    source = (WORKFLOWS / "ci.yml").read_text()
    assert "paths-ignore:" not in source and "paths:" not in source.split("jobs:")[0]
    assert "cancel-in-progress:" in source and "github.event_name == 'pull_request'" in source
    assert "group: ci-${{ github.workflow }}-" in source
    result = job(source, "result")
    assert "name: CI result" in result and "if: always()" in result
    checks = re.findall(r"^  ([\w-]+):$", source.split("jobs:", 1)[1], re.MULTILINE)
    needs = re.split(r",\s*", re.search(r"needs: \[([^]]+)\]", result).group(1))
    assert set(needs) == set(checks) - {"result"}
    assert "toJSON(needs)" in result and "ci.py result" in result
    for name in set(needs) - {"scope", "quality"}:
        source_job = job(source, name)
        assert re.search(r"needs: \[scope, quality[],]", source_job)
        assert "if: needs.scope.outputs.full == 'true'" in source_job
    for name in ("python-tests", "browser"):
        source_job = job(source, name)
        assert "--durations=20" in source_job and "--junitxml=" in source_job
        assert "if: always()" in source_job and "actions/upload-artifact@" in source_job


def test_packaging_uses_validated_sources_and_smoke_tests_the_native_bundle_instead_of_repeating_pytest():
    source = (WORKFLOWS / "desktop-release.yml").read_text()
    package = job(source, "package")
    assert "needs: checks" in package
    assert "pytest" not in package and "pyflakes" not in package
    commands = ("npm_audit.py", "npm run test:build-deps", "npm run bundle:cli", "npm run test:bundle",
                "secrets.MAC_CSC_LINK", "npx electron-builder")
    positions = [package.index(command) for command in commands]
    assert positions == sorted(positions)
    assert "uv " not in package and "bun install --frozen-lockfile" in package
    bundle = (ROOT / "desktop" / "scripts" / "bundle-cli.js").read_text()
    assert '["run", "build"]' in bundle and "HOME: home" in bundle


def test_desktop_publishing_joins_all_platforms_and_never_lets_builders_upload():
    source = (WORKFLOWS / "desktop-release.yml").read_text()
    package = job(source, "package")
    assert "--publish never" in package and "--publish always" not in source
    assert "contents: write" not in package and "GH_TOKEN" not in package
    assert "npm run test:updates" in package
    assert "forceCodeSigning=true" in package and "stapler validate" in package
    assert "freehandUpdateChannel" in package and "freehandMacSigned" in package
    assert "options: [preview, stable]" in source and "default: preview" in source
    assert "group: desktop-release" in source and "cancel-in-progress: false" in source
    publishing = job(source, "publish")
    assert "needs: [checks, package]" in publishing
    assert "if: inputs.publish" in publishing
    assert "always()" not in publishing and "continue-on-error" not in source
    assert "merge-multiple: true" not in publishing
    assert publishing.index("release-updates.js merge") < publishing.index("release-updates.js publish")
    assert "RELEASE_COMMIT: ${{ github.sha }}" in publishing


def test_desktop_checks_use_persisted_channel_and_rosetta_architecture():
    source = (ROOT / "desktop/main.js").read_text()
    assert 'metadata.freehandUpdateChannel' in source
    assert 'metadata.freehandMacSigned === true' in source
    assert 'app.runningUnderARM64Translation ? "arm64" : process.arch' in source
    assert '"package-type"' in source and 'process.env.APPIMAGE' in source
    package = json.loads((ROOT / "desktop/package.json").read_text())
    assert package["freehandUpdateChannel"] == "preview"
    assert package["freehandMacSigned"] is False
    assert package["build"]["publish"][0]["channel"] == "latest"


def test_linux_desktop_release_builds_and_collects_rpm_alongside_existing_formats():
    package = json.loads((ROOT / "desktop" / "package.json").read_text())
    assert package["build"]["linux"]["target"] == ["AppImage", "deb", "rpm"]
    assert package["homepage"] == "https://github.com/microsoft/FreeHand"
    assert package["build"]["linux"]["maintainer"] == "Microsoft Corporation"
    assert package["build"]["publish"] == [{
        "provider": "github", "owner": "microsoft", "repo": "FreeHand", "releaseType": "draft", "channel": "latest",
    }]

    source = (WORKFLOWS / "desktop-release.yml").read_text()
    packaging = job(source, "package")
    # The native Ubuntu runner is x64; the bundled CLI and Electron must have the same architecture.
    assert "os: [macos-15, macos-15-intel, ubuntu-24.04]" in packaging
    linux_deps = re.search(
        r"(?ms)^      - name: Install Linux packaging tools\n(.*?)(?=^      - )", packaging,
    )
    assert linux_deps
    assert "if: runner.os == 'Linux'" in linux_deps.group(1)
    assert "sudo apt-get install -y --no-install-recommends rpm xz-utils" in linux_deps.group(1)
    assert packaging.index("Install Linux packaging tools") < packaging.index("npm run bundle:cli")
    for suffix in ("AppImage", "deb", "rpm"):
        assert f"            desktop/dist/*.{suffix}\n" in packaging
    # Builders retain every configured format; only the joined job can publish.
    assert "--publish always" not in source
    assert "release-updates.js publish" in job(source, "publish")
    assert "npx electron-builder --publish never $extra" in packaging


def test_a_release_tag_publishes_the_executables_built_from_it_and_never_replaces_an_asset():
    source = (WORKFLOWS / "release.yml").read_text()
    assert "pypi" not in source.lower() and "uv " not in source
    binaries = job(source, "binaries")
    commands = ('"v$version" = "$GITHUB_REF_NAME"', "bun install --frozen-lockfile --os='*' --cpu='*' --libc='*'",
                "bun run build:release", "dist/freehand-linux-x64 --version", "gh release upload",
                "gh release create")
    positions = [binaries.index(command) for command in commands]
    assert positions == sorted(positions)
    assert "--clobber" not in binaries and "--verify-tag" in binaries
    assert "persist-credentials: false" in binaries and "contents: write" in binaries
    release = (ROOT / "scripts" / "release.ts").read_text()
    for target in ("linux-x64", "linux-arm64", "linux-x64-musl", "linux-arm64-musl", "darwin-arm64", "darwin-x64"):
        assert f'"{target}"' in release
    assert "SHA256SUMS" in release
