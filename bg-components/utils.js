// Always-on logging (common/log/logger.js publishes createLogger/configureLogger on globalThis).
import '../common/log/logger.js';
// The background is the only writer of the debug log; content scripts send it their entries.
configureLogger({ app: 'tracker', prefix: '[UsageTracker]', role: 'background' });

// Configuration object (moved from constants.json)
const CONFIG = {
	"OUTPUT_TOKEN_MULTIPLIER": 4,
	"MODELS": [
		"Fable",
		"Opus",
		"Sonnet",
		"Haiku"
	],
	// Cost weight per API model ID - the model's input price in $/MTok. Priced per model rather
	// than per family because prices vary within a family (Opus 5.5 is cheaper than Opus 5, Sonnet
	// 5 than Sonnet 4.6). Looked up by modelWeight() in shared/dataclasses.js.
	//
	// A model priced by prompt length takes the tiered form { weight, longWeight, longAbove }: past
	// longAbove tokens of conversation, the message is priced at longWeight.
	"MODEL_WEIGHTS": {
		"claude-fable-5-2": 8,
		"claude-fable-5-1": 10,
		"claude-fable-5": 10,
		"claude-opus-5-6": 4,
		"claude-opus-5-5": 4,
		"claude-opus-5": 5,
		"claude-sonnet-5-6": 2,
		"claude-sonnet-5-5": 2,
		"claude-haiku-5-5": { "weight": 0.1, "longWeight": 0.5, "longAbove": 100000 },
		"claude-sonnet-5": 2,
		"claude-opus-4-8": 5,
		"claude-opus-4-7": 5,
		"claude-sonnet-4-6": 3,
		"claude-opus-4-6": 5,
		"claude-opus-4-5-20251101": 5,
		"claude-sonnet-4-5-20250929": 3,
		"claude-haiku-4-5-20251001": 1,
		"claude-3-opus-20240229": 15,
	},
	// Weight for a model ID not in MODEL_WEIGHTS (e.g. one released after this build), by family.
	// Each errs toward the family's higher price - over-reporting a cost is the safe direction.
	"FAMILY_MODEL_WEIGHTS": {
		"Fable": 10,
		"Opus": 5,
		"Sonnet": 3,
		"Haiku": 1
	},
	// Weight to use when even the family is unknown. Opus-equivalent, erring high for the same reason.
	"FALLBACK_MODEL_WEIGHT": 5,
	"MODEL_VERSION_MAP": {
		// DOM labels (lowercased) → API model IDs.
		// A key matches only a whole version ("fable 5" doesn't match "fable 5.2"), so order doesn't matter.
		// A label missing here is derived ("fable 5.2" -> claude-fable-5-2, see getCurrentModelVersion),
		// so only irregular IDs strictly need an entry; regular ones are listed for clarity.
		"fable 5.2": "claude-fable-5-2",
		"fable 5.1": "claude-fable-5-1",
		"fable 5": "claude-fable-5",
		"opus 5.6": "claude-opus-5-6",
		"opus 5.5": "claude-opus-5-5",
		"opus 5": "claude-opus-5",
		"sonnet 5.6": "claude-sonnet-5-6",
		"sonnet 5.5": "claude-sonnet-5-5",
		"sonnet 5": "claude-sonnet-5",
		"haiku 5.5": "claude-haiku-5-5",
		"opus 4.8": "claude-opus-4-8",
		"opus 4.7": "claude-opus-4-7",
		"sonnet 4.6": "claude-sonnet-4-6",
		"opus 4.6": "claude-opus-4-6",
		"opus 4.5": "claude-opus-4-5-20251101",
		"sonnet 4.5": "claude-sonnet-4-5-20250929",
		"haiku 4.5": "claude-haiku-4-5-20251001",
		"opus 3": "claude-3-opus-20240229",
	},
	// claude.ai's default picker selection depends on the plan: Max lands on Opus,
	// every other tier on Sonnet.
	"DEFAULT_MODEL_VERSION_BY_TIER": {
		"claude_free": "claude-sonnet-5-6",
		"claude_pro": "claude-sonnet-5-6",
		"claude_team": "claude-sonnet-5-6",
		"claude_max_5x": "claude-opus-5-6",
		"claude_max_20x": "claude-opus-5-6"
	},
	// Used only when the tier isn't known yet (e.g. a content script before the first
	// updateUsage arrives). Matches the claude_free row, which is where an unresolvable
	// tier already degrades to.
	"DEFAULT_MODEL_VERSION": "claude-sonnet-5-6",
	// Tokens priced for a merged-experience compaction summary. Its real size (CompactionDivider
	// post_tokens) exists only in the new API, which this background can't call (see getData). Observed:
	// 2629-9916, mean ~5.2K, and post_tokens itself overstated one measured summary by ~1.7x; summaries
	// barely track the history they replace (1.4-5% of it), so a constant is about as good. Errs high.
	"COMPACTION_SUMMARY_TOKENS": 6000,
	"WARNING_THRESHOLD": 0.9,
	"PEAK_SESSION_MULTIPLIER": 1.5,
	"WARNING": {
		"PERCENT_THRESHOLD": 0.9,
		"LENGTH_FRACTION": 0.75, // of the next message's context window (CONTEXT_WINDOWS): earlier than the usage bars, so there's room to wrap up
		"LENGTH": 500000, // total context, system prompt included (see SYSTEM_PROMPT_TOKENS); only for a model with no CONTEXT_WINDOWS entry
		"COST": 1000000
	},
	// Each model's context window, keyed like MODEL_WEIGHTS (API ID without its date suffix), as
	// { chat, workspace: [window, compactAt] }. `chat` is a plain chat, from the help article's "Chat
	// with Claude" table (support.claude.com 8606394, read 2026-10-09, 5.6 models 2026-12-22; 200K is its
	// default for an unlisted model): it can't be measured. `workspace` is a workspace-upgraded chat, which
	// runs on a Claude Code session, measured 2026-12-31 by switching a session's model:
	// - window: get_context_usage's maxTokens. The chat's own reading beats it (getContextWindow).
	// - compactAt: the `threshold` of the autocompact_state event the session logs, mostly 80% of
	//   (window - 20K). NOT get_context_usage's autoCompactThreshold (window - 33K), which is what this
	//   used to be: a chat compacted at 787K, not 967K. That one is kept only for the models whose event
	//   says enforced: false (Opus 4.5, Haiku 4.5: 144K there).
	"CONTEXT_WINDOWS": {
		"claude-fable-5-2": { chat: 1000000, workspace: [1000000, 784000] },
		"claude-fable-5-1": { chat: 1000000, workspace: [1000000, 784000] },
		"claude-fable-5": { chat: 500000, workspace: [1000000, 784000] },
		"claude-opus-5-6": { chat: 1000000, workspace: [1000000, 784000] },
		"claude-opus-5-5": { chat: 1000000, workspace: [1000000, 784000] },
		"claude-opus-5": { chat: 1000000, workspace: [1000000, 784000] },
		"claude-opus-4-8": { chat: 500000, workspace: [1000000, 784000] },
		"claude-opus-4-7": { chat: 500000, workspace: [1000000, 784000] },
		"claude-opus-4-6": { chat: 500000, workspace: [576000, 444800] },
		"claude-opus-4-5": { chat: 200000, workspace: [200000, 167000] },
		"claude-3-opus": { chat: 200000, workspace: [200000, 182904] },
		"claude-sonnet-5-6": { chat: 1000000, workspace: [500000, 384000] },
		"claude-sonnet-5-5": { chat: 1000000, workspace: [500000, 384000] },
		"claude-sonnet-5": { chat: 1000000, workspace: [500000, 384000] },
		"claude-sonnet-4-6": { chat: 500000, workspace: [200000, 167000] },
		// Out of the picker, so its workspace figure can't be measured: assumed like Opus 4.5 and Haiku
		// 4.5, the other pre-4.6 models. Still reached by conversations that used it.
		"claude-sonnet-4-5": { chat: 200000, workspace: [200000, 167000] },
		"claude-haiku-5-5": { chat: 1000000, workspace: [500000, 384000] },
		"claude-haiku-4-5": { chat: 200000, workspace: [200000, 167000] },
	},
	// The fixed system prompt every conversation carries, in Claude's current (Opus 4.7+) tokenizer,
	// measured on the merged-experience prompt 2026-10-08 (claude-ext-common scripts/bard/README.md,
	// "Fixed overhead, current variant"). Static and in the cached prefix; tool definitions live here
	// too, not on each request. Assumes the variant most chats get: some chats switch to a Claude Code
	// variant after their environment is set up, ~7K smaller. Legacy accounts get the same figures.
	"SYSTEM_PROMPT_TOKENS": {
		"behavior": 28600,	// claude_behavior, agentic_behavior, search + copyright, image search, citations, end_conversation, thinking
		"tools": 58500,		// the 60 built-in tool schemas
		"skills": 5500,		// available_skills; per-account, measured with 22 skills
		"trailing": 2300	// trailing system text plus the first turn's reminders
	},
	// Added when the account has conversation preferences: the section explaining how to apply them
	// (the preference text itself is counted separately).
	"PREFERENCES_SECTION_TOKENS": 2000,
	// Prompt sections and tool schemas that only exist with a setting on, keyed by the flag
	// getAccountSettings reports (same tokenizer and source as SYSTEM_PROMPT_TOKENS).
	"FEATURE_PROMPT_TOKENS": {
		"memory": 24800,				// memory_filesystem and its guidance + 6 memory tools (memory files not included)
		"enabled_saffron_search": 3700,	// past_chats_tools + conversation_search, read_conversation, recent_chats
		"inline_visuals": 4200			// visualizer sections + the visualize read_me / show_widget tools
	},
	"CACHING_MULTIPLIER": 0, // Seems to be free.
	// o200k undercounts against Claude's real tokenizer; this closes the gap. Lives in CONFIG
	// rather than on TokenCounter so the content script gets the same figure via getConfig —
	// sse_bridge.js counts the streamed reply locally and must agree with the background.
	"ESTIMATION_MULTIPLIER": 1.4,
	"EXTRA_USAGE_CACHING_MULTIPLIER": 0.1, // Cache reads cost 10% of input during extra usage
	// How close two reset timestamps must be to count as the same usage window. Lives in CONFIG,
	// like ESTIMATION_MULTIPLIER and for the same reason: content-components/sse_bridge.js gets it
	// via getConfig, and its in-page guard must agree with what storeSseUsage persists in
	// bg-components/claude-api.js. Two copies of this number would drift.
	"SSE_SAME_WINDOW_TOLERANCE_MS": 60 * 1000,
	"TOKEN_CACHING_DURATION_MS": 60 * 60 * 1000, // 1 hour
	"ESTIMATED_CAPS": {
		// I have no idea. This is very napkin math.
		"claude_free": {
			"session": 375000
		},
		"claude_pro": {},
		"claude_team": {},
		// Genuinely mostly just vibes here, this is just a first draft

		// V5.2 will do telemetry to refine these values
		"claude_max_5x": {
			"session": 15 * 10 ** 6,
			"weekly": 150 * 10 ** 6,	// 10 sessions
			"sonnetWeekly": 90 * 10 ** 6 // Same as weekly but compensated for sonnet
		},
		"claude_max_20x": {}
	}
};

function fillEstimatedCaps(caps) {
	// Multipliers relative to pro (the base tier)
	const tierMultipliers = {
		claude_pro: 1,
		claude_team: 1.25, // Just based off the price, no idea how to differentiate between standard and premium team seats
		claude_max_5x: 5,
		claude_max_20x: 20,
	};

	const tiers = Object.keys(tierMultipliers);

	// For session and weekly: find the first tier that has a value,
	// normalize it back to "pro-equivalent", then fill in the rest.
	// Priority order: pro → 5x → 20x (due to tiers array order)
	for (const key of ['session', 'weekly']) {
		const sourceTier = tiers.find(t => caps[t]?.[key] != null);
		if (!sourceTier) continue;

		const proEquivalent = caps[sourceTier][key] / tierMultipliers[sourceTier];

		for (const tier of tiers) {
			caps[tier] ??= {};
			caps[tier][key] ??= proEquivalent * tierMultipliers[tier];
		}
	}

	// fableWeekly is half of the (all-model) weekly cap on every tier that has one
	for (const tier of tiers) {
		if (caps[tier]?.weekly != null) {
			caps[tier].fableWeekly ??= caps[tier].weekly / 2;
		}
	}

	// sonnetWeekly only lives on max_5x and max_20x (4x relationship)
	const max5x = caps.claude_max_5x;
	const max20x = caps.claude_max_20x;
	if (max5x && max20x) {
		if (max5x.sonnetWeekly != null && max20x.sonnetWeekly == null) {
			max20x.sonnetWeekly = max5x.sonnetWeekly * 4;
		} else if (max20x.sonnetWeekly != null && max5x.sonnetWeekly == null) {
			max5x.sonnetWeekly = max20x.sonnetWeekly / 4;
		}
	}

	return caps;
}

CONFIG.ESTIMATED_CAPS = fillEstimatedCaps(CONFIG.ESTIMATED_CAPS);

const isElectron = chrome.action === undefined || navigator.userAgent.includes("Electron");
// Retired keys: the old debug toggles, the Google Drive / GitHub sync-source token cache, and the
// file token cache that also held metadata estimates (now fileTokensV2).
browser.storage.local.remove(['force_debug', 'debug_mode_until', 'syncTokens', 'fileTokens']).catch(() => { });

// Once: empty the log written up to 6.6.1, which kept tab responses (bits of chat content among them)
// and the org's name. The cutoff (see _logAppend) drops what tabs still have batched.
browser.storage.local.get('oldLogsCleared').then(({ oldLogsCleared }) => oldLogsCleared || browser.storage.local.set({
	debug_logs: [], debug_logs_cleared_at: new Date().toISOString(), oldLogsCleared: true
})).catch(() => { });

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// sender is the module name ("background", "claude-api", ...). Kept as a function for the existing
// `Log = (...args) => RawLog('<module>', ...args)` wrappers.
function RawLog(sender, ...args) {
	createLogger(sender)(...args);
}

async function Log(...args) {
	await RawLog("utils", ...args);
}

class StoredMap {
	constructor(storageKey) {
		this.storageKey = storageKey;
		this.map = new Map();
		this.initialized = null;
	}

	async ensureInitialized() {
		if (!this.initialized) {
			this.initialized = getStorageValue(this.storageKey, []).then(storedArray => {
				this.map = new Map(storedArray);
			});
		}
		return this.initialized;
	}

	async set(key, value, lifetime = null) {
		await this.ensureInitialized();
		const storedValue = lifetime ? {
			value,
			expires: Date.now() + lifetime
		} : value;
		this.map.set(key, storedValue);
		await setStorageValue(this.storageKey, Array.from(this.map));
	}

	async get(key) {
		await this.ensureInitialized();
		const storedValue = this.map.get(key);

		if (!storedValue) return undefined;

		if (!storedValue.expires) return storedValue;

		if (Date.now() > storedValue.expires) {
			await this.delete(key);
			return undefined;
		}

		return storedValue.value;
	}

	async has(key) {
		await this.ensureInitialized();
		const storedValue = this.map.get(key);

		if (!storedValue) return false;

		if (!storedValue.expires) return true;

		if (Date.now() > storedValue.expires) {
			await this.delete(key);
			return false;
		}

		return true;
	}

	async delete(key) {
		await this.ensureInitialized();
		this.map.delete(key);
		await setStorageValue(this.storageKey, Array.from(this.map));
	}

	async entries() {
		await this.ensureInitialized();
		const entries = [];
		for (const [key, storedValue] of this.map.entries()) {
			if (storedValue.expires && Date.now() > storedValue.expires) {
				await this.delete(key);
				continue;
			}
			entries.push([
				key,
				storedValue.expires ? storedValue.value : storedValue
			]);
		}
		return entries;
	}

	// Drops every expired entry in one pass, with a single write.
	//
	// get/has/entries only evaluate expiry for the keys they happen to touch, and set() serialises
	// the map untouched — so a TTL'd entry whose key is never read again is never reclaimed, and
	// storage grows for as long as new keys keep arriving. Callers that write far more keys than
	// they read back (pendingRequests: one per conversation, read only if you revisit it) need to
	// sweep explicitly.
	async prune() {
		await this.ensureInitialized();
		const now = Date.now();
		let removed = 0;
		for (const [key, storedValue] of [...this.map.entries()]) {
			if (storedValue && storedValue.expires && now > storedValue.expires) {
				this.map.delete(key);
				removed++;
			}
		}
		if (removed > 0) await setStorageValue(this.storageKey, Array.from(this.map));
		return removed;
	}

	async clear() {
		this.map.clear();
		await setStorageValue(this.storageKey, []);
	}
}


// Browser storage helpers
function getOrgStorageKey(orgId, type) {
	return `claudeUsageTracker_v6_${orgId}_${type}`;
}

async function setStorageValue(key, value) {
	await browser.storage.local.set({ [key]: value });
	return true;
}

async function getStorageValue(key, defaultValue = null) {
	const result = await browser.storage.local.get(key) || {};
	return result[key] ?? defaultValue;
}

async function removeStorageValue(key) {
	await browser.storage.local.remove(key);
	return true;
}

// Background -> Content messaging. Never log the messages or responses: they can carry chat content.
async function sendTabMessage(tabId, message, maxRetries = 10, delay = 100) {
	let counter = maxRetries;
	while (counter > 0) {
		try {
			return await browser.tabs.sendMessage(tabId, message);
		} catch (error) {
			if (error.message?.includes('Receiving end does not exist')) {
				await new Promise(resolve => setTimeout(resolve, delay));
			} else {
				// For any other error, throw immediately
				throw error;
			}
		}
		counter--;
	}
	throw new Error(`Failed to send message to tab ${tabId} after ${maxRetries} retries.`);
}

// Content -> Background messaging
class MessageHandlerRegistry {
	constructor() {
		this.handlers = new Map();
	}

	register(messageTypeOrHandler, handlerFn = null) {
		if (typeof messageTypeOrHandler === 'function') {
			this.handlers.set(messageTypeOrHandler.name, messageTypeOrHandler);
		} else {
			this.handlers.set(messageTypeOrHandler, handlerFn);
		}
	}

	async handle(message, sender) {
		const handler = this.handlers.get(message.type);
		if (!handler) {
			await Log("warn", `No handler for message type: ${message.type}`);
			return null;
		}

		// Extract common parameters
		const orgId = message.orgId;

		// Pass common parameters to the handler
		return handler(message, sender, orgId);
	}
}
const messageRegistry = new MessageHandlerRegistry();
export {
	CONFIG,
	isElectron,
	sleep,
	RawLog,
	StoredMap,
	getOrgStorageKey,
	getStorageValue,
	setStorageValue,
	removeStorageValue,
	sendTabMessage,
	messageRegistry
};