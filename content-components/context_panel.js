/* The "Current Context" panel, opened from the "Compacted" label: the numbers on one side (space used,
   its split, its history), what replaced the older messages on the other (the summary, then the oldest
   message kept word for word, in the order Claude has them).

   The texts are chat content, so they're fetched here, by the page's own content script, rather than
   through the background, and only ever shown: never stored, never logged. */
'use strict';

const CONTEXT_LOG_PAGE = 100;	// events per page when looking for the oldest kept message
const CONTEXT_LOG_MAX_PAGES = 10;	// how far back from the compaction to look for it
const CONTEXT_HISTORY_SAMPLES = 48;	// points of the history chart, read one by one
// What the history chart asks the log to leave out: all but the model's replies, which carry their
// request's usage.
const CONTEXT_HISTORY_EXCLUDES = ['user', 'system', 'stream_event', 'control_request', 'control_response', 'result', 'rate_limit_event', 'autocompact_state'];

// ========== DATA ==========

// GET as JSON. Parsed from text: in Firefox the objects of a content script's response.json() belong to the page.
async function fetchPageJson(url, headers = {}) {
	const response = await fetch(url, { headers, credentials: 'include' });
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	const text = await response.text();
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`Not JSON (${text.length} chars)`); // JSON.parse's own error quotes the text, and errors get logged
	}
}

const eventSeq = event => Number(event.sequence_num);

// The text blocks of a session event's message. None for tool calls and results.
function sessionEventTexts(payload) {
	const content = payload.message?.content;
	return typeof content === 'string' ? [content] : (content ?? []).filter(block => block.type === 'text').map(block => block.text);
}

// A workspace chat's Claude Code session, through its event log. The log is in time order and can be read
// from any sequence number, so nothing here pages through all of it (13,000 events in a long chat).
class SessionLog {
	constructor(sessionId, orgId) {
		this.url = `https://claude.ai/v1/code/sessions/${encodeURIComponent(sessionId)}/events`;
		this.headers = {
			'anthropic-version': '2023-06-01',
			'anthropic-beta': 'ccr-byoc-2025-07-29',
			'anthropic-client-feature': 'ccr',
			'x-organization-uuid': orgId,
		};
	}

	// Newest first, starting right before sequence number `before`.
	async read(limit, before = null, exclude = []) {
		const query = new URLSearchParams({ limit, sort_order: 'desc' });
		if (before) query.set('cursor', before);
		for (const type of exclude) query.append('exclude_types', type);
		return (await fetchPageJson(`${this.url}?${query}`, this.headers)).data ?? [];
	}

	// The newest event's sequence number. Read once.
	newest() {
		return this.newestPromise ??= this.read(1).then(([event]) => event ? eventSeq(event) : 0);
	}

	// The compaction made at `at` (the session's own time for it), or null. Found by a binary search on the
	// time, ~11 one-event reads.
	async compaction(at) {
		const target = Date.parse(at);
		let low = 0;
		let high = await this.newest();
		while (high - low > 30) {
			const middle = (low + high) >> 1;
			const [event] = await this.read(1, middle + 1);
			if (event && Date.parse(event.created_at) >= target) high = middle;
			else low = middle;
		}
		const around = await this.read(CONTEXT_LOG_PAGE, high + 20);
		const boundary = around.find(event => event.payload.subtype === 'compact_boundary');
		if (!boundary) return null;

		const { pre_tokens: tokensBefore, trigger, preserved_messages: preserved } = boundary.payload.compact_metadata ?? {};
		const summary = around.find(event => event.payload.uuid === preserved?.anchor_uuid)
			?? around.findLast(event => eventSeq(event) > eventSeq(boundary) && event.payload.isSynthetic);
		return {
			at,
			tokensBefore: tokensBefore ?? null,
			manual: trigger === 'manual',
			summary: summary ? sessionEventTexts(summary.payload).join('\n\n') : null, // as Claude sees it, intro and closing note included
			oldestKept: await this.oldestKept(new Set(preserved?.all_uuids), eventSeq(boundary)),
		};
	}

	// The oldest message a compaction kept that has text to show (the others are tool calls and results).
	async oldestKept(ids, before) {
		let oldest = null;
		let left = ids.size;
		for (let page = 0; left > 0 && page < CONTEXT_LOG_MAX_PAGES; page++) {
			const events = await this.read(CONTEXT_LOG_PAGE, before);
			if (!events.length) break;
			for (const event of events) {
				if (!ids.has(event.payload.uuid)) continue;
				left--;
				// Without the reminders claude.ai sends along with a message, each its own block.
				const text = sessionEventTexts(event.payload).filter(block => !block.startsWith('<system-reminder>')).join('\n\n').trim();
				if (text) oldest = { text, fromUser: event.payload.type === 'user' };
			}
			before = eventSeq(events.at(-1));
		}
		return oldest;
	}

	// The context's size over time, as [{ time, tokens }]: replies picked evenly along the log. A sample
	// that lands where the log has no reply nearby comes back empty and is left out.
	async history() {
		const newest = await this.newest();
		const count = Math.min(CONTEXT_HISTORY_SAMPLES, newest);
		const samples = await Promise.all(Array.from({ length: count }, (_, i) =>
			this.read(1, Math.round(newest * (i + 1) / count) + 1, CONTEXT_HISTORY_EXCLUDES).catch(() => [])));
		const points = new Map(); // by sequence number: neighboring samples can find the same reply
		for (const [event] of samples) {
			const usage = event?.payload.message?.usage;
			if (!usage || event.payload.parent_tool_use_id) continue; // a subagent's context isn't the chat's
			const tokens = (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
			if (tokens > 0) points.set(eventSeq(event), { time: Date.parse(event.created_at), tokens });
		}
		return [...points.values()].sort((a, b) => a.time - b.time);
	}
}

// A compaction from before claude.ai's merge: the message tree carries its summary, on the last message
// it replaced.
async function readTreeCompaction(conversationId, orgId) {
	const tree = await fetchPageJson(`https://claude.ai/api/organizations/${orgId}/chat_conversations/${conversationId}?tree=true&rendering_mode=messages`);
	const messages = new Map(tree.chat_messages.map(message => [message.uuid, message]));
	const textOf = blocks => (blocks ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n\n').trim();
	let next = null; // the message after `message` on the branch
	for (let message = messages.get(tree.current_leaf_message_uuid); message; message = messages.get(message.parent_message_uuid)) {
		if (message.compaction_summary?.length) {
			return {
				at: message.updated_at ?? null,
				tokensBefore: null,
				manual: false,
				summary: textOf(message.compaction_summary),
				oldestKept: next && { text: textOf(next.content), fromUser: next.sender === 'human' },
			};
		}
		next = message;
	}
	return null;
}

// ========== NUMBERS ==========

function contextElement(className, text = '') {
	const element = document.createElement('div');
	element.className = className;
	element.textContent = text;
	return element;
}

// Space used, and its split. The legend carries every number, so the bar needs no labels.
function createSpaceUsed(conversationData) {
	const section = contextElement('ut-context-section');
	const window = conversationData.getContextWindow(null)?.window;
	const percent = new Intl.NumberFormat(currentLocale(), { style: 'percent' });
	const share = tokens => tokens > 0 && tokens / window < 0.005 ? `<${percent.format(0.01)}` : percent.format(tokens / window);

	const total = contextElement('ut-context-total');
	const figure = document.createElement('span');
	figure.className = 'ut-context-figure text-text-100';
	figure.textContent = fmtNum(conversationData.length);
	const outOf = document.createElement('span');
	outOf.className = 'text-text-400';
	outOf.textContent = window
		? localize('context.of_window', { window: fmtCompactNum(window), share: share(conversationData.length) })
		: localize('common.unit_tokens');
	total.append(figure, outOf);
	section.append(contextElement(CLAUDE_CLASSES.LABEL, localize('context.space_used')), total);

	const breakdown = conversationData.sessionContext?.breakdown;
	if (!breakdown || !window) return section;
	const parts = ['messages', 'connectors', 'instructions'].map(key => ({ key, name: localize(`context.part_${key}`), tokens: breakdown[key] }));

	const bar = contextElement('ut-context-bar');
	bar.setAttribute('aria-hidden', 'true'); // the legend says the same
	const legend = contextElement('ut-context-legend');
	for (const { key, name, tokens } of parts) {
		if (tokens > 0) {
			const segment = contextElement(`ut-context-segment ut-context-${key}`);
			segment.style.width = `${tokens / window * 100}%`;
			bar.appendChild(segment);
		}
		legend.append(
			contextElement(`ut-context-swatch ut-context-${key}`),
			contextElement('text-text-200', name),
			contextElement('ut-context-number text-text-100', fmtNum(tokens)),
			contextElement('ut-context-number text-text-400', share(tokens)));
	}
	section.append(bar, legend);
	return section;
}

const svgElement = (name, attributes = {}, text = '') => {
	const element = document.createElementNS('http://www.w3.org/2000/svg', name);
	for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
	element.textContent = text;
	return element;
};

// The next round number up from `value`.
function niceCeiling(value) {
	const magnitude = 10 ** Math.floor(Math.log10(value));
	return [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map(step => step * magnitude).find(step => step >= value);
}

// The context's size over time: one line, the compaction marked, a crosshair for the values.
function createHistoryChart(points, compactedAt) {
	const WIDTH = 320;
	const HEIGHT = 150;
	const plot = { left: 36, right: WIDTH - 8, top: 16, bottom: HEIGHT - 20 };
	const start = points[0].time;
	const span = Math.max(points.at(-1).time - start, 1);
	const step = niceCeiling(Math.max(...points.map(point => point.tokens)) / 3);
	const ceiling = step * 3;
	const x = time => plot.left + (time - start) / span * (plot.right - plot.left);
	const y = tokens => plot.bottom - tokens / ceiling * (plot.bottom - plot.top);
	const sameDay = new Date(start).toDateString() === new Date(start + span).toDateString();
	const when = (time, options) => new Date(time).toLocaleString(currentLocale(), options);

	const chart = contextElement('ut-context-chart');
	const svg = svgElement('svg', { viewBox: `0 0 ${WIDTH} ${HEIGHT}`, role: 'img', 'aria-label': localize('context.over_time') });
	for (let i = 0; i <= 3; i++) {
		svg.append(
			svgElement('line', { class: 'ut-context-grid', x1: plot.left, x2: plot.right, y1: y(step * i), y2: y(step * i) }),
			svgElement('text', { class: 'ut-context-axis', x: plot.left - 6, y: y(step * i) + 3.5, 'text-anchor': 'end' }, fmtCompactNum(step * i)));
	}
	const edge = sameDay ? { timeStyle: 'short' } : { month: 'short', day: 'numeric' };
	svg.append(
		svgElement('text', { class: 'ut-context-axis', x: plot.left, y: HEIGHT - 5 }, when(start, edge)),
		svgElement('text', { class: 'ut-context-axis', x: plot.right, y: HEIGHT - 5, 'text-anchor': 'end' }, when(start + span, edge)));

	const path = points.map((point, i) => `${i ? 'L' : 'M'}${x(point.time).toFixed(1)} ${y(point.tokens).toFixed(1)}`).join('');
	svg.append(
		svgElement('path', { class: 'ut-context-area', d: `${path}L${x(points.at(-1).time)} ${plot.bottom}L${plot.left} ${plot.bottom}Z` }),
		svgElement('path', { class: 'ut-context-line', d: path }));

	const mark = compactedAt ? x(Date.parse(compactedAt)) : NaN;
	if (mark >= plot.left && mark <= plot.right) {
		const before = mark > (plot.left + plot.right) / 2;
		svg.append(
			svgElement('line', { class: 'ut-context-mark', x1: mark, x2: mark, y1: plot.top - 4, y2: plot.bottom }),
			svgElement('text', { class: 'ut-context-axis', x: mark + (before ? -5 : 5), y: plot.top - 5, 'text-anchor': before ? 'end' : 'start' }, localize('length.compacted')));
	}

	const last = points.at(-1);
	const crosshair = svgElement('line', { class: 'ut-context-crosshair', y1: plot.top, y2: plot.bottom });
	const dot = svgElement('circle', { class: 'ut-context-dot', r: 4 });
	const readout = contextElement('ut-context-readout text-text-400');
	// Under the chart: the latest point, or the one pointed at.
	const show = (point, pointed) => {
		dot.setAttribute('cx', x(point.time));
		dot.setAttribute('cy', y(point.tokens));
		crosshair.setAttribute('x1', x(point.time));
		crosshair.setAttribute('x2', x(point.time));
		crosshair.style.display = pointed ? '' : 'none';
		readout.textContent = `${when(point.time, { dateStyle: 'medium', timeStyle: 'short' })}: ${fmtNum(point.tokens)} ${localize('common.unit_tokens')}`;
	};
	svg.append(crosshair, dot);
	show(last, false);
	const pointAt = (event) => {
		const box = svg.getBoundingClientRect();
		const at = (event.clientX - box.left) / box.width * WIDTH;
		show(points.reduce((best, point) => Math.abs(x(point.time) - at) < Math.abs(x(best.time) - at) ? point : best), true);
	};
	svg.addEventListener('pointermove', pointAt);
	svg.addEventListener('pointerdown', pointAt);
	svg.addEventListener('pointerleave', () => show(last, false));
	chart.append(svg, readout);
	return chart;
}

// ========== TEXTS ==========

// The summary and the oldest kept message, one of them open (it scrolls), the other cut to its first
// lines. Clicking the cut one swaps them.
function createContextTexts(texts) {
	const container = contextElement('ut-context-texts');
	const items = texts.map(({ title, text }) => {
		const item = contextElement('ut-context-text');
		const heading = document.createElement('button');
		heading.type = 'button';
		heading.className = `${CLAUDE_CLASSES.LABEL} ut-context-heading`;
		const arrow = document.createElement('span');
		arrow.className = 'ut-context-arrow';
		arrow.textContent = '›';
		heading.append(arrow, title);
		const body = contextElement('ut-context-body text-text-100', text);
		item.append(heading, body);
		return { item, heading, body };
	});
	const open = (opened) => {
		for (const { item, heading, body } of items) {
			const isOpen = item === opened;
			item.classList.toggle('ut-open', isOpen);
			heading.setAttribute('aria-expanded', String(isOpen));
			if (!isOpen) body.scrollTop = 0;
			body.classList.toggle('ut-cut', !isOpen && body.scrollHeight > body.clientHeight + 1);
		}
	};
	for (const { item, heading, body } of items) {
		// The open one's heading does nothing: something is always open.
		heading.addEventListener('click', () => open(item));
		body.addEventListener('click', () => { if (!item.classList.contains('ut-open')) open(item); });
		container.appendChild(item);
	}
	open(items[0].item);
	requestAnimationFrame(() => open(items[0].item)); // whether a text is cut can only be measured on the page
	return container;
}

function createCompactionTexts(compaction) {
	const texts = [];
	if (compaction?.summary) texts.push({ title: localize('context.summary'), text: compaction.summary });
	if (compaction?.oldestKept?.text) {
		texts.push({ title: localize(compaction.oldestKept.fromUser ? 'context.kept_from_user' : 'context.kept_from_claude'), text: compaction.oldestKept.text });
	}
	return texts.length ? createContextTexts(texts) : contextElement('text-text-400', localize('context.failed'));
}

// When it was compacted, and from what size.
function createCompactionFacts(compaction) {
	const facts = [];
	if (compaction.at) {
		const time = new Date(compaction.at).toLocaleString(currentLocale(), { dateStyle: 'medium', timeStyle: 'short' });
		facts.push(localize(compaction.manual ? 'context.compacted_manually' : 'context.compacted', { time }));
	}
	if (compaction.tokensBefore) facts.push(localize('context.size_before', { tokens: fmtNum(compaction.tokensBefore) }));
	return contextElement(CLAUDE_CLASSES.TEXT_MUTED, facts.join(' '));
}

// ========== PANEL ==========

// Whether there's something to show for a compacted conversation: a merged-era compaction whose session
// can't be read leaves no summary anywhere.
function hasContextPanel(conversationData) {
	return !!(conversationData?.compacted && (conversationData.sessionContext?.compactedAt || conversationData.summaryInTree));
}

// The numbers the tracker already has show at once; the history and the texts fill in as they load.
async function showContextPanel(conversationData) {
	const { conversationId, orgId, sessionContext } = conversationData;
	const compactedAt = sessionContext?.compactedAt;
	const log = compactedAt ? new SessionLog(sessionContext.sessionId, orgId) : null;

	const numbers = contextElement('ut-context-numbers');
	numbers.appendChild(createSpaceUsed(conversationData));
	const history = contextElement('ut-context-section');
	if (log) numbers.appendChild(history);
	const facts = contextElement('');
	numbers.appendChild(facts);
	const texts = contextElement('ut-context-contents');
	texts.appendChild(createLoadingContent(localize('shared.loading')));
	const panel = contextElement('ut-context-panel');
	panel.append(numbers, texts);

	const modal = new ClaudeModal(localize('context.title'), panel);
	modal.modal.classList.add('ut-context-modal');
	modal.addCancel(localize('shared.close'));
	modal.show();

	const failed = (what) => (error) => {
		Log('error', `Context panel of ${conversationId}, ${what}:`, error);
		return null;
	};
	const reading = (log ? log.compaction(compactedAt) : readTreeCompaction(conversationId, orgId)).catch(failed('compaction'));

	if (log) {
		history.append(contextElement(CLAUDE_CLASSES.LABEL, localize('context.over_time')), createLoadingContent(localize('shared.loading')));
		log.history().catch(failed('history')).then((points) => {
			if (!points || points.length < 2) history.remove();
			else history.lastChild.replaceWith(createHistoryChart(points, compactedAt));
		});
	}
	const compaction = await reading;
	if (compaction) facts.replaceWith(createCompactionFacts(compaction));
	texts.replaceChildren(createCompactionTexts(compaction));
}
