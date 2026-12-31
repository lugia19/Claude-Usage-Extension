import { CONFIG, StoredMap, getStorageValue, setStorageValue } from './utils.js';

// Text of one content block, for token counting, in one of two views:
//
// - Context (asOutput = false): what later turns send back to the model. Thinking drops out after
//   its own turn; tool results do NOT. Verified 2026-10-07 (merged experience, Haiku 4.5): with
//   tools forbidden, the model quoted lines from a file it had Read two turns earlier, and listed
//   all ten results of an earlier web search, not just the one it cited.
// - Output (asOutput = true): what the model generated - text, thinking and tool inputs. Tool
//   results are excluded: they are fed to the model, not produced by it.
//
// Web-search results only carry title/url here; the page text the model saw is never exposed, so
// it can't be counted.
function getTextFromContent(content, asOutput = false) {
	let textPieces = [];

	if (content.text) {
		textPieces.push(content.text);
	}

	if (content.thinking && asOutput) {
		textPieces.push(content.thinking);
	}

	if (content.input) {
		textPieces.push(JSON.stringify(content.input));
	}

	if (content.type === "tool_result" && asOutput) {
		return textPieces;
	}

	if (Array.isArray(content.content)) {
		for (const nestedContent of content.content) {
			textPieces = textPieces.concat(getTextFromContent(nestedContent, asOutput));
		}
	} else if (content.content && typeof content.content === 'object') {
		textPieces = textPieces.concat(getTextFromContent(content.content, asOutput));
	}

	return textPieces;
}

// Claude's tokenizer isn't public: counts are o200k_base's, scaled (ESTIMATION_MULTIPLIER).
class TokenCounter {
	constructor() {
		this.tokenizer = GPTTokenizer_o200k_base;
	}

	countText(text) {
		if (!text) return 0;
		return Math.round(this.tokenizer.countTokens(text) * CONFIG.ESTIMATION_MULTIPLIER);
	}

	// From the file's metadata, by its type
	countFile(fileMetadata) {
		if (fileMetadata.file_kind === "image") {
			const width = fileMetadata.preview_asset.image_width;
			const height = fileMetadata.preview_asset.image_height;
			return Math.min(1600, Math.ceil((width * height) / 750));
		} else if (fileMetadata.file_kind === "document") {
			// claude.ai's own figure (a flat 1,570 per page, 2026-10).
			return fileMetadata.document_asset.token_count ?? 2250 * fileMetadata.document_asset.page_count;
		}
		return 0;
	}
}

// How long an org stays "known" without being seen again. Refreshed on every sighting so active
// accounts persist; idle ones drop out so the popup doesn't keep listing accounts you no longer use.
const KNOWN_ORG_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Token storage manager (simplified - only org ID tracking and total tokens)
class TokenStorageManager {
	constructor() {
		// TTL'd set of orgs we've seen recently (value is unused; the key + expiry is the data).
		this.knownOrgs = new StoredMap('knownOrgsV2');
	}

	async addOrgId(orgId) {
		if (!orgId) return; // a page that loaded before claude.ai set its org cookie
		// Always write to refresh the TTL on every sighting.
		await this.knownOrgs.set(orgId, true, KNOWN_ORG_TTL_MS);
	}

	// Non-expired orgs we've seen recently (entries() prunes expired keys on read).
	async getKnownOrgIds() {
		// filter: older builds could store a null org (see addOrgId) that lingers until its TTL runs
		// out; removable a week after this ships
		return (await this.knownOrgs.entries()).map(([orgId]) => orgId).filter(Boolean);
	}

	async getTotalTokens() {
		return await getStorageValue('totalTokensTracked', 0);
	}

	async addToTotalTokens(tokens) {
		const current = await this.getTotalTokens();
		await setStorageValue('totalTokensTracked', current + tokens);
	}
}

const tokenCounter = new TokenCounter();
const tokenStorageManager = new TokenStorageManager();
export { getTextFromContent, tokenCounter, tokenStorageManager };