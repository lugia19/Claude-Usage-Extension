'use strict';

// How long the title line may overflow the header before it moves to the strip (see titleFitsHeader).
const TITLE_OVERFLOW_GRACE_MS = 1500;
// Above this, "Messages left" shows as "1,000+" (see messagesLeftHTML).
const MESSAGES_LEFT_CAP = 1000;

// Length UI actor - handles all conversation-related displays
// What an outlook puts on the stat line, minus the run-out countdown (advanced in place): its kind
// and the weekly figure, whose presence depends on the selected model, not only on data.
function outlookSignature(outlook) {
	return outlook ? `${outlook.kind}:${outlook.weekly ?? ''}` : null;
}

class LengthUI {
	constructor() {
		// State
		this.state = {
			usageData: null,
			conversationData: null,
			currentModel: null,
			currentModelVersion: null,
			currentEffortLabel: null,
			nextMessageCost: null,
			cachedUntilTimestamp: null,
			outlookShown: null, // what the stat line's outlook shows (see outlookSignature / tickOutlook)
			mobileLayout: null,
		};

		// Element references
		this.elements = {
			titleArea: null,
			statLine: null,
			tooltips: null,
		};

		// Update loop timing
		this.lastHighUpdate = 0;
		this.highUpdateFrequency = 750;

		this.uiReady = false;
		this.pendingUpdates = { usage: null, conversation: null };

		this.setupMessageListeners();
		this.init();
	}

	// ========== SETUP ==========

	setupMessageListeners() {
		browser.runtime.onMessage.addListener((message) => {
			const myOrgId = getActiveOrgId();
			if (message.type === 'updateUsage') {
				const msgOrgId = message.data.usageData?.orgId;
				if (msgOrgId && myOrgId && msgOrgId !== myOrgId) return;
				this.handleUsageUpdate(message.data.usageData);
			}
			if (message.type === 'updateConversationData') {
				const msgOrgId = message.data.conversationData?.orgId;
				if (msgOrgId && myOrgId && msgOrgId !== myOrgId) return;
				this.handleConversationUpdate(message.data.conversationData);
			}
		});

		onSsePartialUsage((update) => this.handleSsePartialUsage(update));
	}

	async init() {

		while (!CONFIG) {
			await sleep(100);
		}

		// Hidden by settings: stay dormant rather than mount-and-hide. Nothing gets created (the
		// tooltips are added to the portal eagerly) and uiReady stays false, so every message
		// handler already no-ops. Not mounting also matters on mobile, where mounting the title
		// line moves the scroller's top margin onto our element - hiding it afterwards would drop
		// that offset and slide the messages under the header. The settings card reloads on Save,
		// so this is read once.
		const stored = await browser.storage.local.get(LENGTH_DISPLAY_KEY);
		if (stored[LENGTH_DISPLAY_KEY] === true) {
			await Log('LengthUI: hidden by settings, staying dormant');
			return;
		}

		this.elements.titleArea = this.createTitleAreaElements();
		this.elements.statLine = this.createStatLineElements();
		this.elements.tooltips = this.createTooltips();

		this.uiReady = true;

		// Process pending updates (only most recent matters)
		if (this.pendingUpdates.usage) {
			this.state.usageData = UsageData.fromJSON(this.pendingUpdates.usage);
			this.pendingUpdates.usage = null;
		}
		if (this.pendingUpdates.conversation) {
			const currentConvoId = getCurrentConversationId();
			if (!this.pendingUpdates.conversation.conversationId || !currentConvoId ||
				this.pendingUpdates.conversation.conversationId === currentConvoId) {
				this.state.conversationData = ConversationData.fromJSON(this.pendingUpdates.conversation);
				await this.syncEffortBaseline(null);
				await this.renderAll();
			}
			this.pendingUpdates.conversation = null;
		}

		this.startUpdateLoop();
	}

	// ========== CREATE (pure DOM construction) ==========

	createTitleAreaElements() {
		const container = document.createElement('div');
		container.className = 'text-text-500 text-xs ut-select-none ut-title-stats';
		container.style.marginTop = '2px';
		container.style.flexBasis = '100%'; // Force onto its own line

		const length = document.createElement('span');
		const max = document.createElement('span');
		const compacted = document.createElement('span');
		// The length and the "Compacted" label open the context panel, when there's one (see renderPanelButtons).
		const openPanel = () => {
			const { conversationData, currentModelVersion } = this.state;
			// With the window this line shows as "Max".
			if (hasContextPanel(conversationData)) showContextPanel(conversationData, conversationData.getContextWindow(currentModelVersion));
		};
		for (const element of [length, compacted]) {
			element.addEventListener('click', openPanel);
			element.addEventListener('keydown', (e) => {
				if (e.key !== 'Enter' && e.key !== ' ') return;
				e.preventDefault();
				openPanel();
			});
		}
		const cost = document.createElement('span');
		const cached = document.createElement('span');

		// An invisible, zero-height copy of the line that stays in the header even while the line
		// itself is down in the strip (see mountTitleArea). It measures whether the line fits, and it
		// keeps the line's width claimed there: the text spills out of the title group at full width,
		// which is the overflow that tells other header occupants (Claude QoL) to make room. Without
		// the claim, the line moving to the strip would remove that pressure, the header would never
		// free up, and the line would never come back.
		const claim = document.createElement('div');
		claim.className = 'text-xs ut-select-none ut-title-claim';
		claim.setAttribute('aria-hidden', 'true');
		Object.assign(claim.style, {
			flexBasis: '100%',
			height: '0',
			// Firefox ignores height:0 here and lays the claim out 24px tall (a line and more), which
			// grows the title group past the fixed-height header and pushes the chat title off the top.
			// max-height does hold there.
			maxHeight: '0',
			minWidth: '0',
			overflow: 'visible',
			whiteSpace: 'nowrap',
			visibility: 'hidden',
			pointerEvents: 'none',
		});

		return { container, length, compacted, max, cost, cached, claim };
	}

	createStatLineElements() {
		const estimate = document.createElement('div');
		estimate.className = 'text-text-400 text-xs';
		estimate.style.cursor = 'help';
		// No margin-right so it aligns with the send button

		return { estimate };
	}

	createTooltips() {
		const { titleArea, statLine } = this.elements;
		for (const el of [titleArea.length, titleArea.compacted, titleArea.max, titleArea.cost, titleArea.cached, statLine.estimate]) el.style.cursor = 'help';
		return {
			length: createClaudeTooltip(titleArea.length, localize('length.tooltip_length')),
			compacted: createClaudeTooltip(titleArea.compacted, localize('length.tooltip_compacted')),
			max: createClaudeTooltip(titleArea.max, ''), // its text depends on the chat: see renderCostAndLength
			cost: createClaudeTooltip(titleArea.cost, localize('length.tooltip_cost')),
			cached: createClaudeTooltip(titleArea.cached, localize('length.tooltip_cached')),
			estimate: createClaudeTooltip(statLine.estimate, ''), // its text depends on what's shown: see renderEstimate
		};
	}

	// ========== MOUNT (attach to page) ==========

	mountTitleArea() {
		const anchor = LayoutManager.getAnchor('titleArea');
		const { container, claim } = this.elements.titleArea;

		// Only the desktop header has a width to fight over (see getDesktopTitleAreaAnchor). Anywhere
		// else, forget the header/strip decision so the next header starts with a fresh grace period.
		if (!anchor || !('strip' in anchor)) {
			claim.remove();
			// Anchors outside the title group (`detached`: the strip, the #190 layout's header row)
			// survive a navigation that drops the title, so the line would linger on the next page.
			// Only those, though: the legacy mobile anchor has moved the scroller's top margin onto our
			// element, so pulling it out there would slide the messages under the header. Tracked as
			// state rather than read off the DOM: the anchor may already be gone by the time we look.
			if (!anchor && this.titleMountedDetached) container.remove();
			this.titleInStrip = false;
			this.titleOverflowSince = null;
			if (!anchor) {
				this.titleMountedDetached = false;
				return false;
			}
			this.titleMountedDetached = !!anchor.detached;
			return mountToAnchor(container, anchor);
		}

		// The claim is the title group's last child and the line, when in the header, sits right
		// before it - two elements both mounted as "last child" would swap places every tick.
		mountToAnchor(claim, { parent: anchor.parent, referenceNode: null, styles: { paddingLeft: anchor.styles.paddingLeft } });
		// Synced here rather than in the renderers: renderCachedTime edits the countdown in place.
		// (With its markup: the button and its gauge take up room too.)
		if (claim.textContent !== container.textContent) claim.innerHTML = container.innerHTML;
		const inHeader = !anchor.strip || this.titleFitsHeader(claim);
		this.titleMountedDetached = !inHeader;
		return mountToAnchor(container, inHeader ? { ...anchor, referenceNode: claim } : anchor.strip);
	}

	// Whether the title line should sit in the header, judged by the claim - which is laid out
	// exactly where the line would be, so it overflows exactly when the line would be truncated.
	//
	// Leaving for the strip waits out TITLE_OVERFLOW_GRACE_MS first. Something else in the header
	// may be about to make room: Claude QoL collapses its buttons into a menu when the header
	// overflows, and it checks about once a second. Coming back is immediate.
	titleFitsHeader(claim) {
		if (claim.scrollWidth <= claim.clientWidth + 1) {
			this.titleInStrip = false;
			this.titleOverflowSince = null;
			return true;
		}
		if (this.titleInStrip) return false;
		this.titleOverflowSince ??= Date.now();
		if (Date.now() - this.titleOverflowSince < TITLE_OVERFLOW_GRACE_MS) return true;
		this.titleInStrip = true;
		return false;
	}

	mountStatLine() {
		const statRightContainer = document.getElementById('ut-stat-right');
		if (!statRightContainer) return false;

		if (isCodePage()) {
			if (statRightContainer.contains(this.elements.statLine.estimate)) {
				this.elements.statLine.estimate.remove();
			}
			return true;
		}

		if (!statRightContainer.contains(this.elements.statLine.estimate)) {
			statRightContainer.appendChild(this.elements.statLine.estimate);
		}

		return true;
	}

	// ========== RENDER (state → DOM) ==========

	async renderAll() {
		this.state.currentModel = await getCurrentModel(200);
		this.state.currentModelVersion = await getCurrentModelVersion(200);
		this.state.currentEffortLabel = await getCurrentEffortLabel(200);
		this.renderCostAndLength();
		this.renderEstimate();
	}

	// The model family every price and limit on this screen is computed for: the picker's reading
	// when there is one, else the conversation's own. getCurrentModel returns null both when the
	// picker is missing and when it is unreadable, and null must not reach the consumers below -
	// isSpendingCredits would stop recognising a credit-funded model - so it is resolved once, here,
	// rather than at each call site. Prices themselves go by model ID (getPricingWeight), which does
	// the same picker-then-conversation fallback on the ID and only uses this family for an ID it
	// has no price for; passing it the resolved value keeps the two paths visibly the same.
	effectiveModel() {
		return this.state.currentModel ?? this.state.conversationData?.model ?? null;
	}

	renderCostAndLength() {
		const { conversationData, currentModelVersion, currentEffortLabel } = this.state;
		const currentModel = this.effectiveModel();
		const { length, compacted, max, cost, cached } = this.elements.titleArea;

		if (!conversationData) {
			length.innerHTML = `${localize('length.label')}: <span>${localize('common.na')}</span> ${localize('common.unit_tokens')}`;
			compacted.innerHTML = '';
			max.innerHTML = '';
			cost.innerHTML = '';
			cached.innerHTML = '';
			this.renderPanelButtons(false);
			this.renderTitleContainer();
			return;
		}

		// Length: red when near the context window the next message gets (isLong).
		const lengthColor = conversationData.isLong(currentModelVersion) ? RED_WARNING : BLUE_HIGHLIGHT;
		const lengthLabel = conversationData.lengthIsEstimate ? localize('length.label_estimate') : localize('length.label');
		const contextWindow = conversationData.getContextWindow(currentModelVersion);
		const isButton = hasContextPanel(conversationData);
		const number = `<span style="color: ${lengthColor}">${fmtNum(conversationData.length)}</span>`;
		// As a button, the gauge says what the number is. (An estimate keeps its label, which says so.)
		const label = isButton && !conversationData.lengthIsEstimate ? '' : `<span class="ut-tight-1">${lengthLabel}: </span>`;
		// On a phone the line has no room for the unit beside the rest.
		const unit = isButton && isMobileLayout() ? '' : ` ${localize('common.unit_tokens')}`;
		length.innerHTML = `${isButton && contextWindow ? this.gaugeHTML(conversationData.length, contextWindow) : ''}<span>${label}${number}${unit}</span>`;
		this.renderPanelButtons(isButton);
		this.renderCompactedLabel();

		// Update length tooltip based on estimate status
		let baseTooltip = localize('length.tooltip_length');
		if (conversationData.systemPromptTokens) {
			const tokens = fmtNum(Math.round(conversationData.systemPromptTokens / 1000) * 1000);
			baseTooltip += '\n' + localize('length.tooltip_system_prompt', { tokens });
		}
		if (conversationData.lengthIsEstimate) baseTooltip += '\n\n' + localize('length.tooltip_length_note');
		if (hasContextPanel(conversationData)) baseTooltip += '\n\n' + localize('length.tooltip_length_click');
		this.elements.tooltips.length.updateText(baseTooltip);

		// Max: that context window, for the picker's model (desktop only, see renderTitleContainer). It
		// depends on whether the chat runs in a workspace, and only there is the compaction point known.
		if (contextWindow) {
			const tokens = fmtCompactNum(contextWindow.window);
			max.innerHTML = `${localize('length.max')}: <span style="color: ${BLUE_HIGHLIGHT}">${tokens}</span>`;
			let maxTooltip = localize(conversationData.workspaceUpgraded ? 'length.tooltip_max_workspace' : 'length.tooltip_max_chat', { tokens });
			if (contextWindow.compactAt) {
				maxTooltip += '\n\n' + localize('length.tooltip_compaction', { tokens: fmtCompactNum(contextWindow.compactAt) });
			}
			this.elements.tooltips.max.updateText(maxTooltip);
		} else {
			max.innerHTML = '';
		}

		// Cost
		const weightedCost = conversationData.getWeightedFutureCost(currentModel, currentModelVersion, currentEffortLabel);
		this.state.nextMessageCost = weightedCost;

		let costColor;
		if (conversationData.isCurrentlyCached(currentModelVersion, currentEffortLabel)) {
			costColor = SUCCESS_GREEN;
		} else {
			costColor = conversationData.isExpensive() ? RED_WARNING : BLUE_HIGHLIGHT;
		}

		// If we're spending credits rather than plan usage, display in dollars instead of credits
		const { usageData } = this.state;

		if (usageData?.isSpendingCredits(currentModel)) {
			const dollars = this.extraUsageDollars(conversationData, currentModel, currentModelVersion, currentEffortLabel);
			cost.innerHTML = `${localize('length.cost')}: <span style="color: ${costColor}">$${dollars.toFixed(2)}</span>`;
		} else {
			cost.innerHTML = `${localize('length.cost')}: <span style="color: ${costColor}">${fmtNum(weightedCost)}</span> ${localize('common.unit_credits')}`;
		}

		// Cached
		if (conversationData.isCurrentlyCached(currentModelVersion, currentEffortLabel)) {
			this.state.cachedUntilTimestamp = conversationData.conversationIsCachedUntil;
			const timeInfo = conversationData.getTimeUntilCacheExpires();
			cached.innerHTML = `<span class="ut-tight-2">${localize('length.cached_prefix')} </span><span class="ut-cached-time" style="color: ${SUCCESS_GREEN}">${localize('time.m', { m: timeInfo.minutes })}</span>`;
		} else {
			this.state.cachedUntilTimestamp = null;
			cached.innerHTML = '';
		}

		this.renderTitleContainer();
	}

	// Dollar cost of the next message when it's billed against credits.
	// During extra usage, cache reads cost 10% of input (not free), so interpolate between the
	// cached (free) and uncached (full price) costs. This is technically not entirely accurate,
	// but it's accurate enough and doesn't require reworking half the codebase.
	extraUsageDollars(conversationData, currentModel, currentModelVersion, currentEffortLabel) {
		const weight = conversationData.getPricingWeight(currentModel, currentModelVersion);
		const baseFutureCost = conversationData.isCurrentlyCached(currentModelVersion, currentEffortLabel) ? conversationData.futureCost : conversationData.uncachedFutureCost;
		const interpolatedFutureCost = baseFutureCost +
			CONFIG.EXTRA_USAGE_CACHING_MULTIPLIER * (conversationData.uncachedFutureCost - baseFutureCost);
		return Math.round(interpolatedFutureCost * weight) / 1_000_000;
	}

	// Shown only on a compacted chat: the length restarted at the summary. A phone has room for just an
	// arrow after the length.
	renderCompactedLabel() {
		const { compacted } = this.elements.titleArea;
		const label = isMobileLayout() ? '⟲' : localize('length.compacted');
		compacted.textContent = this.state.conversationData?.compacted ? label : '';
		compacted.style.color = RED_WARNING;
	}

	// How full the context is, as a small ring. Its color is about the compaction (or the window's end, where
	// that point isn't known).
	gaugeHTML(tokens, { window, compactAt }) {
		const used = tokens / (compactAt ?? window);
		const color = used >= 0.95 ? RED_WARNING : used >= 0.8 ? AMBER_WARNING : BLUE_HIGHLIGHT;
		const share = Math.min(tokens / window, 1) * 100;
		return `<svg class="ut-gauge" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4.75"></circle>` +
			`<circle cx="6" cy="6" r="4.75" pathLength="100" stroke-dasharray="${share.toFixed(1)} 100" style="stroke: ${color}"></circle></svg>`;
	}

	// Makes the length and the "Compacted" label buttons when there's a context panel to open.
	renderPanelButtons(isButton) {
		const { length, compacted } = this.elements.titleArea;
		length.classList.toggle('ut-length-button', isButton);
		compacted.classList.toggle('ut-label-button', isButton);
		for (const element of [length, compacted]) {
			element.style.cursor = isButton ? 'pointer' : 'help';
			if (isButton) {
				element.setAttribute('role', 'button');
				element.tabIndex = 0;
			} else {
				for (const name of ['role', 'tabindex']) element.removeAttribute(name);
			}
		}
		const { conversationData } = this.state;
		length.ariaLabel = isButton ? `${localize('length.label')}: ${fmtNum(conversationData.length)} ${localize('common.unit_tokens')}` : null;
		compacted.ariaLabel = isButton ? localize('length.compacted') : null;
	}

	renderTitleContainer() {
		const { length, compacted, max, cost, cached, container } = this.elements.titleArea;
		container.innerHTML = '';

		let elements;
		if (isMobileLayout()) {
			// No room for max or cost on a phone: the line already fills it.
			elements = [length, compacted, cached].filter(el => el.innerHTML);
		} else {
			elements = [length, compacted, max, cost, cached].filter(el => el.innerHTML);
		}

		const separator = ' | ';

		elements.forEach((element, index) => {
			container.appendChild(element);
			if (index < elements.length - 1) {
				const sep = document.createElement('span');
				// The phone's arrow belongs to the length before it.
				sep.innerHTML = isMobileLayout() && elements[index + 1] === compacted ? ' ' : separator;
				container.appendChild(sep);
			}
		});
	}

	renderCachedTime() {
		const { cachedUntilTimestamp } = this.state;
		if (!cachedUntilTimestamp) return false;

		const now = Date.now();
		const diff = cachedUntilTimestamp - now;

		if (diff <= 0) {
			this.state.cachedUntilTimestamp = null;
			this.elements.titleArea.cached.innerHTML = '';
			this.renderTitleContainer();
			return true; // Cache expired
		}

		const timeSpan = this.elements.titleArea.cached.querySelector('.ut-cached-time');
		if (timeSpan) {
			const minutes = Math.ceil(diff / (1000 * 60));
			timeSpan.textContent = localize('time.m', { m: minutes });
		}

		return false;
	}

	renderEstimate() {
		const { estimate } = this.elements.statLine;
		const currentModel = this.effectiveModel();
		const outlook = this.currentOutlook();
		this.state.outlookShown = outlookSignature(outlook);
		const tooltip = this.elements.tooltips.estimate;

		switch (outlook?.kind) {
			case 'credits':
				tooltip.updateText(localize('length.tooltip_estimate'));
				estimate.innerHTML = this.creditsMessagesLeftHTML(currentModel);
				return;
			case 'runOut': {
				tooltip.updateText(localize('length.tooltip_run_out'));
				// The span tickOutlook advances in place.
				const time = `<span class="ut-runout-time">${formatCountdown(outlook.at)}</span>`;
				estimate.innerHTML = outlook.weekly === null
					? `${localize('length.run_out_prefix')} <span style="color: ${RED_WARNING}">${time}</span>`
					: this.weeklyOutlookHTML(outlook.weekly, RED_WARNING, localize('length.runs_out_in', { time }));
				return;
			}
			case 'onTrack':
				tooltip.updateText(localize('length.tooltip_on_track'));
				estimate.innerHTML = this.weeklyOutlookHTML(outlook.weekly, SUCCESS_GREEN, localize('length.on_track'));
				return;
			default:
				estimate.innerHTML = '';
		}
	}

	// The weekly projection's `text` in `color`: alone where the line's own limit is the weekly one
	// (`weekly` null), otherwise "Weekly: 22% (On track)", naming the limit it is about.
	weeklyOutlookHTML(weekly, color, text) {
		const status = `<span style="color: ${color}">${text}</span>`;
		if (weekly === null) return status;
		const pct = `<span style="color: ${warningColor(weekly)}">${weekly.toFixed(0)}%</span>`;
		return `${localize('usage.label_weekly')} ${pct} ${localize('length.outlook_brackets', { outlook: status })}`;
	}

	// Spending usage credits: how many messages the remaining balance buys at this conversation's
	// cost. Real figures on both sides (balance, priced message), unlike a plan-limit estimate.
	creditsMessagesLeftHTML(currentModel) {
		const { usageData, conversationData, currentModelVersion, currentEffortLabel } = this.state;
		const msgPrefix = isMobileLayout() ? localize('length.msgs_left_mobile') : localize('length.msgs_left_desktop');
		const costPerMessageDollars = conversationData && getCurrentConversationId()
			? this.extraUsageDollars(conversationData, currentModel, currentModelVersion, currentEffortLabel)
			: 0;
		return costPerMessageDollars > 0
			? `${msgPrefix} ${this.messagesLeftHTML(usageData.getExtraUsageRemaining() / 100 / costPerMessageDollars)}`
			: `${msgPrefix} <span>${localize('common.na')}</span>`;
	}

	// On /code there is no message to price and the usage line stands alone. A phone has room for one
	// limit only, the line's own, so where the line is about another limit the weekly projection goes:
	// all but a run-out warning, which stays in its plain form (no "Weekly: N%").
	currentOutlook() {
		const { usageData } = this.state;
		if (isCodePage() || !usageData) return null;
		const outlook = usageData.getStatOutlook(this.effectiveModel());
		if (outlook?.weekly == null || !isMobileLayout()) return outlook;
		return outlook.kind === 'runOut' ? { ...outlook, weekly: null } : null;
	}

	// Once a second: re-render when what is shown changes without a data update (the layout turning
	// mobile, or a move to /code), otherwise just advance the run-out countdown in place, like
	// renderCachedTime does for the cache.
	tickOutlook() {
		const outlook = this.currentOutlook();
		if (outlookSignature(outlook) !== this.state.outlookShown) {
			this.renderEstimate();
			return;
		}
		if (outlook?.kind !== 'runOut') return;
		const span = this.elements.statLine.estimate.querySelector('.ut-runout-time');
		const text = formatCountdown(outlook.at);
		if (span && span.textContent !== text) span.textContent = text;
	}

	// Whole messages in the user's number format; a decimal only below 10, where it still says
	// something. Rounded down: a part of a message can't be sent. Capped: with a fully cached
	// conversation a message costs next to nothing, and "1,860,000" reads as nonsense.
	messagesLeftHTML(messagesLeft) {
		const shown = messagesLeft >= MESSAGES_LEFT_CAP ? `${fmtNum(MESSAGES_LEFT_CAP)}+`
			: fmtNum(messagesLeft < 10 ? Math.floor(messagesLeft * 10) / 10 : Math.floor(messagesLeft));
		const color = messagesLeft < 15 ? RED_WARNING : BLUE_HIGHLIGHT;
		return `<span style="color: ${color}">${shown}</span>`;
	}

	// ========== MESSAGE HANDLERS ==========

	handleUsageUpdate(usageDataJSON) {
		if (!this.uiReady) {
			this.pendingUpdates.usage = usageDataJSON;
			return;
		}

		this.state.usageData = UsageData.fromJSON(usageDataJSON);
		// Re-render cost display too — it depends on usageData for the credits/dollars switch
		if (this.state.conversationData) {
			this.renderCostAndLength();
		}
		this.renderEstimate();
	}

	// Session usage read straight off the completion stream, about a second ahead of the full
	// fetch. Only the estimate depends on it — the cost display keys off the fields the stream
	// doesn't carry, so it can wait.
	handleSsePartialUsage({ session }) {
		if (!this.uiReady || !this.state.usageData) return;
		if (!shouldApplySseSession(this.state.usageData.limits.session, session)) return;

		this.state.usageData.limits.session = session;
		this.renderEstimate();
	}

	handleConversationUpdate(conversationDataJSON) {
		if (!this.uiReady) {
			this.pendingUpdates.conversation = conversationDataJSON;
			return;
		}

		// Ignore updates for a different conversation (stale responses from rapid switching)
		const currentConvoId = getCurrentConversationId();
		if (conversationDataJSON.conversationId && currentConvoId &&
			conversationDataJSON.conversationId !== currentConvoId) {
			return;
		}

		const previous = this.state.conversationData;
		this.state.conversationData = ConversationData.fromJSON(conversationDataJSON);
		this.syncEffortBaseline(previous).then(() => this.renderAll());
	}

	// Keeps `conversationData.effortLabel` - the effort the prompt cache was written with - current.
	// The background can't supply it (see getCurrentEffortLabel), so it is read off the picker here,
	// and WHICH updates it is read on is the whole correctness argument:
	//
	//   - the conversation moved on (new conversation, or a message settled): the picker is showing
	//     the effort that message was sent with, which is exactly what the new cache holds. Stamp it.
	//   - the same conversation state came round again (a usage window expired and usage_ui asked
	//     for a refresh, a cache-hit reply to requestData): the picker may be showing an effort the
	//     user has selected but not yet sent. Re-reading it there would quietly adopt the pending
	//     change as the baseline and put the cache indicator back on. Carry the old one forward.
	//
	// `lastMessageUuid` is the discriminator, NOT the timestamp. A message produces two updates -
	// the provisional estimate off the completion stream, then the authoritative pass ~1s later -
	// and their timestamps differ (Date.now() vs the assistant message's real created_at) even
	// though they describe the same turn. Keying on the timestamp made the pass re-read a picker
	// the user may have changed in that window, and since nothing follows the pass, the wrong
	// baseline then stuck for good.
	//
	// So the baseline is re-read only for a turn we can POSITIVELY identify as a different one:
	// both uuids present and unequal. Anything short of that - either side missing - carries the
	// old baseline forward, which is the safe direction: it can only hold a stale "not cached"
	// until the next update, never invent a cache hit that isn't there. A missing uuid means the
	// stream didn't report one, which onBeforeRequestHandler already warns about loudly.
	//
	// Left null when the picker isn't up yet; checkModelChange adopts the first real reading rather
	// than treating it as a change, since the user can't have switched a control that isn't there.
	async syncEffortBaseline(previous) {
		const conversationData = this.state.conversationData;
		if (!conversationData) return;

		const sameConversation = previous && previous.conversationId === conversationData.conversationId;
		const newTurn = previous?.lastMessageUuid && conversationData.lastMessageUuid &&
			previous.lastMessageUuid !== conversationData.lastMessageUuid;
		if (sameConversation && !newTurn) {
			conversationData.effortLabel = previous.effortLabel;
			return;
		}

		conversationData.effortLabel = await getCurrentEffortLabel(200);
	}

	// ========== UPDATE LOOP ==========

	startUpdateLoop() {
		const update = async (timestamp) => {
			if (timestamp - this.lastHighUpdate >= this.highUpdateFrequency) {
				this.lastHighUpdate = timestamp;

				await this.checkConversationChange();
				await this.checkModelChange();
				// Which items the strip shows depends on the layout (renderTitleContainer), so a switch
				// rebuilds it.
				const mobileLayout = isMobileLayout();
				if (mobileLayout !== this.state.mobileLayout) {
					this.state.mobileLayout = mobileLayout;
					this.renderCostAndLength(); // rebuilds the line too
				}
				this.tickOutlook();
				const cacheExpired = this.renderCachedTime();
				if (cacheExpired && this.state.conversationData?.conversationId) {
					// futureCost has to be shown without the cache from now on
					sendBackgroundMessage({
						type: 'requestData',
						conversationId: this.state.conversationData.conversationId,
						cacheExpired: true
					});
				}
				this.mountTitleArea();
				this.mountStatLine();
				if (mobileLayout) {
					fitPhoneLine(this.elements.titleArea.container);
					fitPhoneLine(document.getElementById('ut-chat-stat-line'));
				}
			}

			requestAnimationFrame(update);
		};
		requestAnimationFrame(update);
	}

	async checkConversationChange() {
		const newConversation = getCurrentConversationId();
		const isHomePage = newConversation === null;

		// Asked once per page load and conversation, even if figures for it have already arrived: they can be
		// the answer to the previous page's request, cut short by the reload (an estimate, then).
		if (!isHomePage && this.state.requestedConversationId !== newConversation) {
			// Guard against re-sending every animation frame while the reply is in flight (a slow
			// transport — e.g. the Brave content-script proxy — would otherwise cause a request storm).
			this.state.requestedConversationId = newConversation;
			sendBackgroundMessage({
				type: 'requestData',
				conversationId: newConversation
			});
			if (this.state.conversationData?.conversationId !== newConversation) {
				// Clear old data to avoid showing wrong info
				this.state.conversationData = null;
				this.renderCostAndLength();
				this.renderEstimate();
			}
		}

		// Forget the in-flight guard on the home page, or coming back to the same conversation never
		// requests its data again and the line stays at N/A. Unconditional: leaving before the reply
		// arrived leaves conversationData null, and the guard would stick just the same.
		if (isHomePage) this.state.requestedConversationId = null;

		if (isHomePage && this.state.conversationData !== null) {
			this.state.conversationData = null;
			this.renderCostAndLength();
			this.renderEstimate();
		}
	}

	// Compared plainly rather than guarded on truthiness. The old `newModel && ...` form silently
	// dropped any falsy reading, so a picker that went from readable to unreadable kept reporting
	// the previous model here until the next renderAll - which assigns the reading directly and so
	// disagreed with this path. A null reading (no picker) flows through on purpose: it means "not
	// observed", and every renderer then falls back to the conversation's own model, which is the
	// right answer while the control is missing. Holding the previous reading instead would keep a
	// stale model across a conversation switch. MODEL_UNKNOWN (picker present but unreadable) is a
	// truthy sentinel and is compared like any other reading.
	async checkModelChange() {
		const newModel = await getCurrentModel(200);
		const newModelVersion = await getCurrentModelVersion(200);
		const newEffortLabel = await getCurrentEffortLabel(200);

		// Late-mounting picker: adopt the first reading as the baseline instead of reporting it as
		// a change. Only ever fills a null - once stamped, the baseline moves on the next update.
		const conversationData = this.state.conversationData;
		if (conversationData && !conversationData.effortLabel && newEffortLabel) {
			conversationData.effortLabel = newEffortLabel;
		}

		if (newModel !== this.state.currentModel ||
			newModelVersion !== this.state.currentModelVersion ||
			newEffortLabel !== this.state.currentEffortLabel) {
			this.state.currentModel = newModel;
			this.state.currentModelVersion = newModelVersion;
			this.state.currentEffortLabel = newEffortLabel;
			if (this.state.conversationData) {
				this.renderCostAndLength();
				this.renderEstimate();
			}
		}
	}
}

// Self-initialize
const lengthUI = new LengthUI();