/* The "Current Context" panel, opened from the length: the numbers on one side (space used and what it's
   made of, its history), what replaced the older messages of a compacted chat on the
   other (the summary, then the oldest message kept word for word, in the order Claude has them).

   The texts are chat content, so they're fetched here, by the page's own content script, rather than
   through the background, and only ever shown: never stored, never logged. */
'use strict';

const CONTEXT_LOG_PAGE = 100;	// events per page when looking for the oldest kept message
const CONTEXT_LOG_MAX_PAGES = 10;	// how far back from the compaction to look for it
const CONTEXT_HISTORY_SAMPLES = 48;	// places along the log the history chart is read at
const CONTEXT_HISTORY_REPLIES = 4;	// replies read at each: asked for just one, the log gives up after ~5 events of other types
const CONTEXT_TOP_CONNECTORS = 5;	// connectors listed by name, the rest summed up
// The event types in a session's log. It can only be asked to leave types out, not for a single one.
const CONTEXT_LOG_TYPES = ['user', 'assistant', 'system', 'stream_event', 'control_request', 'control_response', 'result', 'rate_limit_event', 'autocompact_state'];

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

// The context a reply's request was sent with, in tokens: 0 for an event without one, or a subagent's (its
// context isn't the chat's).
function requestTokens(event) {
	const usage = event?.payload.message?.usage;
	if (!usage || event.payload.parent_tool_use_id) return 0;
	return (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
}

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

	// Newest first, starting right before sequence number `before`, of one type of event or all. Or, with
	// `oldestFirst`, from the log's start.
	async read(limit, before = null, type = null, oldestFirst = false) {
		const query = new URLSearchParams({ limit, sort_order: oldestFirst ? 'asc' : 'desc' });
		if (before) query.set('cursor', before);
		if (type) for (const other of CONTEXT_LOG_TYPES) if (other !== type) query.append('exclude_types', other);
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
			tokensAfter: await this.firstRequestAfter(eventSeq(boundary)),
			manual: trigger === 'manual',
			summary: summary ? sessionEventTexts(summary.payload).join('\n\n') : null, // as Claude sees it, intro and closing note included
			oldestKept: await this.oldestKept(new Set(preserved?.all_uuids), eventSeq(boundary)),
		};
	}

	// The size of the first request sent after event `seq`, or null if there's none (yet).
	async firstRequestAfter(seq) {
		const replies = await this.read(CONTEXT_LOG_PAGE, seq + CONTEXT_LOG_PAGE, 'assistant');
		return requestTokens(replies.findLast(event => eventSeq(event) > seq && requestTokens(event) > 0)) || null;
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

	// What the context is made of, from Claude Code's latest get_context_usage answer, as named parts in
	// tokens. Of its per-message figures only the texts are used: it sizes images by the length of their
	// base64, ~15x too much, so tool results can come out larger than the whole context (2026-12-31).
	async details() {
		const answer = (await this.read(10, null, 'control_response'))
			.map(event => event.payload.response?.response).find(response => Number.isFinite(response?.totalTokens));
		if (!answer) return null;
		const category = name => answer.categories?.find(part => part.name === name && part.kind === 'used')?.tokens ?? 0;
		const connectors = new Map();
		for (const tool of answer.mcpTools ?? []) {
			if (tool.isLoaded) connectors.set(tool.serverName, (connectors.get(tool.serverName) ?? 0) + tool.tokens);
		}
		return {
			user: answer.messageBreakdown?.userMessageTokens ?? 0,
			claude: answer.messageBreakdown?.assistantMessageTokens ?? 0,
			connectors: [...connectors].map(([name, tokens]) => ({ name: name.replaceAll('_', ' '), tokens })).sort((a, b) => b.tokens - a.tokens),
			connectorInstructions: category('MCP server instructions'),
			skills: category('Skills'),
			builtInTools: category('System tools'),
		};
	}

	// The context's size over time, as [{ time, tokens }]: the log's first replies, then some at places
	// spread evenly along it.
	async history() {
		const newest = await this.newest();
		const count = Math.min(CONTEXT_HISTORY_SAMPLES, newest);
		const samples = await Promise.all([
			this.read(CONTEXT_HISTORY_REPLIES, null, 'assistant', true),
			...Array.from({ length: count }, (_, i) =>
				this.read(CONTEXT_HISTORY_REPLIES, Math.round(newest * (i + 1) / count) + 1, 'assistant').catch(() => [])),
		]);
		const points = new Map(); // by sequence number: neighboring samples can find the same replies
		for (const event of samples.flat()) {
			const tokens = requestTokens(event);
			if (tokens > 0) points.set(eventSeq(event), { time: Date.parse(event.created_at), tokens });
		}
		return [...points.values()].sort((a, b) => a.time - b.time);
	}
}

const readTree = (conversationId, orgId) =>
	fetchPageJson(`https://claude.ai/api/organizations/${orgId}/chat_conversations/${conversationId}?tree=true&rendering_mode=messages`);

// The current branch's messages, first to last.
function treeBranch(tree) {
	const messages = new Map(tree.chat_messages.map(message => [message.uuid, message]));
	const branch = [];
	for (let message = messages.get(tree.current_leaf_message_uuid); message; message = messages.get(message.parent_message_uuid)) branch.push(message);
	return branch.reverse();
}

// Places a time of the session's log on the current branch, as { index, exact }: the log runs through every
// retry and abandoned branch, the chart only through this one. The turn running at that time is the last
// message sent before it. `index` is that of the message it answers; `exact` is false if the turn itself
// belongs to another branch, then `index` is where that one split off.
function branchLocator(tree) {
	const branchIndex = new Map(treeBranch(tree).map((message, index) => [message.uuid, index]));
	const parents = new Map(tree.chat_messages.map(message => [message.uuid, message.parent_message_uuid]));
	const sent = tree.chat_messages.filter(message => message.sender === 'human')
		.map(message => ({ time: Date.parse(message.created_at), uuid: message.uuid })).sort((a, b) => a.time - b.time);
	return (time) => {
		const turn = sent.findLast(message => message.time <= time) ?? sent[0];
		if (!turn) return null;
		if (branchIndex.has(turn.uuid)) return { index: branchIndex.get(turn.uuid), exact: true };
		// A message since edited or sent again sits in the same spot as its replacement.
		let uuid = parents.get(turn.uuid);
		if (branchIndex.has(uuid)) return { index: branchIndex.get(uuid) + 1, exact: true };
		while (uuid && !branchIndex.has(uuid)) uuid = parents.get(uuid);
		return { index: branchIndex.get(uuid) ?? 0, exact: false };
	};
}

// Where the current branch was compacted, as positions between its messages. From claude.ai's markers, each
// kind of which lands elsewhere: an empty reply after the one the compaction ran before, or right after a
// typed /compact; before claude.ai's merge, a summary on the last message it replaced.
function branchCompactions(tree) {
	const branch = treeBranch(tree);
	const isEmptyReply = message => message.sender === 'assistant' && !(message.content ?? []).length;
	return branch.flatMap((message, index) => {
		const parent = branch[index - 1];
		if (message.compaction_summary?.length) return [index - 0.5];
		if (!parent || !isEmptyReply(message)) return [];
		if (parent.sender === 'assistant') return [index - 1.5];
		return /^\s*\/compact\b/.test(parent.content?.[0]?.text ?? '') ? [index - 0.5] : [];
	});
}

// The history before the chat moved to a workspace, whose log starts only then: estimated from the
// messages' lengths, scaled so that it meets the first size measured there (`first`). `fixed` is the
// context's prompt and tools. Empty if the chat has no such part.
function estimateEarlierHistory(tree, first, fixed) {
	const earlier = treeBranch(tree).filter(message => Date.parse(message.created_at) < first.time);
	const lengthOf = blocks => (blocks ?? []).reduce((sum, block) => sum + (block.text?.length ?? 0), 0);
	let characters = 0;
	const sizes = earlier.map((message) => {
		characters += lengthOf(message.content) + (message.attachments ?? []).reduce((sum, file) => sum + (file.extracted_content?.length ?? 0), 0);
		if (message.compaction_summary?.length) characters = lengthOf(message.compaction_summary); // all it had was replaced
		return { time: Date.parse(message.created_at), characters };
	});
	// The turn that started the log is the measurement's own: not worth a line of its own.
	if (sizes.length < 4 || !(characters > 0 && first.tokens > fixed)) return [];
	return sizes.map((size, index) => ({ index, time: size.time, tokens: Math.round(fixed + size.characters / characters * (first.tokens - fixed)), estimated: true }));
}

// A compaction from before claude.ai's merge: the message tree carries its summary, on the last message
// it replaced.
function treeCompaction(tree) {
	const textOf = blocks => (blocks ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n\n').trim();
	const branch = treeBranch(tree);
	const index = branch.findLastIndex(message => message.compaction_summary?.length);
	if (index < 0) return null;
	const next = branch[index + 1];
	return {
		at: branch[index].updated_at ?? null,
		tokensBefore: null,
		tokensAfter: null,
		manual: false,
		summary: textOf(branch[index].compaction_summary),
		oldestKept: next ? { text: textOf(next.content), fromUser: next.sender === 'human' } : null,
	};
}

// ========== NUMBERS ==========

function contextElement(className, text = '') {
	const element = document.createElement('div');
	element.className = className;
	element.textContent = text;
	return element;
}

const contextPercent = share => {
	const percent = new Intl.NumberFormat(currentLocale(), { style: 'percent' });
	return share > 0 && share < 0.005 ? `<${percent.format(0.01)}` : percent.format(share);
};

// Name and number rows: a part's details.
function createContextRows(rows) {
	const list = contextElement('ut-context-rows');
	for (const [name, value] of rows) list.append(contextElement('text-text-400', name), contextElement('ut-context-number text-text-200', value));
	return list;
}

// Space used, and what it's made of: three parts, each opening into its details once `details` (see
// SessionLog.details) has loaded. The rows carry every number, so the bar needs no labels.
function createSpaceUsed(conversationData, details) {
	const section = contextElement('ut-context-section');
	const { window, compactAt } = conversationData.getContextWindow(null) ?? {};

	const total = contextElement('ut-context-total');
	const figure = document.createElement('span');
	figure.className = 'ut-context-figure text-text-100';
	figure.textContent = fmtNum(conversationData.length);
	const outOf = document.createElement('span');
	outOf.className = 'text-text-400';
	outOf.textContent = window
		? localize('context.of_window', { window: fmtCompactNum(window), share: contextPercent(conversationData.length / window) })
		: localize('common.unit_tokens');
	total.append(figure, outOf);
	section.append(contextElement(CLAUDE_CLASSES.LABEL, localize('context.space_used')), total);

	const breakdown = conversationData.sessionContext?.breakdown;
	if (!breakdown || !window) return section;

	const bar = contextElement('ut-context-bar');
	bar.setAttribute('aria-hidden', 'true'); // the rows say the same
	section.appendChild(bar);
	for (const key of ['messages', 'connectors', 'instructions']) {
		const tokens = breakdown[key];
		if (tokens > 0) {
			const segment = contextElement(`ut-context-segment ut-context-${key}`);
			segment.style.width = `${tokens / window * 100}%`;
			bar.appendChild(segment);
		}
		const part = document.createElement('details');
		part.className = 'ut-context-part';
		const row = document.createElement('summary');
		row.append(
			contextElement(`ut-context-swatch ut-context-${key}`),
			contextElement('text-text-200', localize(`context.part_${key}`)),
			contextElement('ut-context-number text-text-100', fmtNum(tokens)),
			contextElement('ut-context-number text-text-400', contextPercent(tokens / window)));
		part.appendChild(row);
		section.appendChild(part);
		details.then((loaded) => {
			const rows = loaded ? contextPartRows(key, tokens, loaded) : [];
			// Claude Code measures the pieces and the parts separately: pieces larger than their part (seen in
			// a chat of two short messages) say nothing, so they're not shown.
			if (!rows.length || rows.some(([, size]) => size < 0)) return;
			part.appendChild(createContextRows(rows.filter(([, size]) => size > 0).map(([name, size]) => [name, fmtNum(size)])));
			part.classList.add('ut-loaded');
			part.open = key === 'messages';
		});
	}
	if (compactAt) {
		const mark = contextElement('ut-context-compact-at');
		mark.style.insetInlineStart = `${compactAt / window * 100}%`;
		bar.appendChild(mark);
	}
	return section;
}

// What a part is made of, as [name, tokens]. Each has one row for whatever the others don't account for,
// so the rows always add up to the part.
function contextPartRows(key, tokens, details) {
	if (key === 'messages') {
		return [
			[localize('context.from_user'), details.user],
			[localize('context.from_claude'), details.claude],
			[localize('context.messages_rest'), tokens - details.user - details.claude],
		];
	}
	if (key === 'instructions') {
		return [
			[localize('context.built_in_tools'), details.builtInTools],
			[localize('context.system_prompt'), tokens - details.builtInTools],
		];
	}
	const top = details.connectors.slice(0, CONTEXT_TOP_CONNECTORS);
	const listed = top.reduce((sum, connector) => sum + connector.tokens, 0) + details.skills + details.connectorInstructions;
	return [
		...top.map(connector => [connector.name, connector.tokens]),
		[localize('context.other_connectors'), tokens - listed],
		[localize('context.connector_instructions'), details.connectorInstructions],
		[localize('context.skills'), details.skills],
	];
}

const svgElement = (name, attributes = {}, text = '') => {
	const element = document.createElementNS('http://www.w3.org/2000/svg', name);
	for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
	element.textContent = text;
	return element;
};

// The context's size over the conversation: one line (dashed where estimated), a dot where it was compacted
// (`compactions`, as positions between messages), a crosshair for the values. Spaced by the branch's
// messages (`index`) rather than by time: by time, the busy days of a chat left alone for a month would be
// squeezed into a corner. Always up to the whole context window, with the point where the chat gets
// compacted (null if unknown).
function createHistoryChart(points, compactions, { window, compactAt }) {
	const WIDTH = 320;
	const HEIGHT = 170;
	const plot = { left: 36, right: WIDTH - 8, top: 16, bottom: HEIGHT - 20 };
	const start = points[0].index;
	const span = Math.max(points.at(-1).index - start, 0.001);
	// Above the window only if the chat was larger once, under a model with a larger one.
	const ceiling = Math.max(window, ...points.map(point => point.tokens));
	const x = point => plot.left + (point.index - start) / span * (plot.right - plot.left);
	const y = tokens => plot.bottom - tokens / ceiling * (plot.bottom - plot.top);
	const last = points.at(-1);
	const sameDay = new Date(points[0].time).toDateString() === new Date(last.time).toDateString();
	const when = (time, options) => new Date(time).toLocaleString(currentLocale(), options);

	const chart = contextElement('ut-context-chart');
	const svg = svgElement('svg', { viewBox: `0 0 ${WIDTH} ${HEIGHT}`, role: 'img', 'aria-label': localize('context.over_time') });
	for (const tokens of [0, ceiling / 2, ceiling]) {
		svg.append(
			svgElement('line', { class: 'ut-context-grid', x1: plot.left, x2: plot.right, y1: y(tokens), y2: y(tokens) }),
			svgElement('text', { class: 'ut-context-axis', x: plot.left - 6, y: y(tokens) + 3.5, 'text-anchor': 'end' }, fmtCompactNum(tokens)));
	}
	const edge = sameDay ? { timeStyle: 'short' } : { month: 'short', day: 'numeric' };
	svg.append(
		svgElement('text', { class: 'ut-context-axis', x: plot.left, y: HEIGHT - 5 }, when(points[0].time, edge)),
		svgElement('text', { class: 'ut-context-axis', x: plot.right, y: HEIGHT - 5, 'text-anchor': 'end' }, when(last.time, edge)));

	const path = part => part.map((point, i) => `${i ? 'L' : 'M'}${x(point).toFixed(1)} ${y(point.tokens).toFixed(1)}`).join('');
	const measured = points.filter(point => !point.estimated);
	const estimated = points.slice(0, points.length - measured.length);
	svg.append(
		svgElement('path', { class: 'ut-context-area', d: `${path(points)}L${x(last)} ${plot.bottom}L${plot.left} ${plot.bottom}Z` }),
		svgElement('path', { class: 'ut-context-line', d: path(measured) }));
	if (estimated.length) {
		svg.append(
			svgElement('path', { class: 'ut-context-line ut-context-estimated', d: path([...estimated, measured[0]]) }),
			svgElement('text', { class: 'ut-context-axis', x: plot.left + 4, y: y(estimated[0].tokens) - 12 }, localize('context.estimated')));
	}

	if (compactAt) {
		svg.append(
			svgElement('line', { class: 'ut-context-limit', x1: plot.left, x2: plot.right, y1: y(compactAt), y2: y(compactAt) }),
			svgElement('text', { class: 'ut-context-axis', x: plot.left + 4, y: y(compactAt) - 4 }, localize('context.compacts_at', { tokens: fmtCompactNum(compactAt) })));
	}

	// On the last point before each, the top of the drop.
	const peaks = new Set(compactions.map(index => points.findLast(point => point.index <= index)).filter(Boolean));
	const dots = [...peaks].map(point => svgElement('circle', { class: 'ut-context-compaction', cx: x(point), cy: y(point.tokens), r: 4.5 }));

	const crosshair = svgElement('line', { class: 'ut-context-crosshair', y1: plot.top, y2: plot.bottom });
	const dot = svgElement('circle', { class: 'ut-context-dot', r: 4 });
	const readout = contextElement('ut-context-readout text-text-400');
	// Under the chart: the latest point, or the one pointed at.
	const show = (point, pointed) => {
		dot.setAttribute('cx', x(point));
		dot.setAttribute('cy', y(point.tokens));
		crosshair.setAttribute('x1', x(point));
		crosshair.setAttribute('x2', x(point));
		crosshair.style.display = pointed ? '' : 'none';
		readout.textContent = `${when(point.time, { dateStyle: 'medium', timeStyle: 'short' })}: ${point.estimated ? '~' : ''}${fmtNum(point.tokens)} ${localize('common.unit_tokens')}`;
	};
	svg.append(crosshair, dot, ...dots);
	show(last, false);
	const pointAt = (event) => {
		const box = svg.getBoundingClientRect();
		const at = (event.clientX - box.left) / box.width * WIDTH;
		show(points.reduce((best, point) => Math.abs(x(point) - at) < Math.abs(x(best) - at) ? point : best), true);
	};
	svg.addEventListener('pointermove', pointAt);
	svg.addEventListener('pointerdown', pointAt);
	svg.addEventListener('pointerleave', () => show(last, false));
	const footer = contextElement('ut-context-chart-footer');
	footer.appendChild(readout);
	if (dots.length) {
		const key = contextElement('ut-context-chart-key text-text-400');
		key.append(contextElement('ut-context-compaction-key'), localize('length.compacted'));
		footer.appendChild(key);
	}
	chart.append(svg, footer);
	return chart;
}

// ========== TEXTS ==========

// The summary, as Claude has it. Only its looks are touched: section titles stand out, tags step back.
function createSummaryText(text) {
	const body = contextElement('ut-context-summary text-text-200');
	for (const line of text.split('\n')) {
		const row = document.createElement('span');
		row.textContent = `${line}\n`;
		if (/^\d+\. .*:$/.test(line)) row.className = 'ut-context-title text-text-100';
		else if (/^<\/?[a-z-]+>/.test(line)) row.className = 'ut-context-tag';
		body.appendChild(row);
	}
	return body;
}

// The oldest kept message, looking like it does in the chat.
function createKeptText({ text, fromUser }) {
	const body = contextElement(fromUser ? 'ut-context-kept-user' : 'ut-context-kept-claude');
	body.appendChild(contextElement('text-text-100', text));
	return body;
}

// The summary and the oldest kept message as one card, in the order Claude has them. One is open (it
// scrolls), the other cut to its first lines. Clicking the cut one swaps them.
function createContextTexts(texts) {
	const container = contextElement('ut-context-texts');
	const items = texts.map(({ title, content }) => {
		const item = contextElement('ut-context-text');
		const heading = document.createElement('button');
		heading.type = 'button';
		heading.className = 'ut-context-heading text-text-300';
		const arrow = document.createElement('span');
		arrow.className = 'ut-context-arrow ut-chevron';
		heading.append(title, arrow);
		const body = contextElement('ut-context-body');
		body.appendChild(content);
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

// How far the messages shrank. `fixed` is the rest of the context (prompt, tools), which a compaction
// doesn't touch: left in, it would hide most of the difference. It's today's figure, hence rounded numbers.
function createShrinkage(before, after, fixed) {
	const from = before - fixed;
	const to = after - fixed;
	if (!(to > 0 && from > to)) return null;
	const section = contextElement('ut-context-shrinkage');
	const figures = contextElement('ut-context-total');
	const amount = document.createElement('span');
	amount.className = 'ut-context-figure text-text-100';
	amount.textContent = `${fmtCompactNum(from)} \u2192 ${fmtCompactNum(to)}`;
	const unit = document.createElement('span');
	unit.className = 'text-text-400';
	const change = new Intl.NumberFormat(currentLocale(), { style: 'percent' }).format(to / from - 1);
	unit.textContent = `${localize('context.tokens_of_messages')} (${change})`;
	figures.append(amount, unit);
	const bar = contextElement('ut-context-shrink-bar');
	const left = contextElement('ut-context-messages');
	left.style.width = `${to / from * 100}%`;
	bar.appendChild(left);
	section.append(figures, bar);
	return section;
}

function createLastCompaction(compaction, conversationData) {
	const heading = contextElement('ut-context-compaction-heading');
	heading.appendChild(contextElement(CLAUDE_CLASSES.LABEL, localize('context.last_compaction')));
	const parts = [heading];
	if (!compaction) return [...parts, contextElement('text-text-400', localize('context.failed'))];

	if (compaction.at) {
		const time = new Date(compaction.at).toLocaleString(currentLocale(), { dateStyle: 'medium', timeStyle: 'short' });
		heading.appendChild(contextElement(CLAUDE_CLASSES.TEXT_MUTED, localize(compaction.manual ? 'context.when_manual' : 'context.when_automatic', { time })));
	}
	const breakdown = conversationData.sessionContext?.breakdown;
	if (compaction.tokensBefore && breakdown) {
		const shrinkage = createShrinkage(compaction.tokensBefore, compaction.tokensAfter ?? conversationData.length, breakdown.connectors + breakdown.instructions);
		if (shrinkage) parts.push(shrinkage);
	}

	const texts = [];
	if (compaction.summary) texts.push({ title: localize('context.summary'), content: createSummaryText(compaction.summary) });
	if (compaction.oldestKept?.text) texts.push({ title: localize('context.kept'), content: createKeptText(compaction.oldestKept) });
	parts.push(texts.length ? createContextTexts(texts) : contextElement('text-text-400', localize('context.failed')));
	return parts;
}

// ========== PANEL ==========

// Whether there's more to show than the length itself: a session to read, or a summary in the tree.
function hasContextPanel(conversationData) {
	return !!(conversationData?.sessionContext?.sessionId || conversationData?.summaryInTree);
}

// The numbers the tracker already has show at once; the rest fills in as it loads. A chat that wasn't
// compacted has no texts, so its history takes their column.
function showContextPanel(conversationData) {
	const { conversationId, orgId, sessionContext } = conversationData;
	const compactedAt = sessionContext?.compactedAt;
	const hasTexts = !!(compactedAt || conversationData.summaryInTree);
	const log = sessionContext?.sessionId ? new SessionLog(sessionContext.sessionId, orgId) : null;
	const reading = (what, promise) => promise.catch((error) => {
		Log('error', `Context panel of ${conversationId}, ${what}:`, error);
		return undefined;
	});
	const loading = () => createLoadingContent(localize('shared.loading'));
	let treePromise = null; // read once, by whichever part needs it first
	const tree = () => treePromise ??= readTree(conversationId, orgId);

	const left = contextElement('ut-context-numbers');
	const right = contextElement(hasTexts ? 'ut-context-contents' : 'ut-context-numbers');
	const panel = contextElement(`ut-context-panel${hasTexts ? '' : ' ut-context-even'}`);
	panel.append(left, right);

	left.appendChild(createSpaceUsed(conversationData, log ? reading('details', log.details()) : Promise.resolve(null)));
	if (log) {
		const history = contextElement('ut-context-section');
		(hasTexts ? left : right).appendChild(history);
		history.append(contextElement(CLAUDE_CLASSES.LABEL, localize('context.over_time')), loading());
		reading('history', Promise.all([log.history(), tree()])).then(([points, messages] = []) => {
			const contextWindow = conversationData.getContextWindow(null);
			if (!points?.length || !contextWindow) return history.remove();
			const locate = branchLocator(messages);
			const byIndex = new Map(); // one point per spot: its latest try
			for (const point of points) {
				const spot = locate(point.time);
				if (spot?.exact) byIndex.set(spot.index, { ...point, index: spot.index });
			}
			// The samples stop at some earlier reply: end on the present.
			const end = treeBranch(messages).length;
			byIndex.set(end, { index: end, time: conversationData.lastMessageTimestamp, tokens: conversationData.length });
			const { breakdown } = sessionContext;
			const earlier = estimateEarlierHistory(messages, points[0], breakdown ? breakdown.connectors + breakdown.instructions : 0);
			const measured = [...byIndex.values()].filter(point => !(point.index < earlier.length)).sort((a, b) => a.index - b.index);
			const line = [...earlier, ...measured];
			if (line.length < 2) return history.remove();
			const compactions = branchCompactions(messages);
			// The last one's marker can be on another branch (see CLAUDE.md, Compaction).
			const latest = compactedAt ? locate(Date.parse(compactedAt)).index + 0.5 : null;
			if (latest !== null && !compactions.some(index => Math.abs(index - latest) <= 1)) compactions.push(latest);
			history.lastChild.replaceWith(createHistoryChart(line, compactions, contextWindow));
		});
	}
	if (hasTexts) {
		right.appendChild(loading());
		reading('compaction', compactedAt ? log.compaction(compactedAt) : tree().then(treeCompaction)).then((compaction) => {
			right.replaceChildren(...createLastCompaction(compaction, conversationData));
		});
	}

	const modal = new ClaudeModal(localize('context.title'), panel);
	modal.modal.classList.add('ut-context-modal');
	modal.modal.classList.toggle('ut-context-narrow', !hasTexts);
	modal.addCancel(localize('shared.close'));
	modal.show();
}
