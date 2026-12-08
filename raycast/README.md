# Shipshape for Raycast

Review and act on image updates from Shipshape, the self-hosted Docker Compose update bot, without leaving Raycast. The extension talks to Shipshape's MCP server, the supported machine interface, and links into the web dashboard for everything else.

## Features

- **Show Inbox**: what needs you (decisions), what is broken, what is ready to deploy, what is parked, and what happened recently. The detail pane shows the release-note summary, recommendation and confidence, breaking changes, migration steps, new features, the holds that need a person, the screen's findings, deploy status, the timeline and the compose diff.
- **Search Updates**: every update by stage (open, rolling, done, closed, releases, all) and magnitude, with server-side search over stack, service and image.
- **Search Services**: every service with its watch state, policy configuration and history, and a **Check Service** action.
- **Show Activity**: the event log by kind, with a problems-only toggle.
- **Show Security Exposures**: running services affected by followed security incidents, with severity, exploitation status, affected packages (installed and fixed versions), and the update that fixes each.
- **Show Decisions in Menu Bar**: the number of decisions and failures waiting on you, refreshed every 15 minutes with a single inbox call.
- **Sign in** and **Sign out** commands.

Actions on an update are generated from the server's `allowed_verbs` (ship, always ship, snooze, skip, deploy, redeploy, retry, roll back, re-run review, propose, acknowledge), use the labels and confirmation steps the server provides, and each one asks for confirmation first. Ship, deploy, redeploy, retry, roll back and always ship are styled destructive; always ship explains that it commits a permanent policy rule, roll back that it reverts the change. After an action the extension shows the server's reply and offers **Watch Progress**, which polls the update every few seconds while the view is open. **Scan Now** is available from every list.

The default action on every row is **Open in Shipshape**; nothing mutates on Enter.

## Setup

1. Install the extension and open its preferences.
2. Set **MCP URL** to your Shipshape MCP endpoint, for example `https://shipshape.example.com/mcp`.
3. Set **Dashboard URL** to the base URL of the web interface, for example `https://shipshape.example.com`. It is only used to build links.
4. Pick an authentication mode (below) and run any command.

## Authentication

### OAuth (default)

For deployments where the MCP endpoint sits behind an OAuth 2.1 resource server (for example a gateway that validates JWTs from your identity provider). The extension discovers everything from the MCP URL:

1. `GET /.well-known/oauth-protected-resource/<path>` (RFC 9728) names the authorization server.
2. The authorization server's `/.well-known/oauth-authorization-server` or `/.well-known/openid-configuration` metadata gives the device authorization and token endpoints.
3. **Sign in** runs the OAuth device authorization grant (RFC 8628): the extension shows a code, opens the provider's verification page, and waits for you to approve it in the browser.

The authorization server must have a **public** client (no secret) that allows the `urn:ietf:params:oauth:grant-type:device_code` and `refresh_token` grants; its id is the **OAuth Client ID** preference (default `shipshape-mcp`). Request `offline_access` (the default **OAuth Scope** is `openid profile offline_access`) to receive a refresh token. Access tokens are refreshed shortly before they expire and once more if the server answers 401; when the refresh token is gone or revoked the commands show a signed-out state with a **Sign In** action.

### Bearer token

For a Shipshape MCP listener you expose directly: set **Authentication** to *Bearer token* and paste the listener's `MCP_TOKEN` into **Bearer Token**. It is sent as `Authorization: Bearer <token>`.

## Preferences

| Preference | Purpose |
| --- | --- |
| MCP URL | Streamable HTTP endpoint of the Shipshape MCP server (required) |
| Dashboard URL | Web UI base URL used for links (required) |
| Authentication | `OAuth (device sign-in)` or `Bearer token` |
| Bearer Token | Static token, bearer mode only (stored by Raycast as a password preference) |
| OAuth Client ID | Public client id for the device grant (default `shipshape-mcp`) |
| OAuth Scope | Scopes requested at sign-in (default `openid profile offline_access`) |
| Hide when nothing needs attention | Menu bar command only: remove the icon while the inbox is empty |

## Security notes

- OAuth tokens are stored in Raycast's LocalStorage on your Mac, bound to the MCP URL and client id they were issued for (changing either signs you out). They are never logged or shown. **Sign out** removes them and revokes the refresh token at the server when it advertises a revocation endpoint.
- The bearer token is a Raycast password preference.
- Raycast caches query results (update titles, versions, review summaries) on disk so lists open instantly. A signed-out state does not display that cache, but the cache itself is not encrypted.
- The extension only opens `http` and `https` links taken from server data.
- The extension only calls the tools it needs: reads, `update_action`, `scan_now` and `check_service`. Every mutating call follows an explicit confirmation, and the server independently checks each verb against what is allowed for that update at that moment.

## Development

```sh
npm install
npm test            # unit tests (Node's built-in runner, no network)
npm run build       # ray build
npm run lint
```

Protocol logic (MCP client, OAuth, token refresh, formatting) lives in `src/lib` and has no Raycast dependency; the tests run it against local mock HTTP servers.

`scripts/smoke.ts` is a read-only live check:

```sh
SHIPSHAPE_MCP_URL=https://shipshape.example.com/mcp npm run smoke
```

It checks that anonymous requests are refused, runs OAuth discovery, and starts a device authorization (printing the user code and URL without waiting). With `SHIPSHAPE_TOKEN=<token>`, or `SHIPSHAPE_SMOKE_WAIT=1` and an approval in the browser, it also completes a read-only session (inbox, updates, one update, services, activity, scan status, exposures) and prints only counts and ids. It never calls a mutating tool.
