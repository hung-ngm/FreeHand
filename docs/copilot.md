# GitHub Copilot (experimental)

Freehand can use your GitHub Copilot subscription through the **official Copilot SDK**. It does not imitate an IDE,
copy another application's OAuth client ID, or call undocumented Copilot inference endpoints directly.

This integration uses the SDK's single-turn and history-import APIs. They are experimental, so `package.json` pins
`@microsoft/copilot-sdk` to 2.0.6. Upgrade that pin only after running the native contract test described below.

## Install and sign in

The SDK is part of the `freehand` executable, and it runs in a separate `freehand` process. Nothing else needs to
be installed:

```bash
freehand login copilot --default
freehand models --provider copilot
freehand --provider copilot
```

The SDK drives GitHub's native Copilot runtime, version 1.0.119. First use downloads it from the
[Copilot CLI releases](https://github.com/github/copilot-cli/releases), checks it against that release's
`SHA256SUMS.txt` and keeps it in `$FREEHAND_HOME/copilot-runtime/1.0.119` (normally `~/.freehand/copilot-runtime`).
`COPILOT_CLI_PATH` names a runtime you already have instead, and `COPILOT_SKIP_CLI_DOWNLOAD=1` turns the download
off.

The login command first asks whether the GitHub sign-in may be kept in a file under `$FREEHAND_HOME/copilot-sdk`:
Freehand runs the official runtime with its system keychain turned off, so there is nowhere else for it to go (see
"Credentials and usage"). Nothing is requested from GitHub until you agree; `--allow-plaintext` agrees in advance and
is required when the command is not run from a terminal. It then shows a GitHub verification URL and a one-time device
code. Authorize the sign-in in your browser; `--no-browser` prints the URL without opening it.

`--default` changes the connection for **new** conversations only. Without that flag, select it with
`--provider copilot`. The default model is Copilot's `auto`; `--model MODEL_ID`
selects a specific model from `freehand models --provider copilot`.
Reasoning effort is sent only to models whose Copilot capabilities support it; Auto uses its own routing defaults.

In the terminal, `/login` also offers GitHub Copilot. In the browser or desktop interface, open **Models → Add
connection → GitHub Copilot**. Both ask the same storage question before a device code is shown, and the device code
stays visible until sign-in finishes.

## Credentials and usage

- The official runtime performs OAuth and manages credentials. Its state directory is `$FREEHAND_HOME/copilot-sdk`
  (normally `~/.freehand/copilot-sdk`). Freehand does not extract OAuth or Copilot access tokens, put them in
  `auth.json`, or include them in model request traces.
- Freehand starts that runtime in the SDK's isolated mode, which turns the runtime's system keychain off on every
  platform so that a sign-in made here is not shared with other Copilot applications. A device-code sign-in is
  therefore kept in a file inside the state directory, not in the keychain, and only after you agree to that at
  sign-in. If you decline, nothing is saved; a supported environment token (below) needs no stored sign-in.
- `copilot-status.json` contains only the last observed login name and an authenticated flag for the UI. The runtime
  checks the actual credentials when used; a cached flag is not an entitlement or quota check.
- The SDK also supports `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, and `GITHUB_TOKEN`, with the SDK's authentication priority.
  A random GitHub token is not sufficient: use a supported OAuth token or an appropriately permissioned fine-grained
  token. Freehand's API-key saving commands are not used for this connection.
- `freehand logout copilot` removes the active runtime-managed sign-in. It does not revoke the OAuth grant on GitHub
  or remove environment/GitHub CLI credentials. Revoke authorization in GitHub **Settings → Applications → Authorized
  OAuth Apps** if needed.
- Copilot subscription allowances, AI Credits, budgets, model permissions, and organization policies still apply.
  Subscription access is **not unlimited free API access**. Local Freehand cost estimates are not your Copilot bill.

## What runs where

Freehand remains responsible for bash execution, the transcript, and advancing to the next model call. For each call:

1. The adapter opens an empty SDK session with Freehand's existing system prompt and tool definitions.
2. It imports the current transcript, including edits and previous tool results, without executing imported tools.
3. It requests one model turn. Tools are declaration-only: there are no SDK tool handlers or permission approvals.
4. It returns the response and tool calls to Freehand, then aborts and deletes the temporary SDK session.

SDK built-in tool discovery, repository hooks/instructions, memory, skills, automatic compaction, and autonomous
continuations are disabled. Managed-policy fetching remains enabled. This first version refuses connections with
organization/device-managed settings or unresolved policy rather than bypassing required approvals or sandboxing.
Streaming text, reasoning summaries,
usage, cancellation, and inline images are supported. Images must use inline data URLs, not remote URLs or paths.

The adapter preserves visible conversation and tool history, not provider-private opaque reasoning state. Copilot
history uses the same editable message shape as Freehand's Chat Completions provider. The SDK's request serializer
still belongs to the official runtime; this is not a promise of byte-identical requests across different backends.

Custom `api_base`, gateways, alternative `auth` modes, `request_extra`, and `max_output_tokens` are not supported.
BYOK/proxy environment overrides are removed from the adapter process rather than silently changing the connection.
If you need a provider's raw API controls, use Freehand's existing direct providers instead.

## Verification

The normal tests are offline and do not call Copilot:

```bash
bun run test tests/test_copilot.ts
uv run pytest -q tests/test_web_copilot.py --require-browser
```

An additional test runs the real pinned SDK and native runtime against a local fake Chat Completions server. It
checks that the prompt and tools are unchanged, imported tool results reach the next request, and there is exactly
one request per Freehand turn. It uses an isolated home, removes service credentials, and disables GitHub inference.
Download the runtime **before** the test, for example with a first `freehand login copilot`, and set the variable
to its executable:

```bash
FREEHAND_TEST_COPILOT_RUNTIME=~/.freehand/copilot-runtime/1.0.119/package/prebuilds/linux-x64/copilot-runtime \
  bun run test tests/test_copilot_sdk_contract.ts
```

Replace `linux-x64` with your platform: `linux-arm64`, `linuxmusl-x64`, `linuxmusl-arm64`, `darwin-arm64` or
`darwin-x64`.

The same file checks, without the runtime, that the pinned SDK still has the device-code sign-in API the adapter
uses. That API is not part of the SDK's public interface, so run this file whenever the pin changes.

This does not validate your subscription's access or complete a real OAuth sign-in. After authorizing your own
account, `freehand check --provider copilot --model MODEL_ID` is an explicit live check and consumes Copilot usage.

Official references: [SDK](https://github.com/github/copilot-sdk),
[OAuth setup](https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/github-oauth),
[agent loop](https://github.com/github/copilot-sdk/blob/main/docs/features/agent-loop.md),
[pricing](https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing).
