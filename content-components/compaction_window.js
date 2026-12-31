/* The window behind the "Compacted" label: what Claude still has of the conversation's older part.
   Top to bottom as in its context: the summary, then the oldest message kept word for word.

   The texts are chat content, so they're fetched here, by the page's own content script, rather than
   through the background, and only ever shown: never stored, never logged. */
'use strict';

const COMPACTION_LOG_PAGE = 100;	// events per page when looking for the oldest kept message
const COMPACTION_LOG_MAX_PAGES = 10;	// how far back from the compaction to look for it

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

// The text blocks of a session event's message. None for tool calls and results.
function sessionEventTexts(payload) {
	const content = payload.message?.content;
	return typeof content === 'string' ? [content] : (content ?? []).filter(block => block.type === 'text').map(block => block.text);
}

// A workspace chat's latest compaction, from its session's event log: null if it isn't found.
// `sessionId` and `at` (when it was compacted) come with the session's context answer.
async function readSessionCompaction(sessionId, at, orgId) {
	const headers = {
		'anthropic-version': '2023-06-01',
		'anthropic-beta': 'ccr-byoc-2025-07-29',
		'anthropic-client-feature': 'ccr',
		'x-organization-uuid': orgId,
	};
	// Newest first, starting right before sequence number `before`.
	const readEvents = async (limit, before = null) => (await fetchPageJson(
		`https://claude.ai/v1/code/sessions/${encodeURIComponent(sessionId)}/events?limit=${limit}&sort_order=desc${before ? `&cursor=${before}` : ''}`, headers)).data ?? [];
	const seq = event => Number(event.sequence_num);

	// The log is in time order and can be read from any point, so a binary search on the time finds the
	// compaction in ~11 one-event reads where paging through a long log would download megabytes.
	const [newest] = await readEvents(1);
	if (!newest) return null;
	const target = Date.parse(at);
	let low = 0;
	let high = seq(newest);
	while (high - low > 30) {
		const middle = (low + high) >> 1;
		const [event] = await readEvents(1, middle + 1);
		if (event && Date.parse(event.created_at) >= target) high = middle;
		else low = middle;
	}
	const around = await readEvents(COMPACTION_LOG_PAGE, high + 20);
	const boundary = around.find(event => event.payload.subtype === 'compact_boundary');
	if (!boundary) return null;

	const { pre_tokens: tokensBefore, trigger, preserved_messages: preserved } = boundary.payload.compact_metadata ?? {};
	const summaryEvent = around.find(event => event.payload.uuid === preserved?.anchor_uuid)
		?? around.findLast(event => seq(event) > seq(boundary) && event.payload.isSynthetic);

	// The oldest kept message with text to show (the others are tool calls and results).
	const keptIds = new Set(preserved?.all_uuids);
	let oldestKept = null;
	let left = keptIds.size;
	let before = seq(boundary);
	for (let page = 0; left > 0 && page < COMPACTION_LOG_MAX_PAGES; page++) {
		const events = await readEvents(COMPACTION_LOG_PAGE, before);
		if (!events.length) break;
		for (const event of events) {
			if (!keptIds.has(event.payload.uuid)) continue;
			left--;
			// Without the reminders claude.ai sends along with a message, each its own block.
			const text = sessionEventTexts(event.payload).filter(block => !block.startsWith('<system-reminder>')).join('\n\n').trim();
			if (text) oldestKept = { text, fromUser: event.payload.type === 'user' };
		}
		before = seq(events.at(-1));
	}

	return {
		at,
		tokensBefore: tokensBefore ?? null,
		manual: trigger === 'manual',
		summary: summaryEvent ? sessionEventTexts(summaryEvent.payload).join('\n\n') : null, // as Claude sees it, intro and closing note included
		oldestKept,
	};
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

// A titled text, cut to its first lines until clicked.
function createExpandableText(title, text) {
	const section = document.createElement('div');
	section.className = 'ut-compaction-section';

	const heading = document.createElement('div');
	heading.className = CLAUDE_CLASSES.LABEL;
	heading.textContent = title;

	const body = document.createElement('div');
	body.className = 'ut-compaction-text ut-clamped text-text-100';
	body.textContent = text;

	const toggle = document.createElement('button');
	toggle.type = 'button';
	toggle.className = 'ut-link text-sm text-text-400';
	const setExpanded = (expanded) => {
		body.classList.toggle('ut-clamped', !expanded);
		toggle.textContent = localize(expanded ? 'compaction.show_less' : 'compaction.show_all');
		toggle.setAttribute('aria-expanded', String(expanded));
	};
	setExpanded(false);
	toggle.addEventListener('click', () => setExpanded(body.classList.contains('ut-clamped')));
	// Only expands: once open, a click may be the end of a text selection.
	body.addEventListener('click', () => setExpanded(true));

	section.append(heading, body, toggle);
	// Short enough to be shown whole: nothing to expand. Measurable once it's on the page.
	requestAnimationFrame(() => { if (body.scrollHeight <= body.clientHeight + 1) toggle.remove(); });
	return section;
}

function renderCompaction(compaction) {
	const content = document.createElement('div');
	content.className = 'space-y-4';

	const facts = [];
	if (compaction.at) {
		const time = new Date(compaction.at).toLocaleString(currentLocale(), { dateStyle: 'medium', timeStyle: 'short' });
		facts.push(localize(compaction.manual ? 'compaction.when_manual' : 'compaction.when', { time }));
	}
	if (compaction.tokensBefore) facts.push(localize('compaction.size_before', { tokens: fmtNum(compaction.tokensBefore) }));
	const intro = document.createElement('div');
	intro.className = CLAUDE_CLASSES.TEXT_MUTED;
	intro.textContent = [...facts, localize('compaction.explanation')].join(' ');
	content.appendChild(intro);

	if (compaction.summary) content.appendChild(createExpandableText(localize('compaction.summary'), compaction.summary));
	if (compaction.oldestKept?.text) {
		content.appendChild(createExpandableText(
			localize(compaction.oldestKept.fromUser ? 'compaction.kept_from_user' : 'compaction.kept_from_claude'), compaction.oldestKept.text));
	}
	return content;
}

// Whether there's something to show for a compacted conversation: a merged-era compaction outside a
// readable session leaves no summary anywhere.
function hasCompactionDetails(conversationData) {
	return !!(conversationData?.compacted && (conversationData.sessionContext?.compactedAt || conversationData.summaryInTree));
}

async function showCompactionWindow(conversationData) {
	const modal = new ClaudeModal(localize('compaction.title'), createLoadingContent(localize('shared.loading')));
	modal.modal.classList.add('ut-compaction-window');
	modal.addCancel(localize('shared.close'));
	modal.show();

	let content;
	try {
		const { sessionId, compactedAt } = conversationData.sessionContext ?? {};
		const compaction = compactedAt
			? await readSessionCompaction(sessionId, compactedAt, conversationData.orgId)
			: await readTreeCompaction(conversationData.conversationId, conversationData.orgId);
		if (compaction) content = renderCompaction(compaction);
		else await Log('warn', 'No compaction found for', conversationData.conversationId);
	} catch (error) {
		await Log('error', 'Failed to read the compaction of', conversationData.conversationId, error);
	}
	if (!content) {
		content = document.createElement('div');
		content.textContent = localize('compaction.failed');
	}
	modal.setContent(content);
}
