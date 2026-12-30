/**
 * pi-modes remote control API — pi-web server plugin.
 *
 * Exposes the mode configuration (global `<agent-dir>/modes.json` and
 * per-project `<cwd>/.pi/modes.json`) over the pi-web plugin-backend routes,
 * so external clients (e.g. the PiOS iOS app) can list, read, create, and
 * delete mode definitions without going through a chat turn.
 *
 * Transport (provided by the pi-web host):
 * - POST `/paired-plugin-backends/pi-modes/:operation`
 *     body: `{ "revision": "<module revision>", "input": { ...operation input... } }`
 * - GET  `/paired-plugin-backends/pi-modes/resources/:operation`
 *     query: `?revision=<module revision>&input=<url-encoded JSON>`
 *     (read-only operations only; mutations require POST or a channel)
 * - WS   `/paired-plugin-backends/pi-modes/channels/:operation`
 *     first frame must be `{ "version": 1, "kind": "open", "revision": "...", "input": {...} }`;
 *     every later frame is `{ "version": 1, "kind": "data", "data": { ...input... } }`
 *     and gets one result frame in reply.
 *
 * Operations:
 * - `list`   {scope?: "all"|"global"|"project", cwd?}
 * - `get`    {name, cwd?}
 * - `set`    {name, mode: {...}, scope?: "global"|"project", cwd?}
 * - `delete` {name, scope?: "global"|"project", cwd?}
 * - `status` {}
 *
 * Mode names are matched case-insensitively, mirroring the extension's `/mode`
 * command. `set` replaces the whole definition (it does not merge fields).
 *
 * Note: the *active* mode is per-session state inside the running Pi agent and
 * is not reachable from this plugin. To activate a mode, send `/mode <name>`
 * (for example through the gateway's session commands API); this API manages
 * the definitions themselves.
 *
 * The on-disk format is identical to the one used by the extension in
 * `index.ts` (a flat `{ "<name>": { ...definition... } }` object); writes use
 * atomic tmp+rename updates so concurrent clients never observe a
 * half-written file. The extension reads the files at session start, so
 * definition changes take effect on the next session (or /reload).
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Thinking levels accepted in a mode definition, in increasing intensity. */
const KNOWN_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** Keys a mode definition may contain; anything else is a typo and rejected. */
const DEFINITION_KEYS = ["description", "instructions", "tools", "model", "thinkingLevel"];
/** Operations that never mutate the config, and therefore may run over GET. */
const READ_ONLY_OPERATIONS = new Set(["list", "get", "status"]);

// ---------------------------------------------------------------------------
// Config paths and persistence (same files and format as the extension)
// ---------------------------------------------------------------------------

function expandTildePath(value) {
	if (value === "~") return homedir();
	if (value.startsWith("~/")) return join(homedir(), value.slice(2));
	return value;
}

/**
 * The global config lives in the agent directory. Mirrors the extension's
 * resolution: `$PI_CODING_AGENT_DIR` when set, otherwise `~/.pi/agent`.
 */
function getGlobalPath() {
	const envDir = process.env.PI_CODING_AGENT_DIR;
	const base = envDir ? expandTildePath(envDir) : join(homedir(), ".pi", "agent");
	return join(base, "modes.json");
}

/** The project config lives inside the workspace: `<cwd>/.pi/modes.json`. */
function getProjectPath(cwd) {
	return join(cwd, ".pi", "modes.json");
}

/**
 * Load a modes config file. A missing or malformed file yields an empty config:
 * the extension behaves the same way, and a repair `set` then overwrites the
 * bad file.
 */
function loadConfig(path) {
	if (!existsSync(path)) return {};
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
	} catch {
		// Fall through to an empty config on malformed data.
	}
	return {};
}

function saveConfig(path, config) {
	const dir = dirname(path);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const tmpPath = `${path}.tmp.${randomBytes(6).toString("hex")}`;
	writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
	renameSync(tmpPath, path);
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

function requireString(value, field) {
	if (typeof value !== "string") throw new Error(`${field} must be a string`);
	const trimmed = value.trim();
	if (!trimmed) throw new Error(`${field} must be non-empty`);
	return trimmed;
}

function optionalString(value, field) {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw new Error(`${field} must be a string`);
	return value;
}

/**
 * Validate a mode definition: known keys only, `instructions` required, and
 * each field typed. Returns a normalized copy (unknown keys rejected, so a
 * typo like `instrunctions` fails loudly instead of being silently dropped).
 */
function validateDefinition(name, input) {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		throw new Error("mode must be an object");
	}
	const definition = {};
	for (const key of Object.keys(input)) {
		if (!DEFINITION_KEYS.includes(key)) {
			throw new Error(`unknown field "${key}" in mode "${name}"`);
		}
	}
	const instructions = optionalString(input.instructions, "instructions");
	if (instructions === undefined || !instructions.trim()) {
		throw new Error(`mode "${name}" must have non-empty instructions`);
	}
	definition.instructions = instructions;

	if (input.description !== undefined) {
		if (typeof input.description !== "string") throw new Error("description must be a string");
		definition.description = input.description;
	}
	if (input.tools !== undefined) {
		if (!Array.isArray(input.tools) || input.tools.some((t) => typeof t !== "string")) {
			throw new Error("tools must be an array of strings");
		}
		definition.tools = [...input.tools];
	}
	if (input.model !== undefined) {
		if (!input.model || typeof input.model !== "object" || Array.isArray(input.model)) {
			throw new Error("model must be an object with { provider, id }");
		}
		const provider = optionalString(input.model.provider, "model.provider");
		const id = optionalString(input.model.id, "model.id");
		if (!provider || !id) throw new Error("model.provider and model.id must be non-empty strings");
		definition.model = { provider, id };
	}
	if (input.thinkingLevel !== undefined) {
		const level = optionalString(input.thinkingLevel, "thinkingLevel");
		if (!KNOWN_THINKING_LEVELS.includes(level)) {
			throw new Error(`thinkingLevel must be one of ${KNOWN_THINKING_LEVELS.join(", ")}`);
		}
		definition.thinkingLevel = level;
	}
	return definition;
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/** Read the merged view the extension sees: project definitions win per name. */
function readMerged(cwd) {
	const global = loadConfig(getGlobalPath());
	const project = cwd ? loadConfig(getProjectPath(cwd)) : {};
	return { global, project, merged: { ...global, ...project } };
}

/**
 * Resolve a user-supplied mode name to its canonical key, matching
 * case-insensitively the way the extension's `/mode` command does. Returns
 * undefined when no mode has that name.
 */
function findModeKey(config, name) {
	const lowered = name.toLowerCase();
	return Object.keys(config).find((key) => key.toLowerCase() === lowered);
}

function listOperation(input) {
	const cwd = optionalPath(input.cwd, "cwd");
	const filter = (optionalString(input.scope, "scope") ?? "all").toLowerCase();
	if (filter !== "all" && filter !== "global" && filter !== "project") {
		throw new Error(`scope must be one of "all", "global", or "project"`);
	}
	const { global, project, merged } = readMerged(cwd);
	const names = Object.keys(merged).sort((a, b) => a.localeCompare(b));
	if (filter === "project") {
		const scoped = Object.fromEntries(names.filter((n) => Object.hasOwn(project, n)).map((n) => [n, project[n]]));
		return { count: Object.keys(scoped).length, modes: scoped };
	}
	if (filter === "global") {
		const scoped = Object.fromEntries(names.filter((n) => Object.hasOwn(global, n)).map((n) => [n, global[n]]));
		return { count: Object.keys(scoped).length, modes: scoped };
	}
	return { count: names.length, modes: merged };
}

function getOperation(input) {
	const name = requireString(input.name, "name");
	const cwd = optionalPath(input.cwd, "cwd");
	const { global, project, merged } = readMerged(cwd);
	const key = findModeKey(merged, name);
	if (key === undefined) {
		throw new Error(`Unknown mode: ${name}`);
	}
	// Report the store that defines the name: project wins (matching the merge),
	// otherwise global.
	const store = Object.hasOwn(project, key) ? "project" : "global";
	return { name: key, mode: merged[key], definedIn: store };
}

function setOperation(input) {
	const name = requireString(input.name, "name");
	const cwd = optionalPath(input.cwd, "cwd");
	const scoped = targetStore(name, optionalString(input.scope, "scope"), cwd);

	const modesPath = scoped === "project" ? getProjectPath(cwd) : getGlobalPath();
	const config = loadConfig(modesPath);
	// Write under the canonical key: an existing mode whose name only differs in
	// case is replaced, not duplicated (mirrors the extension's matching).
	const key = findModeKey(config, name) ?? name;
	// `set` replaces the whole definition: what you send is what you get back.
	// Partial updates need a get-then-set on the client side.
	const next = validateDefinition(name, input.mode);
	const resolved = { ...config, [key]: next };
	saveConfig(modesPath, resolved);

	const modes = Object.keys(resolved).sort((a, b) => a.localeCompare(b));
	return {
		ok: true,
		scope: scoped,
		name: key,
		definedIn: scoped,
		count: modes.length,
		modes: Object.fromEntries(modes.map((m) => [m, resolved[m]])),
	};
}

function deleteOperation(input) {
	const name = requireString(input.name, "name");
	const cwd = optionalPath(input.cwd, "cwd");
	const scoped = targetStore(name, optionalString(input.scope, "scope"), cwd);

	const modesPath = scoped === "project" ? getProjectPath(cwd) : getGlobalPath();
	const config = loadConfig(modesPath);
	const key = findModeKey(config, name);
	if (key === undefined) {
		throw new Error(`Not found in ${scoped} config: ${name}`);
	}
	const { [key]: _removed, ...rest } = config;
	saveConfig(modesPath, rest);
	return { ok: true, deleted: key, scope: scoped, remaining: Object.keys(rest).length };
}

function statusOperation(_input) {
	const globalPath = getGlobalPath();
	const global = loadConfig(globalPath);
	return {
		ok: true,
		defaultPrefix: "mode:",
		knownThinkingLevels: KNOWN_THINKING_LEVELS,
		stores: {
			global: { path: globalPath, count: Object.keys(global).length },
		},
	};
}

/**
 * Resolve which store a write or delete should target. An explicit `scope`
 * input wins; otherwise the store that currently defines the name wins
 * (project first, matching the merge precedence), and a name that is defined
 * nowhere defaults to the global store.
 */
function targetStore(name, requested, cwd) {
	if (requested !== undefined) {
		const lowered = requested.toLowerCase();
		if (lowered !== "project" && lowered !== "global") {
			throw new Error('scope must be "global" or "project"');
		}
		if (lowered === "project" && !cwd) {
			throw new Error("project scope requires a cwd argument");
		}
		return lowered;
	}
	if (cwd && findModeKey(loadConfig(getProjectPath(cwd)), name) !== undefined) return "project";
	if (findModeKey(loadConfig(getGlobalPath()), name) !== undefined) return "global";
	return "global";
}

function optionalPath(value, field) {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw new Error(`${field} must be a string`);
	return value;
}

const OPERATIONS = {
	list: listOperation,
	get: getOperation,
	set: setOperation,
	delete: deleteOperation,
	status: statusOperation,
};

// ---------------------------------------------------------------------------
// Peer wiring
// ---------------------------------------------------------------------------

/**
 * Run one operation, converting thrown validation errors into the same
 * `{ ok: false, error }` shape every other failure already uses, so clients
 * only ever parse one response object.
 */
async function dispatch(operation, input) {
	const handler = Object.prototype.hasOwnProperty.call(OPERATIONS, operation) ? OPERATIONS[operation] : undefined;
	if (!handler) {
		return { ok: false, error: `Unknown operation: ${operation}. Available: ${Object.keys(OPERATIONS).join(", ")}` };
	}
	try {
		const result = await handler(input ?? {});
		return result && typeof result === "object" ? { ok: true, ...result } : { ok: true, result };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

export default {
	apiVersion: 5,
	name: "pi-modes",

	async activate(_context) {
		return {
			peer: {
				request: async (ctx) => dispatch(ctx.operation, ctx.input),

				resource: async (ctx) => {
					if (!READ_ONLY_OPERATIONS.has(ctx.operation)) {
						const body = JSON.stringify({
							ok: false,
							error: `Operation "${ctx.operation}" is not read-only; use the request or channel transport`,
						});
						return {
							body: new TextEncoder().encode(body),
							contentType: "application/json",
							statusCode: 405,
						};
					}
					const result = await dispatch(ctx.operation, ctx.input);
					const body = JSON.stringify(result, null, 2);
					return {
						body: new TextEncoder().encode(body),
						contentType: "application/json",
						contentLength: new TextEncoder().encode(body).byteLength,
					};
				},

				openChannel: async (ctx) => {
					// The open envelope carries the first input; later frames carry
					// further inputs for the same operation, one result frame each.
					const first = await dispatch(ctx.operation, ctx.input);
					ctx.send(first);
					return {
						receive: async (data) => {
							const input = typeof data === "string" ? JSON.parse(data) : data;
							const result = await dispatch(ctx.operation, input);
							ctx.send(result);
						},
					};
				},
			},

			health: async () => {
				try {
					const global = loadConfig(getGlobalPath());
					return {
						status: "healthy",
						details: { modes: Object.keys(global).length },
					};
				} catch (err) {
					return {
						status: "degraded",
						details: { error: err instanceof Error ? err.message : String(err) },
					};
				}
			},
		};
	},
};