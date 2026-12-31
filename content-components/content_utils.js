'use strict';

// Constants
const BLUE_HIGHLIGHT = "#2c84db";
const RED_WARNING = "#de2929";
const AMBER_WARNING = "#f59e0b";
const SUCCESS_GREEN = "#22c55e";

// A usage percentage's color: red from the warning threshold up, blue below it.
function warningColor(pct) {
	return pct >= CONFIG.WARNING_THRESHOLD * 100 ? RED_WARNING : BLUE_HIGHLIGHT;
}

const SELECTORS = {
	MODEL_PICKER: '[data-testid="model-selector-dropdown"]',
	// "session-title-split" since the merged experience (2026-10).
	CHAT_MENU: '[data-testid="session-title-split"], [data-testid="chat-title-split"]',
	MODEL_SELECTOR: '[data-testid="model-selector-dropdown"]',
	INIT_LOGIN_SCREEN: 'button[data-testid="login-with-google"]',
	VERIF_LOGIN_SCREEN: 'input[data-testid="code"]'
};
// Global variables that will be shared across all content scripts
let CONFIG;

// Logging (common/log/logger.js): always on, to the console and the debug log viewer. Log(level?, ...args)
// keeps its old signature; the leading level argument is still accepted.
configureLogger({ app: 'tracker', prefix: '[UsageTracker]' });
const Log = createLogger('content');

// Utility functions
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// The conversation being viewed, incognito chats included (common/claude/page.js has the pieces).
function getCurrentConversationId() {
	return isIncognito() ? getIncognitoConversationId() : getConversationId();
}

// Every message carries the active org. The retry while the background wakes up lives in
// common/ext/bridge-isolated.js.
function sendBackgroundMessage(message) {
	return ClaudeExtBridge.sendBackgroundMessage('tracker', { ...message, orgId: getActiveOrgId() });
}

// Encode bytes as base64 (chunked to avoid stack overflow on large file downloads). Used to ship
// proxyFetch response bodies back to the background, which rebuilds a Response from them.
// Through FileReader, which hands over a plain string: in Firefox a fetched ArrayBuffer belongs to the
// page, and so does a Uint8Array over it, whose subarray() then throws "Permission denied to access
// property "constructor"".
function blobToBase64(blob) {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(reader.result.split(',')[1] ?? '');
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});
}

// A token count in the UI language's compact form (1M, 500K; "1 Mio." in German), for context
// windows. The full-digit form is common's fmtNum.
let compactNumberFormat = null;
function fmtCompactNum(n) {
	return (compactNumberFormat ??= new Intl.NumberFormat(currentLocale(), { notation: 'compact' })).format(Number(n));
}

// Brave hides containers from extension APIs, so the background can't read this container's cookies.
// Tell it whether we're on Brave; if so, it proxies claude.ai fetches back through this tab.
async function reportBraveStatus() {
	try {
		const isBrave = !!(navigator.brave && typeof navigator.brave.isBrave === 'function' && await navigator.brave.isBrave());
		await sendBackgroundMessage({ type: 'reportBrave', isBrave });
	} catch (e) {
		await Log("warn", "Brave detection failed:", e);
	}
}

// A fresh login can render the app before claude.ai sets the lastActiveOrg cookie, and both
// requests are per org: sent with none, they'd fetch /organizations/null/usage.
async function requestInitialData() {
	if (!getActiveOrgId()) await Log('No org cookie yet, waiting for it before requesting data');
	while (!getActiveOrgId()) await sleep(500);
	sendBackgroundMessage({ type: 'requestData' });
	sendBackgroundMessage({ type: 'initOrg' });
}

async function waitForElement(target, selector, maxTime = 1000) {
	let elapsed = 0;
	const waitInterval = 100
	while (elapsed < maxTime) {
		const element = target.querySelector(selector);
		if (element) return element;
		await sleep(waitInterval);
		elapsed += waitInterval;
	}

	return null;
}

// An unreadable picker is a standing condition, not an event: checkModelChange re-reads it every
// highUpdateFrequency ms off the rAF loop, so logging unconditionally would fill debug_logs with
// the same line hundreds of times a minute. Warn once per distinct label instead.
let lastWarnedPickerLabel = null;
function warnUnreadablePickerOnce(label) {
	if (label === lastWarnedPickerLabel) return;
	lastWarnedPickerLabel = label;
	Log("warn", "Model picker present but no known model in its label:", label);
}

// The API model id the NEXT message will use, read out of the picker. Three answers:
//   a model id    - the picker is there and names a model (mapped, or derived from its label)
//   MODEL_UNKNOWN - the picker is there but we can't make sense of it (see below)
//   null          - there is no picker to read
async function getCurrentModelVersion(maxWait = 3000) {
	const modelSelector = await waitForElement(document, SELECTORS.MODEL_PICKER, maxWait);
	// No picker: null, "not observed", and NOT the tier default. This used to return claude.ai's
	// default picker selection for the plan, which on Max is Opus, so any poll that found the
	// control unmounted (it is re-rendered with the composer; the reports were Fable conversations
	// read as Opus during long tool-heavy responses, and this was the only path that could produce
	// that) reported a "model change": the message was re-priced at the Opus weight and, since
	// isCurrentlyCached compares the reading against the conversation's own model, the cache
	// indicator vanished. A missing control is not evidence of anything; null lets every consumer
	// fall back to what the conversation itself says.
	if (!modelSelector) return null;

	// Read the BUTTON's own label rather than a descendant styling class. claude.ai's CDS redesign
	// moved `whitespace-nowrap` from an inner span onto the button itself, and querySelector never
	// matches the element it is called on - so the old lookup silently returned null and every
	// conversation was reported as the tier's default model, which killed cache tracking on every
	// chat not using that model. aria-label is the primary source (semantic, and required for a11y);
	// textContent is the backup.
	const label = (modelSelector.getAttribute('aria-label') || modelSelector.textContent || '')
		.trim().toLowerCase();

	// Searched anywhere in the label rather than at its start, because the label carries decoration on
	// both sides: "Model: " in front, the effort level ("High", "Medium") behind. A key must not be
	// followed by more of a version number, or "fable 5" would claim "fable 5.2" whenever 5.2 has no
	// entry of its own: a confident wrong model (price, window, cache claim) instead of the derived one.
	const matchedModel = Object.keys(CONFIG.MODEL_VERSION_MAP).find(key =>
		new RegExp(`${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\.?\\d)`).test(label));
	if (matchedModel) return CONFIG.MODEL_VERSION_MAP[matchedModel];

	// A model we don't ship a label for yet: build its ID from the label, so a new release keeps
	// cache tracking without a map entry. Every current model follows "Fable 5.2" -> claude-fable-5-2;
	// the map covers the ones that don't (dated snapshots, claude-3-opus). If the guess is ever wrong,
	// it reads as a model change (cache claim withheld), the same outcome as MODEL_UNKNOWN below.
	const families = CONFIG.MODELS.map(f => f.toLowerCase()).join('|');
	const derived = label.match(new RegExp(`\\b(${families})\\s+(\\d+(?:\\.\\d+)?)\\b`));
	if (derived) return `claude-${derived[1]}-${derived[2].replace('.', '-')}`;

	// Picker is there but unreadable - restyled again, or a model we can't name at all.
	// MODEL_UNKNOWN, not the tier default and not a bare null: it says "we looked and could not
	// tell", which isCurrentlyCached treats as a reason to withhold the cache claim rather than as
	// permission to skip the check. A confident wrong guess instead disables cache tracking with no
	// visible symptom - which is exactly how this rotted last time.
	warnUnreadablePickerOnce(label);
	return MODEL_UNKNOWN;
}

// The effort/thinking selection shown after the model in the picker: "Model: Opus 5.5 High".
//
// Returned as the RAW label, lowercased, and NOT mapped to an API value - deliberately. claude.ai
// renders these through react-intl (Low/Medium/High/Extra/Max on models with an effort ladder,
// thinking-mode wording like "Extended" on those without), so the visible word tracks the account
// language while the API values do not - and they don't line up anyway: "Extra" is `xhigh` in the
// request body. Mapping label -> API value would mean shipping claude.ai's translations of five
// strings across nine locales and keeping them in sync forever.
//
// We never need the value itself, only whether it CHANGED since the cache was written, and both
// sides of that comparison are taken from this same string - see isCurrentlyCached. The background
// can't supply it either: switching effort inside a conversation fires no request at all, and the
// choice is ephemeral React state that reverts to the conversation's own effort on reload. That
// reversion is what makes the reading at data-arrival time a valid baseline.
//
// It is whatever follows the model's name and version. claude.ai used to put a "·" in between and
// dropped it, which silently read as "no effort" everywhere, so a separator is skipped when present
// but never relied on. null means "not observed" - no picker, no label, a model we can't name, or
// one with no effort selector at all - which isCurrentlyCached treats as no opinion rather than as
// a change.
async function getCurrentEffortLabel(maxWait = 3000) {
	const modelSelector = await waitForElement(document, SELECTORS.MODEL_PICKER, maxWait);
	if (!modelSelector) return null;

	const label = (modelSelector.getAttribute('aria-label') || modelSelector.textContent || '').toLowerCase();
	const families = CONFIG.MODELS.map(f => f.toLowerCase()).join('|');
	const match = label.match(new RegExp(`\\b(?:${families})\\s+\\d+(?:\\.\\d+)?[\\s·]*(.*)$`));
	return match?.[1].trim() || null;
}

// Model family (Opus/Sonnet/...) for the picker's selection. Delegates so there is one parser.
//
// Returns null - not MODEL_UNKNOWN - when the model can't be identified, and that asymmetry with
// getCurrentModelVersion is deliberate. This value picks the limits and the fallback price family
// for a cost estimate, where null makes the consumers fall back to the conversation's own model;
// handing them MODEL_UNKNOWN would instead land on FALLBACK_MODEL_WEIGHT and price every unknown
// model as Opus. Estimates may degrade to something plausible, but the cache claim may not - see
// isCurrentlyCached.
async function getCurrentModel(maxWait = 3000) {
	const modelVersion = await getCurrentModelVersion(maxWait);
	if (!modelVersion || modelVersion === MODEL_UNKNOWN) return null;
	return modelFamilyFromVersion(modelVersion);
}


// Which pieces of the sidebar section the user wants shown. Purely content-side UI state — the
// background never reads it — so it lives in storage.local directly, like usageSectionCollapsed.
// Keys are limit keys ('session', 'weekly', 'fableWeekly', 'extraUsage') plus the footer links below.
// A missing key means visible, so an empty object is the default "show everything".
const SIDEBAR_DISPLAY_KEY = 'sidebarDisplay';
// The non-limit keys, so the bar logic and the settings card can tell the two apart.
const SIDEBAR_LINK_KEYS = ['desktopLink', 'qolLink', 'bugLink', 'donateLink'];

// Set the first time the user clicks any ko-fi link (the sidebar one or a card's button). Only then
// does the settings modal offer to hide the sidebar's donate link.
const DONATE_CLICKED_KEY = 'donateClicked';

function trackDonateClick(link) {
	const mark = () => browser.storage.local.set({ [DONATE_CLICKED_KEY]: true });
	link.addEventListener('click', mark);
	link.addEventListener('auxclick', mark); // middle-click opens it too
}

// Whether the LengthUI stats (length / cost / cached / messages left) are shown at all. Content-side
// only, like usageSectionCollapsed: LengthUI reads it once at boot and never mounts when it's set.
const LENGTH_DISPLAY_KEY = 'lengthDisplayHidden';

async function getSidebarDisplayPrefs() {
	const stored = await browser.storage.local.get(SIDEBAR_DISPLAY_KEY);
	const prefs = stored[SIDEBAR_DISPLAY_KEY];
	return (prefs && typeof prefs === 'object') ? prefs : {};
}

// Written whole, once, when the settings card is saved — never per-checkbox, so there is no
// read-modify-write for concurrent edits to race over.
async function setSidebarDisplayPrefs(prefs) {
	await browser.storage.local.set({ [SIDEBAR_DISPLAY_KEY]: prefs });
}

function isSidebarItemVisible(prefs, key) {
	return prefs[key] !== false;
}


// The UI language comes from common/i18n (shared with Claude QoL: see i18n-core.js). Before that,
// the tracker kept its own override in storage.local; move it over once, if the user hasn't picked a
// language in the shared picker since. Awaited before anything localizes a card or the settings.
const localeReady = (async () => {
	try {
		const { languageOverride } = await browser.storage.local.get('languageOverride');
		if (languageOverride === undefined) return;
		if (languageOverride && !getLanguageOverride()) {
			setLanguageOverride(languageOverride);
			pinLocale(languageOverride); // in case something already localized with the old locale
		}
		await browser.storage.local.remove('languageOverride');
	} catch (e) { /* nothing to migrate */ }
})();

// Persist the resolved language as lastLang, for the popup and background (which can't see
// claude.ai's localStorage), and keep the shared account locale cache fresh.
async function applyLocale() {
	await localeReady;
	refreshAccountLocale();
	await browser.storage.local.set({ lastLang: currentLocale() });
}

// Makes a phone's one-line readout fit: its words go, never its numbers. In `line`, .ut-tight-1 is dropped
// first, then .ut-tight-2 (tracker-styles.css). How long the words are depends on the language.
function fitPhoneLine(line) {
	const key = line && `${line.clientWidth}|${line.textContent}`; // which includes what's dropped
	if (!line || line.dataset.fitted === key) return;
	for (const tightness of [0, 1, 2]) {
		line.dataset.tight = tightness;
		if (line.scrollWidth <= line.clientWidth) break;
	}
	line.dataset.fitted = key;
}

function getResetTimeHTML(timeInfo) {
	const prefix = `<span class="ut-tight-1">${localize('reset.prefix')}</span>`;

	if (!timeInfo || !timeInfo.timestamp || timeInfo.expired) {
		return `${prefix} <span>${localize('reset.not_set')}</span>`;
	}

	return `${prefix} <span style="color: ${BLUE_HIGHLIGHT}">${formatCountdown(timeInfo.timestamp)}</span>`;
}

// Time from now until `timestamp`, to the minute: "1d 4h", "2h 5m", "12m", or "<1m".
function formatCountdown(timestamp) {
	const totalMinutes = Math.round((timestamp - Date.now()) / (1000 * 60));
	if (totalMinutes <= 0) return localize('reset.under_1m');

	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;

	// Days only matter for a weekly countdown (the stat line on a plan with no session limit).
	if (hours >= 24) return localize('time.dh', { d: Math.floor(hours / 24), h: hours % 24 });
	if (hours > 0) return localize('time.hm', { h: hours, m: minutes });
	return localize('time.m', { m: totalMinutes });
}

// Progress bar component
class ProgressBar {
	constructor(options = {}) {
		const {
			width = '100%',
			height = '6px'
		} = options;

		this.container = document.createElement('div');
		this.container.className = 'ut-progress';
		if (width !== '100%') this.container.style.width = width;

		this.track = document.createElement('div');
		this.track.className = 'ut-progress-track';
		if (height !== '6px') this.track.style.height = height;

		this.bar = document.createElement('div');
		this.bar.className = 'ut-progress-bar';
		this.nearLimit = false;
		this.ahead = false;
		this.paint();

		this.track.appendChild(this.bar);
		this.container.appendChild(this.track);
		this.container.style.cursor = 'help';
		this.tooltip = createClaudeTooltip(this.container, '');
	}

	updateProgress(total, maxTokens) {
		const percentage = (total / maxTokens) * 100;
		this.bar.style.width = `${Math.min(percentage, 100)}%`;
		this.nearLimit = total >= maxTokens * CONFIG.WARNING.PERCENT_THRESHOLD;
		this.paint();
		this.tooltip.updateText(localize('usage.bar_credits', { used: fmtNum(total), total: fmtNum(maxTokens), pct: percentage.toFixed(1) }));
	}

	// Red near the limit, amber when ahead of pace (see setMarker), blue otherwise. Remembers the
	// color it wrote: style.background reads back as rgb(), never equal to the hex constants.
	paint() {
		const color = this.nearLimit ? RED_WARNING : this.ahead ? AMBER_WARNING : BLUE_HIGHLIGHT;
		if (color === this.color) return;
		this.color = color;
		this.bar.style.background = color;
	}

	// The pace marker: where usage would be if the window were spent evenly (see
	// UsageData.getWindowElapsed). A tick through the track, like claude.ai's usage page draws.
	// `ahead` (UsageData.isAheadOfPace) turns the bar amber; a bar without a marker never is.
	setMarker(percentage, label, ahead = false) {
		this.ahead = ahead;
		this.paint();
		if (!this.marker) {
			this.marker = document.createElement('div');
			this.marker.className = 'ut-pace-marker';
			this.container.appendChild(this.marker);
			this.markerTooltip = createClaudeTooltip(this.marker, '');
		}
		// Called every second; a weekly window moves far less than a pixel a tick, so only write
		// what visibly changed.
		const left = `${Math.min(percentage, 100).toFixed(1)}%`;
		if (this.marker.style.left !== left) this.marker.style.left = left;
		this.marker.style.display = 'block';
		if (label && label !== this.markerLabel) {
			this.markerLabel = label;
			this.markerTooltip.updateText(label);
		}
	}

	clearMarker() {
		if (this.marker) this.marker.style.display = 'none';
		this.ahead = false;
		this.paint();
	}
}

// Message handlers for background script requests
browser.runtime.onMessage.addListener(async (message) => {
	if (message.type === 'getActiveModel') {
		return await getCurrentModel();
	}
	if (message.action === "getOrgID") {
		return Promise.resolve({ orgId: getActiveOrgId() });
	}
	if (message.type === 'proxyFetch') {
		// A fetch made as this page and shipped back to the background: Brave's transport (this tab's
		// container) and every platform's page fetch (see ContainerStrategy.pageFetchFor).
		try {
			const r = await fetch(message.url, { ...(message.options || {}), credentials: 'include' });
			return { ok: r.ok, status: r.status, statusText: r.statusText, body: await blobToBase64(await r.blob()) };
		} catch (e) {
			await Log("error", "proxyFetch failed:", message.url, e);
			return { ok: false, status: 0, statusText: String(e), body: '' };
		}
	}
});

// Style injection
async function injectStyles() {
	if (document.getElementById('ut-styles')) return;
	try {
		const cssContent = await fetch(browser.runtime.getURL('tracker-styles.css')).then(r => r.text());
		const style = document.createElement('link');
		style.rel = 'stylesheet';
		style.id = 'ut-styles';
		style.href = `data:text/css;charset=utf-8,${encodeURIComponent(cssContent)}`;
		document.head.appendChild(style);
	} catch (error) {
		await Log("error", 'Failed to load tracker styles:', error);
	}
}

// ========== PAGE LAYOUTS ==========
// Centralized layout detection and anchor resolution.
// Each layout has match() to detect the page and anchors to find DOM insertion points.
// Checked in order; first match() wins.

function getSidebarRegularAnchor() {
	const sidebarNav = document.querySelector('nav.flex');
	if (!sidebarNav) return null;

	const containerWrapper = sidebarNav.querySelector('.flex.flex-grow.flex-col.overflow-y-auto');
	const containers = containerWrapper?.querySelectorAll('.flex-1.relative');
	if (!containers) return null;

	let mainContainer = containers[containers.length - 1].querySelector('.px-2.mt-4');
	if (!mainContainer) mainContainer = containers[containers.length - 1].querySelector('.px-2.pt-2');
	if (!mainContainer) return null;

	const starredSection = mainContainer.querySelector('div.flex.flex-col.mb-4');
	const prefSwitcher = mainContainer.querySelector('.preset-switcher-section');
	const referenceNode = prefSwitcher || starredSection || mainContainer.firstChild || null;

	return {
		parent: mainContainer,
		referenceNode,
		classes: { remove: ['px-2'] },
	};
}

// The first match of `selector` that is actually shown. claude.ai's #190 layout keeps the old page
// mounted underneath it with visibility: hidden, so a plain querySelector can land there.
function firstVisible(selector) {
	return [...document.querySelectorAll(selector)].find(el => el.checkVisibility({ visibilityProperty: true })) ?? null;
}

// The dframe shell: claude.ai's current layout, on the web and in the desktop client. Its sidebar
// used to be the <aside> itself; a layout under A/B test (issue #190, 2026-12) nests it as a <div>
// inside a new <aside>, so match the class wherever it sits. The beta interface's sidebar (.kf-nav)
// belongs to the same shell, but no longer keeps the old .dframe-sidebar mounted underneath it
// (issue #212), so it counts on its own; getSidebarDesktopAnchor() mounts into either.
function hasDframeShell() {
	return !!document.querySelector('.dframe-sidebar, .kf-nav');
}

// The direct child of `parent` that holds `el`, or null.
function childContaining(parent, el) {
	while (el && el.parentElement !== parent) el = el.parentElement;
	return el;
}

function getSidebarDesktopAnchor() {
	// The kf-nav sidebar (2026-12): the dframe <aside> stays mounted but display: none, and the
	// visible sidebar is .kf-nav, whose rows column holds Pinned, Sections and Recents (.kn-history).
	// Sit above the recents, as in the dframe layout.
	const kfRows = firstVisible('.kf-nav .kf-rows');
	if (kfRows) {
		// On /code the open sidebar has no history list, only a link to it below the sessions.
		const recents = kfRows.querySelector(':scope > .kn-history')
			|| childContaining(kfRows, [...kfRows.querySelectorAll('a[href*="?view=chats"]')].at(-1));
		return { parent: kfRows, referenceNode: recents, classes: { add: ['shrink-0'] } };
	}

	// The scroll area is a child of the sidebar body, or (the issue #190 variant) the same element.
	const navScroll = document.querySelector('.dframe-sidebar-body.dframe-nav-scroll, .dframe-sidebar-body .dframe-nav-scroll');
	if (!navScroll) return null;

	// Mount INSIDE the scroll area, above the recents, rather than as a fixed block above it.
	// Sitting outside meant our ~220px of bars ate the scroll area's flex basis: on a short
	// viewport the recents collapsed to a few pixels and our own content overflowed onto the
	// bottom tray, with no way to scroll any of it back. Inside, everything scrolls together.
	// shrink-0 keeps the bars at full height instead of being squashed by the flex column.
	// The Projects/Artifacts/... links now sit inside the scroll area too, ahead of the recents,
	// so anchor on the recents block to land below the links.
	// The block is found by the pinned/recents sections' testids first: both layouts have them, while
	// the variant's nav links are loose children of the scroll area. The class is the fallback for a
	// build without the testids.
	const listSection = navScroll.querySelector('[data-testid="sidebar-pinned"], [data-testid="sidebar-recents"]');
	const recents = childContaining(navScroll, listSection) || navScroll.querySelector(':scope > .dframe-recents-by-mode');
	if (recents) return { parent: navScroll, referenceNode: recents, classes: { add: ['shrink-0'] } };

	// No recents block (an account with no chats yet, or a build without the testids: QoL issue #126):
	// go after the last nav row. The variant's rows are loose children (New and Search are links or
	// buttons, the rest wrap a link), so "after the first child" would land between New and Search.
	// In the older layout the links share one block, which is then the first child.
	const children = Array.from(navScroll.children).filter(child => !child.classList.contains('ut-usage-sidebar'));
	const lastNavRow = children.findLast(child => child.matches('a[href], button') || child.querySelector(':scope > a[href]'))
		|| children[0];
	if (!lastNavRow) return { parent: navScroll, referenceNode: null, classes: { add: ['shrink-0'] } };
	return { parent: navScroll, insertAfter: lastNavRow, classes: { add: ['shrink-0'] } };
}

function getChatAreaRegularAnchor() {
	// Redesigned composer (2026-08): a rounded bg-surface-3 box whose single flow child holds the
	// input, with the controls either absolutely positioned inside that child (home page) or moved
	// out to a footer row below the box entirely (conversation view). Neither the picker nor a
	// full-width toolbar row is a reliable anchor any more — the old `.flex.w-full.items-center`
	// closest() from the picker walks past the box and false-matches the whole page column,
	// stranding the stat line at the bottom of the page. Resolve from the input instead and sit
	// after the flow child, which stacks the line inside the box beneath the input in both views.
	// claude.ai/code's composer is the same box around its own input. paddingTop keeps the pace
	// marker's tick (3px above the bar) off the controls row's buttons (Chat/Cowork on Free).
	// The box is matched by its `rounded-composer` shape, not its colour: the background token
	// changed from bg-surface-3 to bg-surface-popover (2026-11) and hid the line. bg-surface-3 is
	// kept for clients still on the older build.
	const chatInput = document.querySelector('[data-testid="chat-input"], [data-testid="code-prompt-input"]');
	const composerFlowChild = chatInput?.closest('.rounded-composer > .relative.w-full.min-w-0, .bg-surface-3 > .relative.w-full.min-w-0');
	if (composerFlowChild) {
		return {
			insertAfter: composerFlowChild,
			styles: { paddingLeft: '6px', paddingRight: '', paddingBottom: '', paddingTop: '4px' },
		};
	}

	// Pre-redesign composer: the picker sits in a full-width flex toolbar row. A real toolbar row
	// sits beside the input, never around it — so a match that contains the input is the redesign's
	// failure mode (the selector walking up to the whole page column), and mounting nothing beats
	// mounting the line at the bottom of the page.
	const modelSelector = document.querySelector(SELECTORS.MODEL_SELECTOR);
	const toolbarRow = modelSelector?.closest('.flex.w-full.items-center');
	if (toolbarRow && !(chatInput && toolbarRow.contains(chatInput))) {
		return {
			insertAfter: toolbarRow,
			styles: { paddingLeft: '6px', paddingRight: '', paddingBottom: '', paddingTop: '4px' },
		};
	}

	// The issue #190 layout variant (2026-12): the composer's classes are hashed, so neither shape
	// above exists. Find it by testids instead: the smallest block holding both the input and the
	// send button is the input plus its controls row, and the line goes under it, as it does in
	// the redesigned composer.
	const sendButton = document.querySelector('[data-testid="chat-input-send"]');
	let inputBlock = chatInput?.parentElement;
	while (inputBlock && sendButton && !inputBlock.contains(sendButton)) inputBlock = inputBlock.parentElement;
	if (!inputBlock || !sendButton) return null;
	return {
		insertAfter: inputBlock,
		styles: { paddingLeft: '6px', paddingRight: '', paddingBottom: '', paddingTop: '4px' },
	};
}

// The title line is a single element that gets re-anchored as the layout changes, and
// in-page navigation (incognito <-> normal chat) can hand it from one anchor to another
// without a reload. Every titleArea anchor therefore spreads this reset and states the
// muted-text class explicitly, so nothing the previous anchor set can survive the move.
const TITLE_AREA_STYLE_RESET = {
	flexBasis: '',
	width: '',
	height: '',
	boxSizing: '',
	maxWidth: '',
	alignSelf: '',
	marginTop: '',
	marginBottom: '',
	marginLeft: '',
	left: '',
	lineHeight: '',
	paddingLeft: '',
	paddingRight: '',
	paddingBottom: '',
	position: '',
	top: '',
	zIndex: '',
	minWidth: '',
	overflow: '',
	whiteSpace: '',
	textOverflow: '',
};

// One line, clipped with an ellipsis. Our line must never wrap in a header: they are fixed-height
// rows that centre their content, so every extra line grows the title group and centring pushes the
// chat title up past the top edge of the window.
const TITLE_AREA_SINGLE_LINE = {
	minWidth: '0',
	overflow: 'hidden',
	whiteSpace: 'nowrap',
	textOverflow: 'ellipsis',
};

// Mobile headers are position:absolute with a fixed height, so forcing our line onto a
// second line inside them renders it outside the header, on top of the message list (and
// pushes the page's own buttons out with it). The layout already reserves the header's
// height as margin-top on the sibling scroll container, so take a strip of that instead:
// sit between the two and carry the reservation on our own margin. When our line is empty
// its height is 0, so the scroller ends up exactly where the original margin put it.
function getMobileTitleAreaAnchor(headerRow) {
	const container = headerRow?.parentElement;
	const scroller = container?.querySelector(':scope > .overflow-y-auto.overflow-x-hidden');
	if (!scroller) return null;

	const headerHeight = Math.round(headerRow.getBoundingClientRect().height);
	if (!headerHeight) return null;

	// An older build forced a wrap here, which is what pushed the header's own controls out.
	headerRow.classList.remove('flex-wrap');
	scroller.style.marginTop = '0px';

	return {
		parent: container,
		referenceNode: scroller,
		styles: {
			...TITLE_AREA_STYLE_RESET,
			// Line up with the title's glyphs: the header's own padding, plus the 6px the
			// title button insets its text by.
			paddingLeft: `${(parseFloat(getComputedStyle(headerRow).paddingLeft) || 0) + 6}px`,
			// The margin keeps the reservation intact (and stays correct when the line is
			// empty); `top` does the tucking, so the scroller never creeps under the header.
			marginTop: `${headerHeight}px`,
			position: 'relative',
			top: '-8px',
			zIndex: '11', // above the header's gradient overlay
		},
		classes: { toggle: { 'text-text-500': true, 'bg-bg-100': false, 'bg-surface-1': false, '!px-2': false } },
	};
}

// Hand the header-height reservation back to the scroll container. Needed when the view
// stops being mobile (resize past the breakpoint, tablet rotation) - otherwise the offset
// we moved onto our own element stays gone and the messages slide under the header.
function clearMobileTitleAreaOffset(headerRow) {
	const scroller = headerRow?.parentElement?.querySelector(':scope > .overflow-y-auto.overflow-x-hidden');
	if (scroller?.style.marginTop) scroller.style.marginTop = '';
}

// How far the title's first glyph sits from the start of the title row.
//
// The title is a button that pokes out to the left with a negative offset and pads its text back
// in, so its text does NOT start where the row does. Our line is a plain sibling with no such
// padding, and used to hard-code 6px to match. claude.ai has since restyled that button - it now
// sits 10px out with 10px of padding, i.e. an inset of 0 - so the constant became a 6px rightward
// offset against the title. Measure it instead, and the alignment survives the next restyle.
function getTitleTextInset(titleLine) {
	const btn = titleLine?.querySelector('button');
	if (!btn) return 0;
	const wrapper = [...titleLine.children].find(child => child.contains(btn));
	if (!wrapper) return 0;

	const wrapperLeft = wrapper.getBoundingClientRect().left;
	const btnRect = btn.getBoundingClientRect();
	// Nothing is laid out yet (hidden tab, first paint) - 0 is the safe guess, and the anchor is
	// recomputed on later passes anyway.
	if (!btnRect.width) return 0;

	const padding = parseFloat(getComputedStyle(btn).paddingLeft) || 0;
	return Math.max(0, Math.round(btnRect.left + padding - wrapperLeft));
}

// The strip: a band directly under claude.ai's header, the whole column wide. Used on desktop when
// the line doesn't fit in the header, and always on phones. It used to be the normal-flow slot after
// .dframe-below-header-banner, which claude.ai has since dropped (2026-10), so the line now hangs
// from the header itself: its last child, positioned just below it. The header is absolute over the
// message list, which starts below it, so nothing in the flow moves. Null without a header.
function getTitleStripAnchor(titleLine) {
	const header = titleLine.closest('.dframe-header');
	if (!header) return null;

	// Line up with the title's glyphs, measured against the header's left edge.
	const btn = titleLine.querySelector('button');
	const btnRect = btn?.getBoundingClientRect();
	const column = header.getBoundingClientRect();
	const inset = btnRect?.width
		? Math.max(0, Math.round(btnRect.left + (parseFloat(getComputedStyle(btn).paddingLeft) || 0) - column.left))
		: parseFloat(getComputedStyle(header).paddingLeft) || 0;

	// The strip must end before anything else the header hangs down into this band - Claude QoL's
	// phone buttons do, at the right edge. Shrinking to the text isn't enough on its own: a long line
	// (German, with the cache timer) fills the column. Found by geometry rather than by class name: a
	// header descendant that reaches below the header, sits right of where our text starts, and is
	// narrower than the column (which rules out the header's full-width gradient backdrop). Our own
	// line is a header descendant too, so it's skipped.
	const bandTop = column.bottom;
	const BAND_HEIGHT = 32;
	let freeRight = column.right;
	for (const el of header.querySelectorAll('*')) {
		if (el.closest('.ut-title-stats')) continue;
		const r = el.getBoundingClientRect();
		if (!r.width || r.bottom <= bandTop + 1 || r.top >= bandTop + BAND_HEIGHT) continue;
		if (r.left <= column.left + inset || r.width >= column.width * 0.6) continue;
		freeRight = Math.min(freeRight, r.left);
	}
	const maxWidth = freeRight < column.right ? `${Math.max(0, Math.floor(freeRight - column.left - 8))}px` : '100%';

	return {
		// Outside the title group, so LengthUI removes it itself when the title goes.
		detached: true,
		parent: header,
		referenceNode: null,
		styles: {
			...TITLE_AREA_STYLE_RESET,
			...TITLE_AREA_SINGLE_LINE,
			position: 'absolute',
			top: '100%',
			left: '0',
			paddingLeft: `${inset}px`,
			paddingRight: '6px',
			paddingBottom: '4px',
			// Only as wide as the text (an absolute box shrinks to fit), and opaque so the messages
			// scrolling up beneath don't show through it.
			maxWidth,
		},
		classes: { toggle: { 'text-text-500': true, 'bg-surface-1': true, 'bg-bg-100': false, '!px-2': false } },
	};
}

// Mobile titleArea. Phones now get the same .dframe-header layout as desktop, which has none of the
// structure getMobileTitleAreaAnchor looks for, so it found nothing and the line silently never
// mounted. There is no room in a phone's header anyway, so go straight to the strip; the legacy
// anchor stays as the fallback for the older layout.
function getPhoneTitleAreaAnchor(titleLine, headerRow) {
	const strip = getTitleStripAnchor(titleLine);
	if (strip) {
		clearMobileTitleAreaOffset(headerRow);
		return strip;
	}
	return getMobileTitleAreaAnchor(headerRow);
}

// Desktop titleArea: our own full-width line under the title, inside claude.ai's header.
//
// That header shares its row with the page's actions and with other extensions' buttons (Claude
// QoL puts up to seven there), and the title group is the only thing in it allowed to shrink, so a
// narrow window leaves it very little width. The header is also fixed-height, so the line can't just
// wrap there (see TITLE_AREA_SINGLE_LINE). When it doesn't fit, `strip` is where it goes instead
// (see getTitleStripAnchor). LengthUI decides between the two (see mountTitleArea). `strip` is null
// on a layout without that slot, and the line then stays in the header and truncates.
// Our title line's height (text-xs).
const TITLE_LINE_HEIGHT = 16;

function getDesktopTitleAreaAnchor(titleLine, headerRow) {
	clearMobileTitleAreaOffset(headerRow);
	titleLine.classList.add('flex-wrap');

	const strip = getTitleStripAnchor(titleLine);

	// Claude Desktop puts the title in the window's title bar, 36px tall (the browser's header is
	// 48px): too short for the title button's 28px plus our 16, and the centred pair would clip the
	// title at the top. So our line tucks a little into the button's bottom padding (12px line height
	// for 12px text, 3px up), and a negative bottom margin keeps most of it out of the centring: the
	// pair counts as 4px shorter than the bar, which sets the title 2px below the top edge, and our
	// line hangs a few pixels below the bar (it doesn't clip). Tucking it further up to fit instead
	// presses the two lines together.
	const header = titleLine.closest('[data-testid="chat-header"]') ?? titleLine.parentElement;
	const title = titleLine.querySelector('button');
	const barHeight = header?.clientHeight ?? 0;
	const tighten = title && title.offsetHeight + TITLE_LINE_HEIGHT > barHeight
		? { lineHeight: '12px', marginTop: '-3px', marginBottom: `${barHeight - 4 - (title.offsetHeight + 12 - 3)}px` }
		: {};

	return {
		parent: titleLine,
		referenceNode: null,
		styles: {
			...TITLE_AREA_STYLE_RESET,
			...TITLE_AREA_SINGLE_LINE,
			flexBasis: '100%',
			// The claim already states how wide the line wants to be (see LengthUI's claim). A
			// wrapping flex row's preferred width is the SUM of its items' widths, so if the line
			// counted as well the title group would claim the line's width twice and swallow the free
			// space other header occupants need to see. The basis still stretches it at layout.
			width: '0',
			paddingLeft: `${getTitleTextInset(titleLine)}px`,
			...tighten,
		},
		classes: { toggle: { 'text-text-500': true, 'bg-surface-1': false } },
		strip,
	};
}

// The issue #190 layout variant (2026-12): a single-row `[data-testid="chat-header"]` whose title is a
// bare `h2 > button[data-action="name"]` with hashed classes and no title testid. On the web that row
// is the chat column's <header>, a fixed 45px; in Claude Desktop it is a div in the window's title bar
// (.dframe-chrome-bar). Its children are React's and there is no room for a second line inside it.
//
// So the line hangs from the row instead: its last child, absolutely positioned just under the title
// and lined up with the title's glyphs, reaching a little below the row's bottom edge. Being inside
// the row, it moves with the title (sidebar, resize, rename) with no tracking, and it stacks with the
// row above the messages. It isn't in the flow, because Desktop's page area starts below the title bar
// and clips anything reaching above it. The part below the row covers the top of the message area:
// on the web, tracker-styles.css stretches the header's frosted backdrop down over it; on Desktop the
// line paints the page background itself and tracker-styles.css moves the divider below it. Both read
// --ut-title-band-extend, set on the root because Desktop's divider isn't inside the row.
const HASHED_TITLE_BAND_HEIGHT = TITLE_LINE_HEIGHT + 2;

function getHashedHeaderTitleAreaAnchor() {
	const row = firstVisible('[data-testid="chat-header"]:has(h2 > button[data-action="name"])');
	const title = row?.querySelector('h2 > button[data-action="name"]');
	if (!title) return null;

	const rowRect = row.getBoundingClientRect();
	const titleRect = title.getBoundingClientRect();
	if (!rowRect.width || !titleRect.height) return null;
	const text = title.querySelector('span') || title;
	const inset = Math.max(0, Math.round(text.getBoundingClientRect().left - rowRect.left));
	const top = Math.round(titleRect.bottom - rowRect.top);
	// As wide as the chat column, to match the divider: Desktop's row ends before the window's edge.
	const column = firstVisible('main[data-testid="chat-column"]')?.getBoundingClientRect();
	const width = column?.width ? `${Math.round(column.right - rowRect.left)}px` : '100%';

	// Written after the reads above, and only on change: a root custom property restyles the page.
	const extend = `${Math.max(0, top + HASHED_TITLE_BAND_HEIGHT - Math.round(rowRect.height))}px`;
	const rootStyle = document.documentElement.style;
	if (rootStyle.getPropertyValue('--ut-title-band-extend') !== extend) rootStyle.setProperty('--ut-title-band-extend', extend);

	return {
		parent: row,
		referenceNode: null,
		// The row stays mounted when the title goes (/new): LengthUI removes the line itself.
		detached: true,
		styles: {
			...TITLE_AREA_STYLE_RESET,
			...TITLE_AREA_SINGLE_LINE,
			position: 'absolute',
			top: `${top}px`,
			left: '0',
			width,
			boxSizing: 'border-box',
			height: `${HASHED_TITLE_BAND_HEIGHT}px`,
			lineHeight: `${TITLE_LINE_HEIGHT}px`,
			paddingLeft: `${inset}px`,
			paddingRight: '8px',
			paddingBottom: '2px',
		},
		// Desktop's title bar has no backdrop to stretch over the part below it. ut-title-band scopes
		// tracker-styles.css's rules to this anchor (they also require the row as the parent).
		classes: { toggle: { 'text-text-500': true, 'bg-surface-1': !!row.closest('.dframe-chrome-bar'), 'ut-title-band': true } },
	};
}

function getTitleAreaAnchor() {
	const chatTitle = firstVisible(SELECTORS.CHAT_MENU);
	if (!chatTitle) return getHashedHeaderTitleAreaAnchor();

	const titleLine = chatTitle.closest('.flex-1') || chatTitle.parentElement;
	if (!titleLine) return null;

	const headerRow = titleLine.parentElement;

	if (isMobileLayout()) {
		return getPhoneTitleAreaAnchor(titleLine, headerRow);
	}
	return getDesktopTitleAreaAnchor(titleLine, headerRow);
}

// The context gauge: last in the row of the model picker, after the permission mode.
function getGaugeAnchor() {
	const row = document.querySelector(SELECTORS.MODEL_SELECTOR)?.parentElement;
	return row ? { parent: row, referenceNode: null } : null;
}

const pageLayouts = {
	// Desktop client layouts (checked first — desktop has dframe-sidebar, not nav.flex)
	desktopChat: {
		match() { return hasDframeShell() && !isCodePage() && !isIncognito() && !!getCurrentConversationId(); },
		anchors: {
			sidebar: getSidebarDesktopAnchor,
			chatArea: getChatAreaRegularAnchor,
			gauge: getGaugeAnchor,
			titleArea() {
				const chatTitle = firstVisible(SELECTORS.CHAT_MENU);
				if (!chatTitle) return getHashedHeaderTitleAreaAnchor();

				const titleLine = chatTitle.closest('.font-base-bold, .font-base') || chatTitle.parentElement;
				if (!titleLine) return null;

				const headerRow = titleLine.parentElement;

				if (isMobileLayout()) {
					return getPhoneTitleAreaAnchor(titleLine, headerRow);
				}
				return getDesktopTitleAreaAnchor(titleLine, headerRow);
			},
		},
	},
	desktopCoworkHome: {
		match() { return hasDframeShell() && window.location.pathname === '/task/new'; },
		anchors: {
			sidebar: getSidebarDesktopAnchor,
			chatArea() {
				const chatInput = document.querySelector('[data-testid="chat-input"]');
				if (!chatInput) return null;

				const inputContainer = chatInput.closest('.flex.flex-col.gap-3');
				if (!inputContainer) return null;

				const toolbarRow = inputContainer.querySelector('.flex.w-full.items-center');
				if (!toolbarRow) return null;

				return {
					insertAfter: toolbarRow,
					styles: { paddingLeft: '6px', paddingRight: '', paddingBottom: '' },
				};
			},
		},
	},
	desktopHome: {
		match() { return hasDframeShell() && !isCodePage() && !getCurrentConversationId(); },
		anchors: {
			sidebar: getSidebarDesktopAnchor,
			chatArea: getChatAreaRegularAnchor,
		},
	},
	// Web layouts
	chat: {
		match() { return !isCodePage() && !isIncognito() && !!getCurrentConversationId(); },
		anchors: {
			sidebar: getSidebarRegularAnchor,
			chatArea: getChatAreaRegularAnchor,
			gauge: getGaugeAnchor,
			titleArea: getTitleAreaAnchor,
		},
	},
	code: {
		match() { return isCodePage(); },
		anchors: {
			sidebar() {
				// The current /code page runs in the same dframe shell as the chat UI.
				if (hasDframeShell()) return getSidebarDesktopAnchor();

				const sidebarNav = document.querySelector('nav.flex');

				if (sidebarNav) {
					const scrollArea = sidebarNav.querySelector('.flex-grow.overflow-y-auto');
					if (!scrollArea) return null;
					return {
						parent: scrollArea.parentElement,
						referenceNode: scrollArea,
						classes: { add: ['px-2'] },
					};
				}

				// Standalone code sidebar (no nav element)
				const codeLink = document.querySelector('a[href="/code"]');
				if (!codeLink) return null;

				const sidebarRoot = codeLink.closest('.flex.flex-col.h-full.bg-bg-100');
				if (!sidebarRoot) return null;

				const scrollArea = sidebarRoot.querySelector('.overflow-y-auto.overflow-x-hidden');
				if (!scrollArea) return null;

				const outerWrapper = scrollArea.parentElement.parentElement;
				return {
					parent: outerWrapper,
					referenceNode: outerWrapper.firstElementChild,
					classes: { add: ['px-2'] },
				};
			},
			chatArea() {
				const current = getChatAreaRegularAnchor();
				if (current) return current;

				const modelSelector = document.querySelector(SELECTORS.MODEL_SELECTOR);
				if (!modelSelector) return null;

				const toolbar = modelSelector.closest('.flex.items-center.p-2');
				if (!toolbar) return null;

				return {
					insertAfter: toolbar,
					styles: { paddingLeft: '8px', paddingRight: '8px', paddingBottom: '4px' },
				};
			},
		},
	},
	incognitoConversation: {
		// Incognito chats behave like regular chats, but in their own full-screen page.
		match() { return isIncognito(); },
		anchors: {
			sidebar: getSidebarRegularAnchor,
			chatArea: getChatAreaRegularAnchor,
			titleArea() {
				// The issue #190 layout's bar: the incognito frame, an icon, the label as a bare text
				// node, then the exit button. Sit just before the button (after the label); the bar's
				// gap spaces us.
				const exitButton = firstVisible('[data-testid="incognito-frame"] > button[data-leaves-incognito]');
				// Otherwise the label in the fixed title bar. Matched structurally rather than by
				// its text: the layout is already gated on isIncognito(), and the English
				// label breaks every other locale. The type class was text-sm; the current
				// bar uses text-body-medium. The old class stays for clients still on it.
				// Claude Desktop nests it in an icon + label group, centred in its title bar.
				const label = !exitButton && firstVisible(
					'.fixed.draggable > .text-body-medium.select-none, .fixed.draggable > .text-sm.select-none, .draggable .text-on-primary > .text-body-medium.select-none'
				);
				const position = exitButton ? { parent: exitButton.parentElement, referenceNode: exitButton }
					: label ? { insertAfter: label } : null;
				if (!position) return null;

				return {
					...position,
					styles: {
						...TITLE_AREA_STYLE_RESET,
						// That bar is a fixed-height, nowrap flex row with room to spare, so sit
						// inline beside the label instead of forcing a line it can't accommodate.
						// min-width/overflow keep a long conversation from blowing the bar out.
						minWidth: '0',
						overflow: 'hidden',
						whiteSpace: 'nowrap',
					},
					// Drop the muted class so the text inherits the bar's own colour - it themes
					// independently of the page body.
					classes: { toggle: { 'text-text-500': false, 'bg-bg-100': false, 'bg-surface-1': false } },
				};
			},
		},
	},
	home: {
		match() { return !isCodePage() && !getCurrentConversationId(); },
		anchors: {
			sidebar: getSidebarRegularAnchor,
			chatArea: getChatAreaRegularAnchor,
		},
	},
};

const LayoutManager = {
	detectLayout() {
		for (const [name, layout] of Object.entries(pageLayouts)) {
			if (layout.match()) return { name, ...layout };
		}
		return null;
	},
	getAnchor(anchorName) {
		const layout = this.detectLayout();
		const anchorFn = layout?.anchors?.[anchorName];
		if (!anchorFn) return null;
		return anchorFn();
	},
};

function mountToAnchor(element, anchor) {
	let needsInsert;
	if (anchor.insertAfter) {
		needsInsert = anchor.insertAfter.nextElementSibling !== element;
	} else if (anchor.referenceNode) {
		needsInsert = element.nextElementSibling !== anchor.referenceNode
			|| element.parentElement !== anchor.parent;
	} else {
		// A null referenceNode means "last child", so check for that and not merely for parentage.
		// Renaming a conversation re-renders the header and React puts the title back BEFORE our
		// line, which leaves us still a child of the right parent but now the first one - the stats
		// render above the title until a reload. Comparing parents alone can't see that.
		needsInsert = element.parentElement !== anchor.parent || element.nextElementSibling !== null;
	}

	if (needsInsert) {
		if (anchor.insertAfter) {
			anchor.insertAfter.after(element);
		} else {
			anchor.parent.insertBefore(element, anchor.referenceNode || null);
		}
	}

	if (anchor.styles) Object.assign(element.style, anchor.styles);
	if (anchor.classes?.add) element.classList.add(...anchor.classes.add);
	if (anchor.classes?.remove) element.classList.remove(...anchor.classes.remove);
	if (anchor.classes?.toggle) {
		for (const [cls, force] of Object.entries(anchor.classes.toggle)) {
			element.classList.toggle(cls, force);
		}
	}
	return true;
}

// Main initialization
async function initExtension() {
	if (window.claudeTrackerInstance) {
		Log('Instance already running, stopping');
		return;
	}
	window.claudeTrackerInstance = true;

	// Report Brave status before any ClaudeAPI-backed call so the
	// background knows to proxy claude.ai fetches through this tab's container.
	await reportBraveStatus();

	// Clean up any leftover UI elements from a previous instance (e.g. extension toggled off/on)
	document.querySelectorAll('[class^="ut-"], [class*=" ut-"]').forEach(el => el.remove());
	const oldStyles = document.getElementById('ut-styles');
	if (oldStyles) oldStyles.remove();

	await injectStyles();

	// Settle the UI language (the one-time override migration) BEFORE assigning CONFIG. UI scripts
	// gate their construction on CONFIG, so every static string (sidebar header, tooltips) is built
	// in the right language.
	const cfg = await sendBackgroundMessage({ type: 'getConfig' });
	await applyLocale();
	CONFIG = cfg;

	// Incognito conversations never have the standard sidebar structure.
    // Skip the 6-second wait to avoid a spurious warning and wasted polling.
    if (isIncognito()) {
        await requestInitialData();
        await Log('Page ready');
        return;
    }

	// Wait for page to be ready (sidebar anchor available = logged in and DOM loaded)
	const LOGIN_CHECK_DELAY = 10000;
	while (true) {
		let sidebarAnchor = null;
		const maxWait = 6000;
		const interval = 100;
		let elapsed = 0;
		while (elapsed < maxWait) {
			sidebarAnchor = LayoutManager.getAnchor('sidebar');
			if (sidebarAnchor) break;
			await sleep(interval);
			elapsed += interval;
		}

		if (sidebarAnchor) {
			if (sidebarAnchor.parent.getAttribute('data-script-loaded')) {
				await Log('Script already running, stopping duplicate');
				return;
			}
			sidebarAnchor.parent.setAttribute('data-script-loaded', true);
			break;
		}

		const initialLoginScreen = document.querySelector(SELECTORS.INIT_LOGIN_SCREEN);
		const verificationLoginScreen = document.querySelector(SELECTORS.VERIF_LOGIN_SCREEN);
		if (!initialLoginScreen && !verificationLoginScreen) {
			await Log("warn", 'No sidebar anchor found and no login screen detected, proceeding anyway');
			break;
		}
		await Log('Login screen detected, waiting before retry...');
		await sleep(LOGIN_CHECK_DELAY);
	}

	await requestInitialData();

	await Log('Page ready');
}

// Self-initialize
(async () => {
	try {
		await initExtension();
	} catch (error) {
		await Log("error", 'Failed to initialize Chat Token Counter:', error);
	}
})();