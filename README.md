# pi-modes

Pi extension: chat/code/review modes as presets.

## What it does

- Defines named modes (e.g., `chat`, `code`, `review`) that configure the system prompt, tools, model, and thinking level.
- Modes are defined in JSON config files (global or project-local).
- Users can switch modes via `/mode` command or `/modes` listing.
- **The model can switch modes itself** via the `switch_mode` tool (and discover modes via `list_modes`).

## Config

Modes are defined in:
- `~/.pi/agent/modes.json` (global)
- `<cwd>/.pi/modes.json` (project-local, takes precedence)

Example:
```json
{
  "chat": {
    "description": "Conversational mode for discussion and questions",
    "instructions": "You are in CHAT MODE. Focus on clear explanations and helpful discussion.",
    "tools": ["read", "grep", "find", "ls"],
    "thinkingLevel": "low"
  },
  "code": {
    "description": "Implementation mode for writing and editing code",
    "instructions": "You are in CODE MODE. Focus on delivering working code.",
    "tools": ["read", "write", "edit", "bash", "grep", "find", "ls"],
    "thinkingLevel": "high"
  }
}
```

## Commands

- `/mode` — show selector to switch modes
- `/mode <name>` — switch to a specific mode
- `/modes` — list all available modes
- `/mode-off` — clear the active mode and restore defaults

## Tools (model-callable)

- `list_modes` — list available modes and their descriptions
- `switch_mode` — switch the active mode (changes instructions, tools, model, thinking level)

## HTTP API (pi-web server plugin)

Alongside the extension, this package ships a **pi-web server plugin**
(`server-plugin.js`) that exposes the mode configuration over the pi-web
plugin-backend routes, so external clients (e.g. the PiOS iOS app) can list,
read, create, and delete mode definitions without going through a chat turn.

### Transports

The pi-web host routes operations to the plugin over three transports:

| Transport | Route | Notes |
|---|---|---|
| POST (request) | `/paired-plugin-backends/pi-modes/:operation` | all operations |
| GET (resource) | `/paired-plugin-backends/pi-modes/resources/:operation` | read-only operations only (`list`, `get`, `status`) |
| WS (channel) | `/paired-plugin-backends/pi-modes/channels/:operation` | all operations |

Every request carries the operation's input as JSON, plus the module
`revision` that pairs the call with the installed server module:

- POST body: `{ "revision": "<module revision>", "input": { ...input... } }`
- GET query: `?revision=<module revision>&input=<url-encoded JSON>` (input
  is capped at 4 KiB)
- WS: the first frame must be the open envelope
  `{ "version": 1, "kind": "open", "revision": "...", "input": {...} }`;
  every later frame is one operation input and gets one result frame in
  reply.

Mutating operations (`set`, `delete`) are rejected on the GET transport with
`405` — they require POST or a channel.

### Operations

- `list` — `{scope?: "all"|"global"|"project", cwd?}` → `{count, modes}`.
  Returns the merged view the extension sees (project definitions win per
  name).
- `get` — `{name, cwd?}` → `{name, mode, definedIn}` — the effective
  definition, and which store defines it.
- `set` — `{name, mode: {...}, scope?: "global"|"project", cwd?}` → writes
  the definition. `set` **replaces** the whole definition (it does not merge
  fields); partial updates need a get-then-set on the client side. Without an
  explicit `scope`, the store that already defines the name wins (project
  first); a new name goes to the global store.
- `delete` — `{name, scope?, cwd?}` → `{deleted, remaining}`. Without an
  explicit `scope`, the definition is removed from the store that defines it.
- `status` — `{}` → store paths, mode counts, and the accepted thinking
  levels.

A mode definition accepts `instructions` (required, non-empty string),
`description`, `tools` (string array), `model` (`{provider, id}`), and
`thinkingLevel` (one of the known levels). Unknown fields are rejected so a
 typo fails loudly instead of being silently dropped.

Every response is a plain JSON object; a rejected input comes back as
`{ "ok": false, "error": "..." }` rather than a transport-level failure.

### Note: activating a mode

The *active* mode is per-session state inside the running Pi agent and is
not reachable from this plugin. To activate a mode, send `/mode <name>` (for
example through the gateway's session commands API); this API manages the
definitions themselves.

### Example

```bash
# List the merged mode definitions
curl -s -X POST 'http://localhost:8504/api/paired-plugin-backends/pi-modes/list' \
  -H 'Content-Type: application/json' \
  -d '{"revision":"dev","input":{"scope":"all"}}'

# Define a project-local mode
curl -s -X POST 'http://localhost:8504/api/paired-plugin-backends/pi-modes/set' \
  -H 'Content-Type: application/json' \
  -d '{"revision":"dev","input":{"name":"review","scope":"project","cwd":"/Users/me/project","mode":{"instructions":"Focus on finding bugs."}}}'
```

The plugin reads the config fresh on every operation and writes with atomic
tmp+rename updates, so it shares the files with the extension safely. The
extension loads the definitions at session start, so changes made through the
API take effect in agents on their next session (or `/reload`).

## Installation

```bash
# From a local checkout
pi install npm:pi-modes

# Or symlink into ~/.pi/agent/extensions/
ln -s /path/to/pi-modes ~/.pi/agent/extensions/pi-modes
```

The server plugin is declared in `package.json` under `piWeb.plugins`
(machine-specific, enabled by default), but the gateway only loads it when the
package is registered with its plugin catalog. Register the package directory in
the `packages` list of `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    "/path/to/pi-modes"
  ]
}
```

Alternatively, symlink the package directory into `~/.pi-web/plugins/`. Either
way, restart the pi-web server so the catalog re-discovers it.

No browser entry is needed: the API is consumed over the plugin-backend
routes above, not through the pi-web UI.