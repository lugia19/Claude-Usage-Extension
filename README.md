# Claude Usage Tracker Extension

Track your Claude.ai token usage across conversations with this browser extension.

Also check out my other extension, [[Claude QoL](https://github.com/lugia19/Claude-QoL)] (includes summarizing, TTS, STT and way more).

## Overview

See how much of your Claude usage is left, and what each chat is costing you, right inside claude.ai.

![The conversation stats, session limit, weekly pace and context gauge on claude.ai](ui_screenshot.png)

## Installation

### Chrome
[![Chrome Web Store](https://img.shields.io/chrome-web-store/v/knemcdpkggnbhpoaaagmjiigenifejfo.svg)](https://chrome.google.com/webstore/detail/claude-usage-tracker/knemcdpkggnbhpoaaagmjiigenifejfo)

### Firefox
[![Mozilla Add-on](https://img.shields.io/amo/v/claude-usage-tracker.svg)](https://addons.mozilla.org/firefox/addon/claude-usage-tracker)

### Desktop Client

[MacOS/Windows installer](https://github.com/lugia19/Claude-WebExtension-Launcher/releases/latest)

## Features

### Usage limits
- Your session (5-hour) and weekly limits as bars in the sidebar, plus per-model weekly limits and extra usage if your plan has them. The numbers come from Claude itself.
- A marker on each bar shows how much of the period has passed, so you can tell if you're using it faster than an even pace.
- Under the message box: your current limit, when it resets, and whether you're on track to make it to the end of the week.
- Optional notification when your limit resets (turn it on in the settings).

### Every chat
- Length in tokens, and the maximum for the model you've picked.
- The estimated cost of your next message, and how long the chat stays cached (messages cost much less while it is).
- Whether Claude has compacted the chat, meaning it replaced older messages with a summary.

### Current context
A small gauge next to the model picker shows how full the context is. Click it to see:

- What's taking up the space: your messages, Claude's replies, connectors, skills and Claude's own instructions.
- How the context grew over the conversation, and where it will be compacted.
- If it was compacted: the summary Claude is now working from, and the first message it still has word for word.

Some older chats don't report their exact size. For those the gauge is an estimate, and the panel only shows the total and how much of it is messages (plus the summary, if there is one).

![The Current Context panel, on a chat that was compacted](ui_screenshot_context.png)

Most numbers have a tooltip explaining them.

## How accurate is it?

- Usage limits are Claude's own numbers.
- In chats where Claude runs code or works with files, the length is Claude's own count too.
- In other chats, the length is an estimate. It covers messages, files, project knowledge, your preferences and Claude's built-in instructions. It can be off when web search, memory or project search is involved, because their full contents aren't visible to the extension. When that's the case, it's marked with an asterisk.
- Costs are always estimates. Research mostly runs on Anthropic's side, so its cost can't be tracked.
- On the free plan, Claude reports less about your limits, so they may only show up after you send a message, or not at all.

Estimates use [gpt-tokenizer](https://github.com/niieani/gpt-tokenizer), adjusted for Claude.

## Privacy

There's no account, no analytics and no server. The extension only talks to claude.ai. For full details, see the [privacy policy](PRIVACY.md).

## Building from source

Shared code lives in the [claude-ext-common](https://github.com/lugia19/claude-ext-common) submodule, so clone with `git clone --recurse-submodules` (or run `git submodule update --init` in an existing clone). Then run build.bat on Windows or ./build.sh on Linux/macOS, which produce Chrome, Firefox and Electron zips in `web-ext-artifacts/`. Both scripts require node and web-ext to be installed.
