/* The "Current Context" panel, opened from the length: the numbers on one side (space used and what it's
   made of, its history), what replaced the older messages of a compacted chat on the other (the summary,
   then the oldest message kept word for word, in the order Claude has them).

   The texts are chat content, so they're fetched here, by the page's own content script, rather than
   through the background, and only ever shown: never stored, never logged. */
'use strict';

const CONTEXT_LOG_PAGE = 100;	// events per page, when reading a stretch of the log
const CONTEXT_REPLY_PAGES = 5;	// how far after a compaction to look for the next reply
const CONTEXT_KEPT_PAGES = 3;	// pages read at once when looking for the oldest kept message
const CONTEXT_KEPT_ROUNDS = 4;	// and how many times, back from the compaction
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

// The texts of a message's content: a string, or blocks, of which tool calls and results have none.
function blockTexts(content) {
	return typeof content === 'string' ? [content] : (content ?? []).filter(block => block.type === 'text').map(block => block.text);
}

// A workspace chat's Claude Code session, through its event log. The log is in time order and can be read
// from any sequence number, so nothing here pages through all of it (13,000 events in a long chat).
class SessionLog {
	constructor(sessionId, orgId) {
		Object.assign(this, sessionEventsRequest(sessionId, orgId));
	}

	// Newest first, starting right before sequence number `before`, of one `type` of event or all. Or, with
	// `oldestFirst`, from the log's start.
	async read(limit, { before, type, oldestFirst } = {}) {
		const query = new URLSearchParams({ limit, sort_order: oldestFirst ? 'asc' : 'desc' });
		if (before) query.set('cursor', before);
		if (type) for (const other of CONTEXT_LOG_TYPES) if (other !== type) query.append('exclude_types', other);
		return (await fetchPageJson(`${this.url}?${query}`, this.headers)).data ?? [];
	}

	// The `count` pages of events right before `before`, newest first.
	async readPages(count, before) {
		const starts = Array.from({ length: count }, (_, i) => before - i * CONTEXT_LOG_PAGE).filter(start => start > 1);
		return (await Promise.all(starts.map(start => this.read(CONTEXT_LOG_PAGE, { before: start })))).flat();
	}

	// Replies picked along the whole log, oldest first: its first ones, then some at places spread evenly.
	// Read once. A place that can't be read is left out.
	samples() {
		return this.samplesPromise ??= (async () => {
			const [last] = await this.read(1);
			const newest = last ? eventSeq(last) : 0;
			const count = Math.min(CONTEXT_HISTORY_SAMPLES, newest);
			const places = [{ oldestFirst: true }, ...Array.from({ length: count }, (_, i) => ({ before: Math.round(newest * (i + 1) / count) + 1 }))];
			const read = await Promise.all(places.map(place => this.read(CONTEXT_HISTORY_REPLIES, { ...place, type: 'assistant' }).catch(() => [])));
			const events = new Map(read.flat().map(event => [eventSeq(event), event])); // neighbors can find the same ones
			return { newest, events: [...events.values()].sort((a, b) => eventSeq(a) - eventSeq(b)) };
		})();
	}

	// The context's size over time, as [{ time, tokens }].
	async history() {
		return (await this.samples()).events
			.map(event => ({ time: Date.parse(event.created_at), tokens: requestTokens(event) }))
			.filter(point => point.tokens > 0);
	}

	// The compaction made at `at` (the session's own time for it), or null.
	async compaction(at) {
		const target = Date.parse(at);
		const isBefore = event => Date.parse(event.created_at) < target;
		// Somewhere between two of the samples; if those are far apart, halved until it's a few pages.
		const { newest, events: samples } = await this.samples();
		let low = eventSeq(samples.findLast(isBefore) ?? { sequence_num: 0 });
		let high = eventSeq(samples.find(event => !isBefore(event)) ?? { sequence_num: newest });
		while (high - low > 3 * CONTEXT_LOG_PAGE) {
			const middle = (low + high) >> 1;
			const [event] = await this.read(1, { before: middle + 1 });
			if (event && !isBefore(event)) high = middle;
			else low = middle;
		}
		// A little further: the summary comes after the compaction.
		const end = high + 20;
		const events = await this.readPages(Math.ceil((end - low) / CONTEXT_LOG_PAGE), end);
		const boundary = events.findLast(event => event.payload.subtype === 'compact_boundary' && !isBefore(event));
		if (!boundary) return null;

		const { pre_tokens: tokensBefore, trigger, preserved_messages: preserved } = boundary.payload.compact_metadata ?? {};
		const anchor = preserved?.anchor_uuid; // missing if nothing was kept, and some events have no uuid either
		const summary = (anchor && events.find(event => event.payload.uuid === anchor))
			?? events.findLast(event => eventSeq(event) > eventSeq(boundary) && event.payload.isSynthetic);
		const [tokensAfter, oldestKept] = await Promise.all([
			this.firstRequestAfter(eventSeq(boundary)),
			this.oldestKept(new Set(preserved?.all_uuids), events.filter(event => eventSeq(event) < eventSeq(boundary)), eventSeq(boundary)),
		]);
		return {
			at,
			tokensBefore,
			tokensAfter,
			manual: trigger === 'manual',
			summary: summary && blockTexts(summary.payload.message?.content).join('\n\n'), // as Claude sees it, intro and closing note included
			oldestKept,
		};
	}

	// The size of the first request sent after event `seq`: null if there's none yet, undefined if it isn't
	// found nearby.
	async firstRequestAfter(seq) {
		const { newest } = await this.samples();
		for (let start = seq; start < seq + CONTEXT_REPLY_PAGES * CONTEXT_LOG_PAGE; start += CONTEXT_LOG_PAGE) {
			if (start >= newest) return null;
			const replies = await this.read(CONTEXT_LOG_PAGE, { before: start + CONTEXT_LOG_PAGE + 1, type: 'assistant' });
			const first = replies.findLast(event => eventSeq(event) > seq && requestTokens(event) > 0);
			if (first) return requestTokens(first);
		}
		return undefined;
	}

	// The oldest message a compaction (event `boundary`) kept that has text to show, the others being tool
	// calls and results. `ids` are the kept events', `events` what's already been read before it.
	async oldestKept(ids, events, boundary) {
		let oldest = null;
		for (let round = 0; ; round++) {
			for (const event of events) {
				if (!ids.delete(event.payload.uuid)) continue;
				// Without the reminders claude.ai sends along with a message, each its own block.
				const text = blockTexts(event.payload.message?.content).filter(block => !block.startsWith('<system-reminder>')).join('\n\n').trim();
				if (text) oldest = { text, fromUser: event.payload.type === 'user' };
			}
			if (!ids.size || round === CONTEXT_KEPT_ROUNDS) return oldest;
			boundary = events.length ? eventSeq(events.at(-1)) : boundary;
			events = await this.readPages(CONTEXT_KEPT_PAGES, boundary);
			if (!events.length) return oldest;
		}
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

// Places a time of the session's log on the current branch, as { index, turn }: the log runs through every
// retry and abandoned branch, the chart only through this one. The turn running at that time is the last
// message sent before it. `index` is where in the branch that message is. `turn` says which it is:
//   'own'      the branch's own message
//   'version'  another version of it, since edited or sent again: `index` is that of the branch's
//   'other'    on another branch altogether: `index` is that of the last message they share
function branchLocator(tree, branch) {
	const branchIndex = new Map(branch.map((message, index) => [message.uuid, index]));
	const parents = new Map(tree.chat_messages.map(message => [message.uuid, message.parent_message_uuid]));
	const sent = tree.chat_messages.filter(message => message.sender === 'human')
		.map(message => ({ time: Date.parse(message.created_at), uuid: message.uuid })).sort((a, b) => a.time - b.time);
	return (time) => {
		const message = sent.findLast(candidate => candidate.time <= time) ?? sent[0];
		if (branchIndex.has(message?.uuid)) return { index: branchIndex.get(message.uuid), turn: 'own' };
		let uuid = parents.get(message?.uuid);
		if (branchIndex.has(uuid)) return { index: branchIndex.get(uuid) + 1, turn: 'version' };
		while (uuid && !branchIndex.has(uuid)) uuid = parents.get(uuid);
		return { index: branchIndex.get(uuid) ?? 0, turn: 'other' };
	};
}

// Where the branch was compacted, as positions between its messages: before the message whose turn it
// opened. Each kind of marker lands elsewhere.
function branchCompactions(branch) {
	const offsets = { summary: -0.5, divider: -2.5, command: -1.5 };
	return branch.flatMap((message, index) => {
		const marker = compactionMarker(message, branch[index - 1]);
		return marker ? [index + offsets[marker]] : [];
	});
}

// The history before the chat moved to a workspace, whose log starts only then: estimated from the
// messages' lengths, scaled so that it meets the first size measured there (`first`). `fixed` is the
// context's prompt and tools. Empty if the chat has no such part.
function estimateEarlierHistory(branch, first, fixed) {
	const lengthOf = texts => texts.reduce((sum, text) => sum + (text?.length ?? 0), 0);
	let characters = 0;
	const sizes = branch.filter(message => Date.parse(message.created_at) < first.time).map((message, index) => {
		characters += lengthOf(blockTexts(message.content)) + lengthOf((message.attachments ?? []).map(file => file.extracted_content));
		if (message.compaction_summary?.length) characters = lengthOf(blockTexts(message.compaction_summary)); // all it had was replaced
		return { index, time: Date.parse(message.created_at), characters };
	});
	// The turn that started the log is the measurement's own: not worth a line of its own.
	if (sizes.length < 4 || !(characters > 0 && first.tokens > fixed)) return [];
	return sizes.map(({ index, time, characters: soFar }) =>
		({ index, time, tokens: Math.round(fixed + soFar / characters * (first.tokens - fixed)), estimated: true }));
}

// What the history chart draws, from the sizes measured along the session's log: { points, compactions },
// both placed by the branch's messages. Null if there's too little for a line.
function branchHistory(measured, tree, conversationData) {
	if (!measured.length) return null;
	const branch = treeBranch(tree);
	const locate = branchLocator(tree, branch);
	const earlier = estimateEarlierHistory(branch, measured[0], conversationData.systemPromptTokens);
	const byIndex = new Map(earlier.map(point => [point.index, point]));
	// One point per spot: its latest try, of another version of the message only if there's none of its own.
	for (const point of measured) {
		const { index, turn } = locate(point.time);
		if (turn === 'other' || index < earlier.length) continue;
		if (turn === 'version' && byIndex.get(index)?.turn === 'own') continue;
		byIndex.set(index, { ...point, index, turn });
	}
	// The samples stop at some earlier reply: end on the present.
	byIndex.set(branch.length, { index: branch.length, time: conversationData.lastMessageTimestamp, tokens: conversationData.length });
	if (byIndex.size < 2) return null;

	const compactions = branchCompactions(branch);
	const { compactedAt } = conversationData.sessionContext;
	if (compactedAt) {
		// The last one's marker can be on another branch (see CLAUDE.md, Compaction).
		const { index, turn } = locate(Date.parse(compactedAt));
		const latest = turn === 'other' ? index + 0.5 : index - 0.5;
		if (!compactions.some(position => Math.abs(position - latest) <= 1)) compactions.push(latest);
	}
	return { points: [...byIndex.values()].sort((a, b) => a.index - b.index), compactions };
}

// A compaction from before claude.ai's merge, as SessionLog.compaction gives it, or null. The tree doesn't
// say what size the context was.
function treeCompaction(tree) {
	const branch = treeBranch(tree);
	const index = branch.findLastIndex(message => message.compaction_summary?.length);
	if (index < 0) return null;
	const next = branch[index + 1];
	return {
		at: branch[index].updated_at,
		summary: blockTexts(branch[index].compaction_summary).join('\n\n'),
		oldestKept: next && { text: blockTexts(next.content).join('\n\n').trim(), fromUser: next.sender === 'human' },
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

const contextTime = (time, options = { dateStyle: 'medium', timeStyle: 'short' }) => new Date(time).toLocaleString(currentLocale(), options);

// A large figure, with what it is beside it.
function createContextFigure(figure, unit) {
	const element = contextElement('ut-context-total');
	element.append(contextElement('ut-context-figure text-text-100', figure), contextElement('text-text-400', unit));
	return element;
}

// Name and number rows: a part's details.
function createContextRows(rows) {
	const list = contextElement('ut-context-rows');
	for (const [name, value] of rows) list.append(contextElement('text-text-400', name), contextElement('ut-context-number text-text-200', value));
	return list;
}

// Whether the length is the tracker's own count: the chat has no session to ask, or it didn't answer.
const isContextEstimated = conversationData => !conversationData.sessionContext;

// The length, marked as approximate if it's an estimate.
const contextSize = conversationData => `${isContextEstimated(conversationData) ? '~' : ''}${fmtNum(conversationData.length)}`;

// What an estimate can tell apart: the messages, and the prompt and tools before them. No finer than that.
function estimatedBreakdown({ length, systemPromptTokens }) {
	if (!(systemPromptTokens > 0 && length >= systemPromptTokens)) return null;
	return { messages: length - systemPromptTokens, instructions: systemPromptTokens };
}

// Space used, and what it's made of: three parts, each opening into its details. The rows carry every
// number, so the bar needs no labels.
function createSpaceUsed(conversationData, contextWindow) {
	const section = contextElement('');
	const { window, compactAt } = contextWindow ?? {};
	section.append(
		contextElement(CLAUDE_CLASSES.LABEL, localize('context.space_used')),
		createContextFigure(contextSize(conversationData), window
			? localize('context.of_window', { window: fmtCompactNum(window), share: contextPercent(conversationData.length / window) })
			: localize('common.unit_tokens')));

	if (isContextEstimated(conversationData)) section.appendChild(contextElement('ut-context-note text-text-400', localize('context.estimate_note')));
	const breakdown = conversationData.sessionContext?.breakdown ?? estimatedBreakdown(conversationData);
	if (!breakdown || !window) return section;

	const bar = contextElement('ut-context-bar');
	bar.setAttribute('aria-hidden', 'true'); // the rows say the same
	section.appendChild(bar);
	for (const key of ['messages', 'connectors', 'instructions']) {
		const tokens = breakdown[key];
		if (tokens === undefined) continue; // not in an estimate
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
		if (!breakdown.details) continue;
		const rows = contextPartRows(key, tokens, breakdown.details);
		// Claude Code measures the pieces and the parts separately: pieces larger than their part (seen in a
		// chat of two short messages) say nothing, so they're not shown.
		if (rows.some(([, size]) => size < 0)) continue;
		part.appendChild(createContextRows(rows.filter(([, size]) => size > 0).map(([name, size]) => [name, fmtNum(size)])));
		row.classList.add('ut-chevron');
		part.open = key === 'messages';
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

	const chart = contextElement('ut-context-chart');
	const svg = svgElement('svg', { viewBox: `0 0 ${WIDTH} ${HEIGHT}`, role: 'img', 'aria-label': localize('context.over_time') });
	for (const tokens of [0, ceiling / 2, ceiling]) {
		svg.append(
			svgElement('line', { class: 'ut-context-grid', x1: plot.left, x2: plot.right, y1: y(tokens), y2: y(tokens) }),
			svgElement('text', { class: 'ut-context-axis', x: plot.left - 6, y: y(tokens) + 3.5, 'text-anchor': 'end' }, fmtCompactNum(tokens)));
	}
	const edge = sameDay ? { timeStyle: 'short' } : { month: 'short', day: 'numeric' };
	svg.append(
		svgElement('text', { class: 'ut-context-axis', x: plot.left, y: HEIGHT - 5 }, contextTime(points[0].time, edge)),
		svgElement('text', { class: 'ut-context-axis', x: plot.right, y: HEIGHT - 5, 'text-anchor': 'end' }, contextTime(last.time, edge)));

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
		readout.textContent = `${contextTime(point.time)}: ${point.estimated ? '~' : ''}${fmtNum(point.tokens)} ${localize('common.unit_tokens')}`;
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
		heading.className = 'ut-context-heading ut-chevron text-text-300';
		heading.textContent = title;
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
	if (!(to > 0 && from > to)) return [];
	const bar = contextElement('ut-context-shrink-bar');
	const left = contextElement('ut-context-messages');
	left.style.width = `${to / from * 100}%`;
	bar.appendChild(left);
	return [
		createContextFigure(`${fmtCompactNum(from)} \u2192 ${fmtCompactNum(to)}`, `${localize('context.tokens_of_messages')} (${contextPercent(to / from - 1)})`),
		bar,
	];
}

function createLastCompaction(compaction, conversationData) {
	const heading = contextElement('ut-context-compaction-heading');
	heading.appendChild(contextElement(CLAUDE_CLASSES.LABEL, localize('context.last_compaction')));
	const parts = [heading];
	if (!compaction) return [...parts, contextElement('text-text-400', localize('context.failed'))];

	if (compaction.at) {
		const time = contextTime(compaction.at);
		heading.appendChild(contextElement(CLAUDE_CLASSES.TEXT_MUTED, localize(compaction.manual ? 'context.when_manual' : 'context.when_automatic', { time })));
	}
	const { tokensBefore, tokensAfter } = compaction;
	if (tokensBefore && tokensAfter !== undefined) {
		const shrinkage = contextElement('');
		shrinkage.append(...createShrinkage(tokensBefore, tokensAfter ?? conversationData.length, conversationData.systemPromptTokens));
		if (shrinkage.children.length) parts.push(shrinkage);
	}

	const texts = [];
	if (compaction.summary) texts.push({ title: localize('context.summary'), content: createSummaryText(compaction.summary) });
	if (compaction.oldestKept?.text) texts.push({ title: localize('context.kept'), content: createKeptText(compaction.oldestKept) });
	parts.push(texts.length ? createContextTexts(texts) : contextElement('text-text-400', localize('context.failed')));
	return parts;
}

// ========== PANEL ==========

// The numbers the tracker already has show at once; the rest fills in as it loads. A chat that wasn't
// compacted has no texts, so its history takes their column; one without a session has no history either,
// and only gets the (estimated) numbers. `contextWindow` is getContextWindow's.
function showContextPanel(conversationData, contextWindow) {
	const { conversationId, orgId, sessionContext } = conversationData;
	const compactedAt = sessionContext?.compactedAt;
	const hasTexts = !!(compactedAt || conversationData.summaryInTree);
	const log = sessionContext && new SessionLog(sessionContext.sessionId, orgId);
	const isSingle = !hasTexts && !log;
	const tree = isSingle ? null : readTree(conversationId, orgId); // just the numbers: nothing would read it
	const reading = (what, promise) => promise.catch((error) => { Log('error', `Context panel of ${conversationId}, ${what}:`, error); });
	const loading = () => createLoadingContent(localize('shared.loading'));

	const left = contextElement('ut-context-numbers');
	const right = contextElement(hasTexts ? 'ut-context-contents' : 'ut-context-numbers');
	const panel = contextElement('ut-context-panel');
	panel.append(left, ...(isSingle ? [] : [right]));

	left.appendChild(createSpaceUsed(conversationData, contextWindow));
	if (log && contextWindow) {
		const section = contextElement('');
		section.append(contextElement(CLAUDE_CLASSES.LABEL, localize('context.over_time')), loading());
		(hasTexts ? left : right).appendChild(section);
		reading('history', Promise.all([log.history(), tree]).then(([measured, messages]) => branchHistory(measured, messages, conversationData))).then((history) => {
			if (history) section.lastChild.replaceWith(createHistoryChart(history.points, history.compactions, contextWindow));
			else section.remove();
		});
	}
	if (hasTexts) {
		right.appendChild(loading());
		// A chat compacted before it moved to a workspace: its session reports that compaction too, but the log
		// starts after it, so only the tree has the summary.
		const inLog = compactedAt ? log.compaction(compactedAt) : Promise.resolve(null);
		reading('compaction', inLog.then(async found => found ?? treeCompaction(await tree))).then((compaction) => {
			right.replaceChildren(...createLastCompaction(compaction, conversationData));
		});
	}

	const modal = new ClaudeModal(localize('context.title'), panel);
	modal.modal.classList.add('ut-context-modal');
	modal.modal.classList.toggle('ut-context-narrow', !hasTexts && !isSingle);
	modal.modal.classList.toggle('ut-context-single', isSingle);
	modal.addCancel(localize('shared.close'));
	modal.show();
}
