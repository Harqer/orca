# Cloud acceptance (no model credits)

This deployment uses Orca's native runtime, not a second agent SDK or terminal implementation.
The native RPCs `preflight.installedAgents` and `agent.launchReplay` belong to Orca and remain the agent inventory and launch paths.

## Automated boundary checks

`node --test config/scripts/cloud/daytona/website-control.test.mjs` is a Vercel build gate.
Provider fixtures use the documented Daytona v2 REST wire shapes. No provider requests or model calls are made.
Test the paused/stopped/transitional states, native pairing, private port-only access, refresh, inspection and budget refusal.
See [Daytona lifecycle](https://github.com/daytona/skills/blob/main/skills/daytona/references/daytona-v2/typescript-sdk/lifecycle.md) and [REST API](https://github.com/daytona/skills/tree/main/skills/daytona/references/daytona-v2/api).

## Owner acceptance (live, may use compute credits)

- Open the stable Vercel branch URL and sign in using the already configured owner key.
- If connection fails, use Check sandbox status. It only reads the selected sandbox and cannot wake it.
- On successful connection, verify the existing project catalog. Import a small test project or clone an authorized repository.
- Open a native terminal in that project; run `pwd`, `hostname` and `git status --short`. Verify it is the remote Linux project, not your laptop. Run `codex --version` to verify the provisioned CLI is discoverable. These commands do not make a model call.
- Reload the same URL and verify the existing project and terminal state. Reconnect after Daytona pauses; do not recreate the sandbox.
- Use the native agent picker for Codex, Claude and OpenCode. Only Codex was explicitly installed by bootstrap; other providers must be installed/authenticated before their availability can be asserted.
- With explicit owner approval and available provider credits, verify a single short agent prompt, streamed output, and multiple independent worktrees. Do not automatically run model calls or increase the sandbox's budget or timeout.

A successful Vercel build or mocked provider test is not proof of authenticated native RPC, physical cloud execution, credential persistence or live agent execution.

## Rust-backed runtime qualification

The existing Daytona provisioning path builds the Node-compatible server using
`pnpm build:orcad`. Its successful terminal smoke test does not distinguish a
Rust PTY host from the Node compatibility fallback. The upstream standalone Bun
distribution instead requires the Rust terminal host and filesystem sidecar.
Qualify it separately before migrating the existing persistent profile.

On the Linux build host with the pinned Bun version, Rust toolchain, installed
workspace dependencies, Node-server prebuild slot and required mobile-web bundle
(use the existing
`node-server-tests.yml` standalone qualification lane):

```bash
node config/scripts/native-build/build-orca-terminal-host.mjs --glibc-floor=server
node config/scripts/native-build/build-orca-sidecar.mjs --glibc-floor=server
pnpm build:orcad:bun --smoke
ORCA_BACKGROUND_LAUNCH=1 node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
  config/scripts/runtime-verification/daemon-lifecycle/runtime-serve-terminal-smoke.mjs \
  --target orcad-bun
```

The standalone target uses the same native CLI and pairing/RPC terminal
round trip with an isolated temporary profile and Git workspace. Require both
the standalone build smoke and the terminal round trip; boot readiness alone
does not demonstrate terminal execution. Neither step invokes a model or
changes the active Daytona runtime. Browser, file-watch, provider
authentication, reconnect/persistence and concurrent-session qualification
remain separate gates before cutover. Keep the current Node deployment and
profile intact until these gates pass.
