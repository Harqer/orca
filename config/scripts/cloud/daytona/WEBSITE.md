# Agentic IDE private website setup

The Vercel-hosted build uses the native Orca renderer and a server-only control plane. It connects only to the existing persistent Linux sandbox selected by DAYTONA_SANDBOX_ID. It never creates or deletes sandboxes. The browser receives only a port-scoped preview token and native runtime pairing offer.

## One-time owner setup

Generate a random 256-bit owner access key locally (save it in your password manager):

```bash
openssl rand -hex 32
```

In Vercel project agentic-ide → Settings → Environment Variables, add the following to **Preview**, scoped to feat/agentic-ide-cloud:

- AGENTIC_OWNER_KEY: generated 64-character lowercase hex key (Sensitive)
- DAYTONA_API_KEY: a restricted Daytona project key with read:sandboxes and write:sandboxes (Sensitive; no deletion permission)
- DAYTONA_SANDBOX_ID: existing sandbox ID from the local .git/agentic-ide-daytona/sandbox-id

Do not prefix any secret with VITE_. Never commit or paste it into chat. Redeploy the latest branch commit after setting these values. Visit the stable branch alias and sign in with the owner key. The server resumes the existing sandbox on an authenticated connection request; normal use requires no local terminal.

The owner login is intentionally single-user. It is not a public signup system or tenant isolation mechanism. Preview credentials expire in one hour; reopen or reload the website to renew. A paused sandbox retains its existing state. No periodic background wake jobs are installed. The existing native profile and project catalog are authoritative.

## Verification

```bash
node --test config/scripts/cloud/daytona/website-control.test.mjs
```

End-to-end: sign in, import a small project, create a terminal, verify the files and terminal working directory are inside Daytona, reload the website, and verify the same project is restored. Pause and reconnect to prove persistence. Authenticate native Codex separately inside the cloud terminal, then verify streaming. This integration does not add provider credits or guarantee free compute.

## Launch from your Linux computer without copying the key

With the existing .env in the repository root:

```bash
chmod 600 ~/agentic-ide/.env
node ~/agentic-ide/config/scripts/cloud/daytona/launch.mjs
```

The launcher reads the owner key locally using Node's dotenv parser and opens the stable website using a 90-second, audience-bound HMAC assertion. The long-lived key never enters the URL or the browser. The assertion is a short-lived bearer credential (not guaranteed single-use); do not share launch links. The app immediately removes the fragment and exchanges it for the existing secure HttpOnly cookie. Vercel preview protection remains in force. If Vercel requires interactive login and the assertion expires, rerun the launcher after Vercel sign-in. Manual owner login still works on other devices. No local runtime server or agent process is required.
