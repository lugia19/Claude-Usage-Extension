import { isElectron, getStorageValue } from './utils.js';
import { getStrategy } from './container-strategy.js';

// The log viewer's "Copy debug info" (common/log/viewer.js): what every bug report needs, as a
// collapsed Markdown JSON block. It gets pasted into public GitHub issues, so nothing in it may
// identify the user: no org name (it can hold their email), no ids, no amounts of money, nothing
// from a chat.

const UUID = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
const EMAIL = /[^\s"'<>]+@[^\s"'<>]+\.[^\s"'<>]+/g;

// An amount of money in a sentence, or a string that is nothing but a number.
const MONEY = /\p{Sc}\s?\d[\d.,]*|\d[\d.,]*\s?\p{Sc}|^\s*-?\d[\d.,]*\s*$/gu;

// The numbers worth keeping: percentages and times. Any other number in these responses may be
// money, so only whether it is zero or not is kept: an allowlist, since claude.ai can add fields at
// any time.
const SAFE_NUMBER = /percent|utilization|^resetsAt$|^runsOutAt$/;

const scrubText = (text) => text.replace(UUID, '<id>').replace(EMAIL, '<email>').replace(MONEY, '<number>');

function scrub(value, key = '') {
	if (typeof value === 'string') return scrubText(value);
	if (typeof value === 'number') return value === 0 || SAFE_NUMBER.test(key) ? value : '<number>';
	if (Array.isArray(value)) return value.map(item => scrub(item, key));
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrubText(k), scrub(v, k)]));
	}
	return value;
}

// A failure is often the answer, so it takes the place of the value.
// claude.ai's error code tells an expired login (account_session_invalid) from other refusals.
const orError = (promise) => promise.catch(error => {
	const code = error.snippet?.match(/"error_code":\s*"(\w+)"/)?.[1];
	return { error: scrubText(String(error)), ...(code && { code }) };
});

async function describeAccount({ orgId, ctx }, activeOrgId) {
	const api = getStrategy().apiFor(ctx, orgId);
	const active = activeOrgId && { activeInThisTab: orgId === activeOrgId };
	// First, and alone: a signed-out container fails every request, and each failure is logged in the
	// very log this is opened from.
	const usageResponse = await orError(api.getUsageLimits());
	if (!usageResponse || usageResponse.error) return { ...active, usageResponse: scrub(usageResponse) };

	const [usageData, org] = await Promise.all([
		orError(api.getUsageData()),
		api.getOrgInfo(), // never rejects: null on failure
	]);
	const { orgId: _orgId, ...parsed } = usageData.toJSON?.() ?? usageData;
	return {
		...active,
		// What getSubscriptionTier works the tier out from.
		org: org && {
			capabilities: org.capabilities,
			rate_limit_tier: org.rate_limit_tier,
			raven_type: org.raven_type,
		},
		parsed: scrub(parsed),
		usageResponse: scrub(usageResponse),
	};
}

async function getDebugInfo(message, sender) {
	const strategy = getStrategy();
	// Opened over claude.ai, the viewer's tab is that page; opened on its own, it has no account.
	const activeOrgId = sender.tab?.url?.startsWith('https://claude.ai/')
		? await strategy.activeOrgForTab(sender.tab)
		: null;
	const accounts = await strategy.listAccounts();

	const info = {
		generatedAt: new Date().toISOString(),
		version: browser.runtime.getManifest().version,
		userAgent: navigator.userAgent,
		platform: await orError(browser.runtime.getPlatformInfo()),
		electron: isElectron,
		brave: await getStorageValue('isBrave', false),
		language: await getStorageValue('lastLang', null),
		settings: {
			extraUsageAgainstLimit: await getStorageValue('extraUsageAgainstLimit', null),
			sidebarDisplay: await getStorageValue('sidebarDisplay', null),
			lengthDisplayHidden: await getStorageValue('lengthDisplayHidden', null),
			resetNotifEnabled: await getStorageValue('resetNotifEnabled', null),
			resetNotifThreshold: await getStorageValue('resetNotifThreshold', null),
		},
		accounts: await Promise.all(accounts.map(account => orError(describeAccount(account, activeOrgId)))),
	};
	return `<details><summary>Debug info</summary>\n\n\`\`\`json\n${JSON.stringify(info, null, 2)}\n\`\`\`\n\n</details>`;
}

export { getDebugInfo };
