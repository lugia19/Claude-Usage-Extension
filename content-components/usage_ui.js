'use strict';

// A limit whose reset time has passed needs fresh data from the server to clear. The server does
// not always have it yet - it can keep reporting the window that just expired - so this retries on
// a backoff instead of asking once. Both bounds matter: asking once and giving up leaves the bar
// stuck on "Resetting..." forever if the request fails, and asking every frame turns a window the
// server hasn't rolled over yet into a request per second.
const EXPIRY_GRACE_MS = 60 * 1000;			// how far past the reset before we ask at all
const EXPIRY_RETRY_BASE_MS = 30 * 1000;		// first retry delay, doubling per attempt
const EXPIRY_RETRY_MAX_MS = 5 * 60 * 1000;	// ceiling for that backoff

// Put a bar's pace marker where the limit's window is up to (see UsageData.getWindowElapsed), or
// hide it when there is no window to measure, and turn the bar amber while the limit is ahead of
// pace. Cheap, so it rides the once-a-second reset tick: the window moves on with time alone.
function renderPaceMarker(progressBar, usageData, limitKey) {
	const elapsed = limitKey ? usageData.getWindowElapsed(limitKey) : null;
	if (elapsed === null) {
		progressBar.clearMarker();
		return;
	}
	progressBar.setMarker(elapsed, localize('usage.marker_elapsed', { pct: elapsed.toFixed(0) }), usageData.isAheadOfPace(limitKey));
}

// Usage section with multiple limit bars
class UsageSection {
	constructor() {
		this.elements = this.createElement();
		this.limitBars = new Map(); // limitKey -> { row, percentage, resetTime, progressBar }
		this.hiddenKeys = new Set(); // limit keys the user switched off in settings
		this.notice = null; // stand-in shown when the server reports no limits at all
	}

	createElement() {
		const container = document.createElement('div');
		container.className = 'ut-container';

		const barsContainer = document.createElement('div');
		barsContainer.className = 'ut-bars-container';

		container.appendChild(barsContainer);
		return { container, barsContainer };
	}

	createLimitBar(limitKey) {
		const row = document.createElement('div');
		row.className = 'ut-limit-row ut-mb-2';

		const topLine = document.createElement('div');
		topLine.className = 'text-text-000 ut-row ut-justify-between ut-mb-1 ut-select-none';
		topLine.style.whiteSpace = 'nowrap';

		const leftSide = document.createElement('div');
		leftSide.className = 'ut-row';

		const title = document.createElement('span');
		title.className = 'text-xs';
		title.textContent = this.getLimitLabel(limitKey);
		title.style.minWidth = '95px';
		title.style.display = 'inline-block';

		const percentage = document.createElement('span');
		percentage.className = 'text-xs';
		percentage.style.minWidth = '30px';

		leftSide.appendChild(title);
		leftSide.appendChild(percentage);

		const resetTime = document.createElement('div');
		resetTime.className = 'text-text-400 text-xs';

		topLine.appendChild(leftSide);
		topLine.appendChild(resetTime);

		const progressBar = new ProgressBar();

		row.appendChild(topLine);
		row.appendChild(progressBar.container);

		return { row, percentage, resetTime, progressBar };
	}

	getLimitLabel(limitKey) {
		const labelKeys = {
			session: 'usage.label_session',
			weekly: 'usage.label_weekly',
			sonnetWeekly: 'usage.label_sonnet_weekly',
			opusWeekly: 'usage.label_opus_weekly',
			fableWeekly: 'usage.label_fable_weekly',
			extraUsage: 'usage.label_extra'
		};
		return labelKeys[limitKey] ? localize(labelKeys[limitKey]) : limitKey;
	}

	render(usageData) {
		if (!usageData) return;

		const activeLimits = usageData.getActiveLimits();
		const { barsContainer } = this.elements;

		// Track which limits we've seen this render
		const seenKeys = new Set();

		for (const limit of activeLimits) {
			// Hidden bars are left out of seenKeys, so the teardown pass below removes them.
			if (this.hiddenKeys.has(limit.key)) continue;

			seenKeys.add(limit.key);
			let barElements = this.limitBars.get(limit.key);

			if (!barElements) {
				barElements = this.createLimitBar(limit.key);
				this.limitBars.set(limit.key, barElements);
				barsContainer.appendChild(barElements.row);
			}

			const { percentage, progressBar } = barElements;

			progressBar.updateProgress(limit.percentage, 100);

			// Override tooltip with estimated token values
			let cap = CONFIG.ESTIMATED_CAPS?.[usageData.subscriptionTier]?.[limit.key];
			if (limit.key === 'session' && isPeakHours()) cap = cap / CONFIG.PEAK_SESSION_MULTIPLIER;
			if (cap) {
				const used = Math.round((limit.percentage / 100) * cap);
				progressBar.tooltip.updateText(localize('usage.tooltip_tokens', { used: fmtNum(used), cap: fmtNum(cap), pct: limit.percentage.toFixed(0) }));
			} else {
				progressBar.tooltip.updateText(localize('usage.tooltip_pct_used', { pct: limit.percentage.toFixed(0) }));
			}

			const color = warningColor(limit.percentage);
			percentage.textContent = `${limit.percentage.toFixed(0)}%`;
			percentage.style.color = color;

		}

		// Extra usage bar (shown whenever extra usage is set up, even before limits are maxed —
		// credits can be spent before normal usage runs out)
		if (usageData.hasExtraUsageConfigured() && !this.hiddenKeys.has('extraUsage')) {
			seenKeys.add('extraUsage');
			let barElements = this.limitBars.get('extraUsage');

			if (!barElements) {
				barElements = this.createLimitBar('extraUsage');
				this.limitBars.set('extraUsage', barElements);
				barsContainer.appendChild(barElements.row);
			}

			const { percentage, resetTime, progressBar } = barElements;
			const effectiveTotal = usageData.getExtraUsageEffectiveTotal();
			const used = usageData.extraUsage.usedCredits;
			const pct = effectiveTotal > 0 ? (used / effectiveTotal) * 100 : 0;

			progressBar.updateProgress(pct, 100);

			const usedDollars = (used / 100).toFixed(2);
			const totalDollars = (effectiveTotal / 100).toFixed(2);
			progressBar.tooltip.updateText(localize('usage.tooltip_dollars', { used: usedDollars, total: totalDollars }));

			const color = warningColor(pct);
			percentage.textContent = `${pct.toFixed(0)}%`;
			percentage.style.color = color;

			resetTime.innerHTML = '';
		}

		// Remove bars for limits no longer active
		for (const [key, barElements] of this.limitBars) {
			if (!seenKeys.has(key)) {
				barElements.row.remove();
				this.limitBars.delete(key);
			}
		}

		// Re-append in limit order (seenKeys keeps insertion order). Without this a bar switched
		// back on in settings is appended at the end instead of returning to its old position.
		for (const key of seenKeys) {
			barsContainer.appendChild(this.limitBars.get(key).row);
		}

		this.renderResetTimes(usageData);
		this.renderNotice(usageData);
	}

	// With nothing to draw the section is just a header sitting on top of the footers, which reads
	// as the extension being broken rather than as claude.ai reporting nothing. Say which it is.
	//
	// Keyed off hasNoReportedUsage() rather than "no rows were drawn": switching every bar off in
	// settings also empties the container, and that user must not be told the server reports
	// nothing. Appended last so it can never land between bars.
	renderNotice(usageData) {
		// A free account that /usage gives only a weekly limit still needs the hint: the session is
		// what it is missing, and only a message brings it.
		if (!usageData.hasNoReportedUsage() && !usageData.isAwaitingFreeSession()) {
			if (this.notice) {
				this.notice.remove();
				this.notice = null;
			}
			return;
		}

		if (!this.notice) {
			this.notice = document.createElement('div');
			this.notice.className = 'ut-usage-notice text-text-400 text-xs';
		}
		// Re-appended every render: the free plan can show bars alongside it, and renderAll re-appends
		// those rows, which would otherwise push the notice above them.
		this.elements.barsContainer.appendChild(this.notice);

		this.notice.replaceChildren();

		// A free account reaching here has either never sent a message in the current window or has
		// had every window lapse - and a message is genuinely all it takes, since the completion
		// stream is where these numbers now come from.
		//
		// Any other tier reaching here almost certainly did not get an answer at all: getRequest does
		// not status-check, so an HTTP error on /usage parses into an all-null UsageData that looks
		// exactly like the free plan's genuinely empty response. Saying "no limits" would assert
		// something we do not know, so say what we actually know instead.
		if (usageData.subscriptionTier !== 'claude_free') {
			this.notice.textContent = localize('usage.limits_unavailable');
			return;
		}

		const hint = document.createElement('div');
		hint.textContent = localize('usage.free_hint');

		// Sourcing usage from the stream is a workaround for claude.ai no longer reporting it, and
		// nothing guarantees the stream keeps carrying it. Say so rather than letting the bars
		// silently stop updating one day.
		const caveat = document.createElement('div');
		caveat.className = 'ut-usage-notice-caveat';
		caveat.textContent = localize('usage.free_caveat');

		this.notice.append(hint, caveat);
	}

	formatResetTime(timestamp) {
		if (!timestamp) return '';
		if (timestamp <= Date.now()) return `<span style="color: ${SUCCESS_GREEN}">${localize('common.resetting')}</span>`;
		return `⏱ ${formatCountdown(timestamp)}`;
	}

	renderResetTimes(usageData) {
		if (!usageData) return;

		for (const limit of usageData.getActiveLimits()) {
			const barElements = this.limitBars.get(limit.key);
			if (barElements) {
				barElements.resetTime.innerHTML = this.formatResetTime(limit.resetsAt);
				renderPaceMarker(barElements.progressBar, usageData, limit.key);
			}
		}
	}
}

// Usage UI actor - owns sidebar and chat area usage displays
class UsageUI {
	constructor() {
		// State
		this.state = {
			usageData: null,
			currentModel: null,
			// limitKey -> { requestedAt, attempts } for expired limits we've asked to refresh.
			// Cleared for a limit once its reset time is in the future again.
			expiryRefreshes: new Map(),
			collapsed: false,
			sidebarDisplay: {},
		};

		// Element references
		this.elements = {
			sidebar: null,
			chat: null,
			tooltips: null,
		};

		// Sub-component
		this.usageSection = null;

		this.uiReady = false;
		this.pendingUpdate = null;

		this.lastUpdateTime = 0;
		this.updateInterval = 1000;
		this.wasPeakHours = isPeakHours();


		this.setupMessageListener();
		this.init();
	}

	// ========== SETUP ==========

	setupMessageListener() {
		browser.runtime.onMessage.addListener((message) => {
			if (message.type === 'updateUsage') {
				const msgOrgId = message.data.usageData?.orgId;
				const myOrgId = getActiveOrgId();
				if (msgOrgId && myOrgId && msgOrgId !== myOrgId) return;
				this.handleUsageUpdate(message.data.usageData);
			}
		});

		onSsePartialUsage((update) => this.handleSsePartialUsage(update));

		// Keep the collapsed state and the display toggles in sync across tabs. The settings card
		// writes storage from this same page, so this doubles as the in-page live-update path.
		browser.storage.onChanged.addListener((changes, area) => {
			if (area !== 'local') return;

			if (changes.usageSectionCollapsed) {
				const collapsed = changes.usageSectionCollapsed.newValue === true;
				if (this.uiReady && collapsed !== this.state.collapsed) {
					this.setCollapsed(collapsed, false);
				}
			}

			if (changes[SIDEBAR_DISPLAY_KEY] && this.uiReady) {
				this.state.sidebarDisplay = changes[SIDEBAR_DISPLAY_KEY].newValue || {};
				this.applySidebarDisplay();
			}
		});
	}

	async init() {
		await Log('UsageUI: Initializing...');

		while (!CONFIG) {
			await sleep(100);
		}

		const stored = await browser.storage.local.get('usageSectionCollapsed');
		this.state.collapsed = stored.usageSectionCollapsed === true;
		this.state.sidebarDisplay = await getSidebarDisplayPrefs();

		this.usageSection = new UsageSection();
		this.elements.sidebar = await this.createSidebarElements();
		this.elements.chat = this.createChatElements();
		this.elements.tooltips = this.createTooltips();
		this.setCollapsed(this.state.collapsed, false);
		this.applySidebarDisplay();

		this.uiReady = true;
		await Log('UsageUI: Ready');

		// Process pending update (only most recent matters)
		if (this.pendingUpdate) {
			this.state.usageData = UsageData.fromJSON(this.pendingUpdate);
			this.pendingUpdate = null;
			this.renderAll();
		}

		this.startUpdateLoop();
	}

	// ========== CREATE (pure DOM construction) ==========

	async createSidebarElements() {
		const container = document.createElement('div');
		container.className = 'ut-usage-sidebar flex flex-col mb-6';

		const { header, toggle } = this.createHeader();
		const content = document.createElement('div');
		content.className = 'flex min-h-0 flex-col pl-2';
		content.style.paddingRight = '0.25rem';

		const sectionsContainer = document.createElement('ul');
		sectionsContainer.className = '-mx-1.5 flex flex-1 flex-col px-1.5 gap-px';
		sectionsContainer.appendChild(this.usageSection.elements.container);
		content.appendChild(sectionsContainer);

		// Add footers
		let desktopFooter = null;
		let qolFooter = null;
		const isElectron = await sendBackgroundMessage({ type: 'isElectron' });
		if (!isElectron) {
			desktopFooter = this.createDesktopFooter();
			content.appendChild(desktopFooter);

			qolFooter = this.createQoLFooter();
			if (qolFooter) {
				content.appendChild(qolFooter);
			}
		}

		// Built on every platform, Electron included: unlike the desktop/QoL links a bug report
		// is relevant wherever the extension runs.
		const bugFooter = this.createBugFooter();
		content.appendChild(bugFooter);

		const donateFooter = this.createDonateFooter();
		content.appendChild(donateFooter);

		container.appendChild(header);
		container.appendChild(content);

		const elements = { container, content, toggle, desktopFooter, qolFooter, bugFooter, donateFooter };
		toggle.addEventListener('click', () => this.setCollapsed(!this.state.collapsed));
		this.hideWhileClipped(container);

		return elements;
	}

	// The beta sidebar collapses by clipping its content to the icon rail: our block keeps its full
	// width, so the container query in tracker-styles.css never matches (issue #212). Go by the width
	// that is actually visible instead. The thresholds halve each time so that a collapse always
	// crosses one, even with most of the block scrolled out of view.
	// A block that runs past the screen's edge is being cut by the viewport, not by a rail: the phone
	// drawer sliding in or out. Leave the state alone then, or the block collapses and pops back
	// during the animation, shifting the list under it.
	hideWhileClipped(container) {
		const threshold = Array.from({ length: 10 }, (_, i) => 2 ** -i);
		new IntersectionObserver((entries) => {
			const { isIntersecting, intersectionRect, boundingClientRect, rootBounds } = entries.at(-1);
			if (!isIntersecting) return; // scrolled out of view or unmounted: says nothing about the width
			if (rootBounds && (boundingClientRect.left < rootBounds.left - 1 || boundingClientRect.right > rootBounds.right + 1)) return;
			const isClipped = intersectionRect.width < boundingClientRect.width - 1;
			container.classList.toggle('ut-clipped', isClipped && intersectionRect.width <= 120);
		}, { threshold: [0, ...threshold] }).observe(container);
	}

	createHeader() {
		const header = document.createElement('div');
		header.className = 'ut-row ut-justify-between';

		// Collapse toggle - mirrors the site's own sidebar section headers (label + chevron
		// that only shows on hover while expanded, and stays visible while collapsed).
		const toggle = document.createElement('button');
		toggle.type = 'button';
		toggle.className = 'ut-usage-toggle';
		toggle.setAttribute('aria-expanded', String(!this.state.collapsed));

		const title = document.createElement('h3');
		title.textContent = localize('usage.header');
		title.className = 'text-text-500 text-xs select-none';

		const chevron = document.createElement('span');
		chevron.className = 'ut-collapse-chevron text-text-500';
		chevron.setAttribute('aria-hidden', 'true');
		chevron.innerHTML = `
			<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
				<path d="M9 18l6-6-6-6"/>
			</svg>
		`;

		toggle.appendChild(title);
		toggle.appendChild(chevron);

		const settingsButton = document.createElement('button');
		settingsButton.className = 'ut-button ut-button-icon hover:bg-bg-400 hover:text-text-100';
		settingsButton.style.color = BLUE_HIGHLIGHT;
		settingsButton.style.padding = '0';
		settingsButton.style.width = '1rem';
		settingsButton.style.height = '1rem';
		settingsButton.innerHTML = `
			<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 24 24">
				<path d="M19.43 12.98c.04-.32.07-.64.07-.98 0-.34-.03-.66-.07-.98l2.11-1.65c.19-.15.24-.42.12-.64l-2-3.46c-.12-.22-.39-.3-.61-.22l-2.49 1c-.52-.4-1.08-.73-1.69-.98l-.38-2.65C14.46 2.18 14.25 2 14 2h-4c-.25 0-.46.18-.49.42l-.38 2.65c-.61.25-1.17.59-1.69.98l-2.49-1c-.23-.09-.49 0-.61.22l-2 3.46c-.13.22-.07.49.12.64l2.11 1.65c-.04.32-.07.65-.07.98 0 .33.03.66.07.98l-2.11 1.65c-.19.15-.24.42-.12.64l2 3.46c.12.22.39.3.61.22l2.49-1c.52.4 1.08.73 1.69.98l.38 2.65c.03.24.24.42.49.42h4c.25 0 .46-.18.49-.42l.38-2.65c.61-.25 1.17-.59 1.69-.98l2.49 1c.23.09.49 0 .61-.22l2-3.46c.12-.22.07-.49-.12-.64l-2.11-1.65zM12 15.5c-1.93 0-3.5-1.57-3.5-3.5s1.57-3.5 3.5-3.5 3.5 1.57 3.5 3.5-1.57 3.5-3.5 3.5z"/>
			</svg>
		`;

		settingsButton.addEventListener('click', () => {
			document.dispatchEvent(new CustomEvent('ut:toggleSettings'));
		});

		header.appendChild(toggle);
		header.appendChild(settingsButton);
		return { header, toggle };
	}

	// Push the display prefs into the DOM. Hidden bars drop out of the next render (the section's
	// teardown pass removes their rows), and re-checking one rebuilds it on the render after that.
	applySidebarDisplay() {
		const prefs = this.state.sidebarDisplay;

		this.usageSection.hiddenKeys = new Set(
			Object.keys(prefs).filter(key => !SIDEBAR_LINK_KEYS.includes(key) && !isSidebarItemVisible(prefs, key))
		);

		// Absent on Electron, where the footers are never built.
		const desktopFooter = this.elements.sidebar?.desktopFooter;
		if (desktopFooter) {
			desktopFooter.style.display = isSidebarItemVisible(prefs, 'desktopLink') ? '' : 'none';
		}

		// Possibly detached by checkQoLInstalled() when QoL is present; styling it then is harmless.
		const qolFooter = this.elements.sidebar?.qolFooter;
		if (qolFooter) {
			qolFooter.style.display = isSidebarItemVisible(prefs, 'qolLink') ? '' : 'none';
		}

		const bugFooter = this.elements.sidebar?.bugFooter;
		if (bugFooter) {
			bugFooter.style.display = isSidebarItemVisible(prefs, 'bugLink') ? '' : 'none';
		}

		const donateFooter = this.elements.sidebar?.donateFooter;
		if (donateFooter) {
			donateFooter.style.display = isSidebarItemVisible(prefs, 'donateLink') ? '' : 'none';
		}

		if (this.state.usageData) this.renderAll();
	}

	// Keys the settings card builds its checkbox list from, ignoring the hide prefs.
	//
	// Limits are listed only when the account actually has them — an account's set of limit bars
	// is fixed by its tier, so a toggle for one it never gets would be dead UI. Extra usage is
	// different: it's a baseline switch, always offered, because the credits bar appears the
	// moment extra usage is enabled and someone who never wants to see it should be able to say
	// so in advance. Off means never; on means show it if and when it becomes relevant.
	availableLimitKeys() {
		const usageData = this.state.usageData;
		const keys = usageData ? usageData.getActiveLimits().map(limit => limit.key) : [];
		keys.push('extraUsage');
		return keys;
	}

	setCollapsed(collapsed, persist = true) {
		this.state.collapsed = collapsed;

		const { container, content, toggle } = this.elements.sidebar;
		content.style.display = collapsed ? 'none' : '';
		// mb-6 exists to separate the bars from the recents list; with nothing below the
		// header there's nothing to separate, so claw the space back.
		container.style.marginBottom = collapsed ? '0.5rem' : '';
		container.classList.toggle('ut-collapsed', collapsed);
		toggle.setAttribute('aria-expanded', String(!collapsed));

		if (persist) browser.storage.local.set({ usageSectionCollapsed: collapsed });
	}

	createDesktopFooter() {
		const footer = document.createElement('div');
		footer.className = 'ut-desktop-footer ut-sidebar-footer mt-1';

		const link = document.createElement('a');
		link.href = 'https://github.com/lugia19/claude-webext-patcher';
		link.target = '_blank';
		link.className = 'ut-link hover:text-text-200';
		link.style.color = BLUE_HIGHLIGHT;
		link.textContent = '💻 ' + localize('usage.footer_desktop');

		footer.appendChild(link);
		return footer;
	}

	createQoLFooter() {
		const footer = document.createElement('div');
		footer.className = 'ut-desktop-footer ut-sidebar-footer mt-1 ut-qol-footer';

		const isChrome = !!window.chrome && (!!window.chrome.webstore || !!window.chrome.runtime);
		const link = document.createElement('a');
		link.href = isChrome
			? 'https://chromewebstore.google.com/detail/claude-qol/dkdnancajokhfclpjpplkhlkbhaeejob'
			: 'https://addons.mozilla.org/en-US/firefox/addon/claude-qol/';
		link.target = '_blank';
		link.className = 'ut-link hover:text-text-200';
		link.style.color = BLUE_HIGHLIGHT;
		link.textContent = '⚡ ' + localize('usage.footer_qol');

		footer.appendChild(link);
		return footer;
	}

	createBugFooter() {
		const footer = document.createElement('div');
		footer.className = 'ut-desktop-footer ut-sidebar-footer mt-1';

		const link = document.createElement('a');
		link.href = 'https://github.com/lugia19/Claude-Usage-Extension/issues';
		link.target = '_blank';
		link.className = 'ut-link hover:text-text-200';
		link.style.color = BLUE_HIGHLIGHT;
		link.textContent = '🐛 ' + localize('usage.footer_bug');

		footer.appendChild(link);
		return footer;
	}

	createDonateFooter() {
		const footer = document.createElement('div');
		footer.className = 'ut-desktop-footer ut-sidebar-footer mt-1';

		const link = document.createElement('a');
		link.href = 'https://ko-fi.com/lugia19';
		link.target = '_blank';
		link.className = 'ut-link';
		link.style.cssText = 'background: #2c84db; color: white; padding: 2px 6px; border-radius: 4px; display: inline-block;';
		link.textContent = '☕ ' + localize('usage.footer_kofi');
		trackDonateClick(link);

		footer.appendChild(link);
		return footer;
	}

	createChatElements() {
		// Stat line container
		const statLine = document.createElement('div');
		statLine.id = 'ut-chat-stat-line';
		statLine.className = 'ut-row';
		statLine.style.paddingLeft = '6px'; // Align with chatbox text input

		// Left container (usage)
		const leftContainer = document.createElement('div');
		leftContainer.id = 'ut-stat-left';
		leftContainer.className = 'ut-row ut-statline-left';

		const usageDisplay = document.createElement('div');
		usageDisplay.className = 'text-text-400 text-xs';
		usageDisplay.style.whiteSpace = 'nowrap';
		if (!isMobileLayout()) usageDisplay.style.marginRight = '8px';
		usageDisplay.textContent = localize('usage.session_inline');

		leftContainer.appendChild(usageDisplay);

		// Progress bar (desktop only)
		let progressBar = null;
		if (!isMobileLayout()) {
			progressBar = new ProgressBar({ width: '100%' });
			leftContainer.appendChild(progressBar.container);
		}

		// Spacer
		const spacer = document.createElement('div');
		spacer.className = 'ut-flex-1';

		// Right container (for LengthUI)
		const rightContainer = document.createElement('div');
		rightContainer.id = 'ut-stat-right';
		rightContainer.className = 'ut-row';

		// Peak hours indicator
		const peakIndicator = document.createElement('div');
		peakIndicator.className = 'text-text-400 text-xs';
		peakIndicator.style.cssText = `color: ${RED_WARNING}; font-weight: bold; margin-right: 8px; display: none; user-select: none;`;
		peakIndicator.textContent = localize('usage.peak');

		// Reset time display
		const resetDisplay = document.createElement('div');
		resetDisplay.className = 'text-text-400 text-xs';
		if (!isMobileLayout()) resetDisplay.style.marginRight = '8px';

		rightContainer.appendChild(peakIndicator);
		rightContainer.appendChild(resetDisplay);

		statLine.appendChild(leftContainer);
		statLine.appendChild(spacer);
		statLine.appendChild(rightContainer);

		return { statLine, usageDisplay, progressBar, peakIndicator, resetDisplay };
	}

	createTooltips() {
		// Peak hours (weekdays 5-11 AM Pacific) in the user's local timezone
		const formatLocal = (utcHour) => {
			const d = new Date();
			d.setUTCHours(utcHour, 0, 0, 0);
			return d.toLocaleTimeString(currentLocale(), { hour: 'numeric', minute: '2-digit' });
		};
		const [peakStartUTC, peakEndUTC] = peakWindowUTC();
		const peakStart = formatLocal(peakStartUTC);
		const peakEnd = formatLocal(peakEndUTC);

		const { chat } = this.elements;
		for (const el of [chat.usageDisplay, chat.resetDisplay, chat.peakIndicator]) el.style.cursor = 'help';
		return {
			usage: createClaudeTooltip(chat.usageDisplay, localize('usage.tooltip_usage')),
			timer: createClaudeTooltip(chat.resetDisplay, localize('usage.tooltip_timer')),
			peak: createClaudeTooltip(chat.peakIndicator, localize('usage.tooltip_peak', { start: peakStart, end: peakEnd })),
		};
	}

	// ========== MOUNT (attach to page) ==========

	mountSidebar() {
		const anchor = LayoutManager.getAnchor('sidebar');
		if (!anchor) return false;
		return mountToAnchor(this.elements.sidebar.container, anchor);
	}

	mountChatArea() {
		const anchor = LayoutManager.getAnchor('chatArea');
		if (!anchor) return false;
		return mountToAnchor(this.elements.chat.statLine, anchor);
	}

	// ========== RENDER (state → DOM) ==========

	renderAll() {
		this.renderSidebar();
		this.renderChatArea();
	}

	renderSidebar() {
		const { usageData } = this.state;
		if (!usageData) return;
		this.usageSection.render(usageData);
	}

	// The stat line row collapses to nothing once its children are hidden, so the container itself
	// stays in the DOM and LengthUI.mountStatLine() keeps finding #ut-stat-right.
	setChatUsageVisible(visible) {
		const { usageDisplay, progressBar, peakIndicator, resetDisplay } = this.elements.chat;
		const display = visible ? '' : 'none';

		usageDisplay.style.display = display;
		if (progressBar) progressBar.container.style.display = display;

		// The countdown belongs to the primary limit, so it tracks that rather than the row as a
		// whole. The credits branch can render with no plan limit at all on a credit-funded model,
		// and would otherwise print "Reset in: Not set" beside a perfectly good Extra usage bar. Same
		// condition renderResetTimes() uses, so the two can't disagree about it.
		resetDisplay.style.display = visible && this.chatPrimaryKey ? '' : 'none';

		// Owned by the render branches below while visible; forced off here so it can't outlive them.
		if (!visible) peakIndicator.style.display = 'none';
	}

	renderChatArea() {
		const { usageData } = this.state;
		const { usageDisplay, progressBar, peakIndicator, resetDisplay } = this.elements.chat;

		if (!usageData) return;

		// Read the picker directly rather than this.state.currentModel, which stays null until
		// checkModelChange() first polls (up to 1s after mount).
		const modelSelector = document.querySelector(SELECTORS.MODEL_SELECTOR);
		const modelName = modelSelector?.textContent?.trim() || null;

		// The session limit, or on a plan without one (Ultra) the binding weekly limit. Read by
		// setChatUsageVisible() and renderResetTimes() as well, so all three agree on it.
		const primary = usageData.getPrimaryLimit(modelName);
		this.chatPrimaryKey = primary?.key ?? null;
		// The limit the chat bar's pace marker follows, also read by the per-second tick
		// (renderResetTimes); null whenever the bar carries no marker.
		this.chatMarkerKey = null;

		// Nothing to price this against (the free plan, where /usage reports no limits at all).
		// Returning here without touching the DOM would leave whatever was last written on screen:
		// that is how a free account ended up showing a stale "Session: 2%" - set by an SSE partial
		// a moment earlier - next to "Reset in: Not set". Hide the usage half outright instead.
		const showsCredits = usageData.isSpendingCredits(modelName);
		const hasUsage = !!primary || showsCredits;
		this.setChatUsageVisible(hasUsage);
		if (!hasUsage) return;

		const isSession = primary?.key === 'session';
		const { tooltips } = this.elements;
		tooltips.usage.updateText(localize(isSession ? 'usage.tooltip_usage' : 'usage.tooltip_usage_weekly'));
		tooltips.timer.updateText(localize(isSession ? 'usage.tooltip_timer' : 'usage.tooltip_timer_weekly'));

		// Show extra usage instead of the session bar whenever credits are what's being spent —
		// either the plan limits are maxed, or the selected model is credit-funded (e.g. Fable
		// on a tier where it has no plan-scoped weekly limit).
		if (showsCredits) {
			const effectiveTotal = usageData.getExtraUsageEffectiveTotal();
			const used = usageData.extraUsage.usedCredits;
			const pct = effectiveTotal > 0 ? (used / effectiveTotal) * 100 : 0;

			const color = warningColor(pct);
			usageDisplay.innerHTML = `${localize('usage.extra_inline')} <span class="ut-statline-pct" style="color: ${color}">${pct.toFixed(0)}%</span>`;
			peakIndicator.style.display = 'none';

			if (!isMobileLayout() && progressBar) {
				progressBar.updateProgress(pct, 100);

				const usedDollars = (used / 100).toFixed(2);
				const totalDollars = (effectiveTotal / 100).toFixed(2);
				progressBar.tooltip.updateText(localize('usage.tooltip_dollars', { used: usedDollars, total: totalDollars }));
				progressBar.clearMarker(); // a credits bar has no window
			}

			// Show the primary limit's reset time (still relevant — when it resets, the user goes back
			// to included usage)
			resetDisplay.innerHTML = getResetTimeHTML(usageData.getResetInfo(this.chatPrimaryKey));
			return;
		}

		// Normal display: the session, or the binding weekly limit on a plan without one
		const pct = primary.percentage;
		const label = isSession ? localize('usage.session_inline') : this.usageSection.getLimitLabel(primary.key);
		const color = warningColor(pct);
		usageDisplay.innerHTML = `${label} <span class="ut-statline-pct" style="color: ${color}">${pct.toFixed(0)}%</span>`;
		// Peak hours shrink the session cap only, so the indicator means nothing beside a weekly bar.
		const peak = isSession && isPeakHours();
		peakIndicator.style.display = peak ? '' : 'none';

		// Progress bar (desktop only)
		if (!isMobileLayout() && progressBar) {
			progressBar.updateProgress(pct, 100);

			// Override tooltip with estimated token values
			let cap = CONFIG.ESTIMATED_CAPS?.[usageData.subscriptionTier]?.[primary.key];
			if (peak) cap = cap / CONFIG.PEAK_SESSION_MULTIPLIER;
			if (cap) {
				const used = Math.round((pct / 100) * cap);
				progressBar.tooltip.updateText(localize('usage.tooltip_tokens', { used: fmtNum(used), cap: fmtNum(cap), pct: pct.toFixed(0) }));
			} else {
				progressBar.tooltip.updateText(localize('usage.tooltip_pct_used', { pct: pct.toFixed(0) }));
			}

			this.chatMarkerKey = primary.key;
			renderPaceMarker(progressBar, usageData, primary.key);
		}

		// Reset time (primary limit)
		resetDisplay.innerHTML = getResetTimeHTML(usageData.getResetInfo(this.chatPrimaryKey));
	}

	renderResetTimes() {
		const { usageData } = this.state;
		if (!usageData) return;

		// Sidebar
		this.usageSection.renderResetTimes(usageData);

		// Chat area. Skipped with no primary limit: this runs every second and would otherwise keep
		// writing "Reset in: Not set" into the display renderChatArea() hid.
		if (!this.chatPrimaryKey) return;
		const { resetDisplay, progressBar } = this.elements.chat;
		resetDisplay.innerHTML = getResetTimeHTML(usageData.getResetInfo(this.chatPrimaryKey));
		if (progressBar && this.chatMarkerKey) renderPaceMarker(progressBar, usageData, this.chatMarkerKey);
	}

	// ========== MESSAGE HANDLERS ==========

	handleUsageUpdate(usageDataJSON) {
		if (!this.uiReady) {
			Log('UsageUI: Not ready, queueing update');
			this.pendingUpdate = usageDataJSON;
			return;
		}

		this.state.usageData = UsageData.fromJSON(usageDataJSON);
		this.renderAll();
	}

	// Session usage read straight off the completion stream, about a second ahead of the full
	// fetch. Overwrites the one field it knows and leaves everything else alone; if no usage has
	// arrived yet there is nothing to overwrite, so we just wait for the full fetch.
	handleSsePartialUsage({ session }) {
		if (!this.uiReady || !this.state.usageData) return;
		if (!shouldApplySseSession(this.state.usageData.limits.session, session)) return;

		this.state.usageData.limits.session = session;
		this.renderAll();
	}

	// ========== CHECKS ==========

	checkExpiredLimits() {
		const { usageData } = this.state;
		if (!usageData) return;

		const now = Date.now();
		const activeLimits = usageData.getActiveLimits();

		// Forget limits that are no longer reported, so their records can't suppress a later request.
		const activeKeys = new Set(activeLimits.map(limit => limit.key));
		for (const key of this.state.expiryRefreshes.keys()) {
			if (!activeKeys.has(key)) this.state.expiryRefreshes.delete(key);
		}

		for (const limit of activeLimits) {
			if (!limit.resetsAt || limit.resetsAt > now - EXPIRY_GRACE_MS) {
				// Not expired - the window rolled over (or never lapsed), so drop any backoff and let
				// the next expiry ask immediately.
				this.state.expiryRefreshes.delete(limit.key);
				continue;
			}

			// Note the backoff is per limit, not per reset timestamp: a server that hands back a
			// *different* still-expired timestamp each time is exactly the case we must not answer
			// with a request per frame. Only a reset time that has actually moved into the future
			// (handled above) earns an immediate request.
			const previous = this.state.expiryRefreshes.get(limit.key);
			if (previous) {
				const wait = Math.min(EXPIRY_RETRY_BASE_MS * 2 ** previous.attempts, EXPIRY_RETRY_MAX_MS);
				if (now - previous.requestedAt < wait) continue;
				previous.requestedAt = now;
				previous.attempts++;
			} else {
				this.state.expiryRefreshes.set(limit.key, { requestedAt: now, attempts: 0 });
			}

			Log(`UsageUI: Limit "${limit.key}" expired, requesting fresh data`);
			sendBackgroundMessage({ type: 'requestData' }).catch(async (error) => {
				// The request never reached the background (or it threw). Undo the attempt bump so we
				// keep retrying at the base interval instead of backing off toward the ceiling - a
				// failed request tells us nothing about whether the server has rolled the window over.
				const record = this.state.expiryRefreshes.get(limit.key);
				if (record && record.attempts > 0) record.attempts--;
				await Log("warn", `UsageUI: Refresh request for expired limit "${limit.key}" failed:`, error);
			});
			return; // one request is enough, it fetches all limits
		}
	}

	checkModelChange() {
		const modelSelector = document.querySelector(SELECTORS.MODEL_SELECTOR);
		const modelName = modelSelector?.textContent?.trim() || null;

		if (modelName && modelName !== this.state.currentModel) {
			this.state.currentModel = modelName;
			this.renderChatArea();
		}
	}

	checkPeakHoursChange() {
		const peak = isPeakHours();
		if (peak !== this.wasPeakHours) {
			this.wasPeakHours = peak;
			this.renderChatArea();
			this.renderSidebar();
		}
	}

	checkQoLInstalled() {
		const hasQoL = document.documentElement.hasAttribute('data-claude-qol-installed');
		if (hasQoL) {
			const qolFooter = this.elements.sidebar?.container?.querySelector('.ut-qol-footer');
			if (qolFooter) {
				qolFooter.remove();
			}
		}
	}

	// ========== UPDATE LOOP ==========

	startUpdateLoop() {
		const update = async (timestamp) => {
			if (timestamp - this.lastUpdateTime >= this.updateInterval) {
				this.lastUpdateTime = timestamp;
				this.renderResetTimes();
				this.checkExpiredLimits();
				this.checkModelChange();
				this.checkPeakHoursChange();
				this.checkQoLInstalled();
				this.mountSidebar();
				this.mountChatArea();
			}
			requestAnimationFrame(update);
		};
		requestAnimationFrame(update);
	}
}

// Self-initialize
const usageUI = new UsageUI();