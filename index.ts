/**
 * Pi Modes Extension
 *
 * Manages chat/code/review modes as presets that configure the system prompt, tools,
 * model, and thinking level. Modes are defined in JSON config files and can be
 * activated via the /mode command, the /modes listing, or by the model calling
 * the switch_mode tool.
 *
 * Config files (merged, project takes precedence):
 * - ~/.pi/agent/modes.json (global)
 * - <cwd>/.pi/modes.json (project-local)
 *
 * Example modes.json:
 * ```json
 * {
 *   "chat": {
 *     "description": "Conversational mode for discussion and questions",
 *     "instructions": "You are in CHAT MODE. Focus on clear explanations and helpful discussion. Be conversational and accessible.",
 *     "tools": ["read", "grep", "find", "ls"],
 *     "thinkingLevel": "low"
 *   },
 *   "code": {
 *     "description": "Implementation mode for writing and editing code",
 *     "instructions": "You are in CODE MODE. Focus on delivering working code. Be thorough and implement complete solutions, not stubs.",
 *     "tools": ["read", "write", "edit", "bash", "grep", "find", "ls"],
 *     "thinkingLevel": "high"
 *   }
 * }
 * ```
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

interface Mode {
	description?: string;
	instructions: string;
	tools?: string[];
	model?: { provider: string; id: string };
	thinkingLevel?: ThinkingLevel;
}

type ModesConfig = Record<string, Mode>;

interface OriginalState {
	model: { provider: string; id: string } | undefined;
	thinkingLevel: ThinkingLevel;
	tools: string[];
}

/**
 * Load modes from config files.
 * Project-local modes override global modes with the same name.
 */
function loadModes(cwd: string): ModesConfig {
	const globalPath = join(getAgentDir(), "modes.json");
	const projectPath = join(cwd, CONFIG_DIR_NAME, "modes.json");

	let globalModes: ModesConfig = {};
	let projectModes: ModesConfig = {};

	if (existsSync(globalPath)) {
		try {
			globalModes = JSON.parse(readFileSync(globalPath, "utf-8"));
		} catch (err) {
			console.error(`[pi-modes] Failed to load global modes from ${globalPath}: ${err}`);
		}
	}

	if (existsSync(projectPath)) {
		try {
			projectModes = JSON.parse(readFileSync(projectPath, "utf-8"));
		} catch (err) {
			console.error(`[pi-modes] Failed to load project modes from ${projectPath}: ${err}`);
		}
	}

	// Project modes override global modes with the same name
	return { ...globalModes, ...projectModes };
}

export default function modeExtension(pi: ExtensionAPI) {
	let modes: ModesConfig = {};
	let activeModeName: string | undefined;
	let originalState: OriginalState | undefined;

	function updateStatus(ctx: ExtensionContext) {
		if (!ctx.hasUI) return;
		const label = activeModeName ? `mode:${activeModeName}` : "mode:default";
		ctx.ui.setStatus("pi-modes", ctx.ui.theme.fg("accent", label));
	}

	/**
	 * Apply a mode: snapshot the current state (once), then set model, thinking, and tools.
	 * The mode's instructions are injected via before_agent_start.
	 */
	async function applyMode(name: string, ctx: ExtensionContext): Promise<boolean> {
		const mode = modes[name];
		if (!mode) {
			ctx.ui.notify(`Mode "${name}" not found. Use /modes to see available modes.`, "error");
			return false;
		}

		// Snapshot the current state before the first mode is applied
		if (originalState === undefined) {
			originalState = {
				model: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined,
				thinkingLevel: pi.getThinkingLevel(),
				tools: pi.getActiveTools(),
			};
		}

		activeModeName = name;

		if (mode.model) {
			const model = ctx.modelRegistry.find(mode.model.provider, mode.model.id);
			if (model) {
				const ok = await pi.setModel(model);
				if (!ok) {
					ctx.ui.notify(`Mode "${name}": no API key for ${mode.model.provider}/${mode.model.id}`, "warning");
				}
			} else {
				ctx.ui.notify(`Mode "${name}": model ${mode.model.provider}/${mode.model.id} not found`, "warning");
			}
		}

		if (mode.thinkingLevel) {
			pi.setThinkingLevel(mode.thinkingLevel);
		}

		// Apply tools: mode's tools + the extension's own tools (always available)
		const extensionTools = ["switch_mode", "list_modes"];
		const allTools = mode.tools ? [...new Set([...mode.tools, ...extensionTools])] : extensionTools;
		pi.setActiveTools(allTools);

		updateStatus(ctx);
		return true;
	}

	/**
	 * Clear the active mode and restore the original state.
	 */
	async function clearMode(ctx: ExtensionContext): Promise<void> {
		if (originalState) {
			if (originalState.model) {
				const model = ctx.modelRegistry.find(originalState.model.provider, originalState.model.id);
				if (model) await pi.setModel(model);
			}
			pi.setThinkingLevel(originalState.thinkingLevel);
			if (originalState.tools.length > 0) {
				pi.setActiveTools(originalState.tools);
			}
			originalState = undefined;
		}

		activeModeName = undefined;
		updateStatus(ctx);
		ctx.ui.notify("Mode cleared, defaults restored", "info");
	}

	pi.on("session_start", async (_event, ctx) => {
		modes = loadModes(ctx.cwd);
		updateStatus(ctx);

		if (!activeModeName) {
			const modeNames = Object.keys(modes);
			if (modeNames.length > 0) {
				ctx.ui.setStatus("pi-modes", ctx.ui.theme.fg("dim", `modes:${modeNames.join("/")}`));
			}
		}
	});

	pi.on("before_agent_start", async (event, _ctx) => {
		if (!activeModeName) return;
		const mode = modes[activeModeName];
		if (!mode) return;

		// Inject the mode's instructions as additional system prompt text.
		return {
			systemPrompt: event.systemPrompt + "\n\n" + mode.instructions,
		};
	});

	pi.registerCommand("mode", {
		description: "Switch to a mode or show the current mode",
		getArgumentCompletions: (prefix: string) => {
			const items = Object.keys(modes).map((name) => ({
				value: name,
				label: name,
				description: modes[name].description || `Mode: ${name}`,
			}));
			if (!prefix) return items;
			return items.filter((item) => item.value.toLowerCase().startsWith(prefix.toLowerCase()));
		},
		handler: async (args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("/mode requires interactive mode", "error");
				return;
			}

			const modeNames = Object.keys(modes);
			if (modeNames.length === 0) {
				ctx.ui.notify(
					`No modes defined. Add modes to ${join(getAgentDir(), "modes.json")} or .pi/modes.json`,
					"warning",
				);
				return;
			}

			const target = args.trim();
			if (!target) {
				// Show selector
				const choice = await ctx.ui.select("Switch to mode:", modeNames);
				if (!choice) return;
				const ok = await applyMode(choice, ctx);
				if (ok) ctx.ui.notify(`Mode "${choice}" activated`, "info");
				return;
			}

			// Direct activation
			const matched = modeNames.find((m) => m.toLowerCase() === target.toLowerCase());
			if (!matched) {
				ctx.ui.notify(`Unknown mode: "${args}". Use /mode to list available modes.`, "error");
				return;
			}

			const ok = await applyMode(matched, ctx);
			if (ok) ctx.ui.notify(`Mode "${matched}" activated`, "info");
		},
	});

	pi.registerCommand("modes", {
		description: "List all available modes",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("/modes requires interactive mode", "error");
				return;
			}

			const modeNames = Object.keys(modes);
			if (modeNames.length === 0) {
				ctx.ui.notify(
					`No modes defined. Add modes to ${join(getAgentDir(), "modes.json")} or .pi/modes.json`,
					"warning",
				);
				return;
			}

			const currentMode = activeModeName || "default (no mode)";
			const lines = [`Current mode: ${currentMode}`, "", "Available modes:"];
			for (const name of modeNames) {
				const mode = modes[name];
				const active = name === activeModeName ? " (active)" : "";
				const desc = mode.description ? ` - ${mode.description}` : "";
				lines.push(`  ${name}${active}${desc}`);
			}
			lines.push("", "Use /mode <name> to switch, or /mode to see the selector.");
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.registerCommand("mode-off", {
		description: "Clear the active mode and restore defaults",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("/mode-off requires interactive mode", "error");
				return;
			}
			await clearMode(ctx);
		},
	});

	// Tool: list_modes — the model can discover available modes
	pi.registerTool({
		name: "list_modes",
		label: "List Modes",
		description: "List all available modes and their descriptions. Use when you need to see what modes are available to switch to.",
		promptSnippet: "List available modes (chat, code, review, etc.)",
		promptGuidelines: [
			"Use list_modes when the user asks what modes are available, or when you need to discover mode names before switching.",
		],
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const modeNames = Object.keys(modes);
			if (modeNames.length === 0) {
				return {
					content: [{ type: "text", text: "No modes defined." }],
					details: { modes: [] },
				};
			}

			const lines: string[] = [];
			for (const name of modeNames) {
				const mode = modes[name];
				const active = name === activeModeName ? " (active)" : "";
				const desc = mode.description ? ` - ${mode.description}` : "";
				lines.push(`${name}${active}${desc}`);
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { modes: modeNames },
			};
		},
	});

	// Tool: switch_mode — the model can switch modes itself
	pi.registerTool({
		name: "switch_mode",
		label: "Switch Mode",
		description:
			"Switch the active mode, which changes the system prompt instructions, tools, model, and thinking level. Use when the user asks to switch modes, or when a task would benefit from a different mode's instructions and tools.",
		promptSnippet: "Switch to a different mode (e.g., chat, code, review)",
		promptGuidelines: [
			"Use switch_mode when the user asks to switch to a different mode, or when the task would benefit from a different mode's instructions and tools.",
			"When switching modes, specify the mode name exactly as it appears in list_modes.",
		],
		parameters: Type.Object({
			mode: Type.String({
				description: "The mode name to switch to (e.g., 'chat', 'code', 'review'). Use list_modes to see available modes.",
			}),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const target = params.mode;
			const modeNames = Object.keys(modes);
			const matched = modeNames.find((m) => m.toLowerCase() === target.toLowerCase());

			if (!matched) {
				return {
					content: [{ type: "text", text: `Unknown mode: "${target}". Available modes: ${modeNames.join(", ")}` }],
					details: { error: "unknown_mode", target },
				};
			}

			const ok = await applyMode(matched, ctx);
			if (!ok) {
				return {
					content: [{ type: "text", text: `Failed to switch mode "${matched}".` }],
					details: { error: "apply_failed", target },
				};
			}

			return {
				content: [{ type: "text", text: `Switched to mode "${matched}"` }],
				details: { mode: matched },
			};
		},
	});
}