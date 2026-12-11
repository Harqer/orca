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
