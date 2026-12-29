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

## Installation

```bash
# From a local checkout
pi install npm:pi-modes

# Or symlink into ~/.pi/agent/extensions/
ln -s /path/to/pi-modes ~/.pi/agent/extensions/pi-modes
```