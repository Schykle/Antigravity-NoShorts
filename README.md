# NoShorts — Hide YouTube Shorts (Chrome Extension)

A lightweight Manifest V3 Chrome extension that disables and hides YouTube Shorts across `youtube.com`, `www.youtube.com`, and `m.youtube.com` with zero flash of unhidden content.

## Features

- **Hide Sidebar Shorts**: Removes Shorts navigation links from YouTube's expanded sidebar, collapsed mini-sidebar, and mobile bottom pivot bar.
- **Strip Main Feed & Shelves**: Removes Shorts shelves (`ytd-rich-shelf-renderer`, `ytd-reel-shelf-renderer`, `ytd-shelf-renderer`, `grid-shelf-view-model`, `reel-shelf-view-model`) and individual Shorts cards (`yt-lockup-view-model`, `ytm-shorts-lockup-view-model*`, `shorts-lockup-view-model*`, mobile `ytm-rich-item-renderer`) from Home, Subscriptions, Search, Watch sidebar, and Channel pages (including Channel Shorts tabs and desktop/mobile Shorts filter chips) — while preserving mixed shelves containing regular videos.
- **Clean Context Menus**: Scopes menu filtering strictly to popup/sheet/player menus so Shorts actions (e.g., *Create a Short*, *Remix into a Short*, *Show fewer Shorts*) are hidden without touching *Keyboard shortcuts*, user playlists (e.g., *Short Films*), or Search duration filters (e.g., *Short (< 4 minutes)*), and safely restores recycled Polymer/Lit nodes with their original ARIA state intact.
- **Redirect Shorts URLs**: Automatically redirects same-origin `/shorts/<11-char-id>` links (preserving query parameters and hashes) to `/watch?v=<id>`, and bare `/shorts` to `/`, across desktop and mobile SPA navigations.
- **Popup Controls & Live Stats**: Toggle the extension or each individual filter in real time with instant per-tab hidden element counters, full keyboard/switch accessibility, and `prefers-reduced-motion` support.

## Installation (Load Unpacked in Chrome)

1. Open Google Chrome (version 105+) and navigate to `chrome://extensions/`.
2. Enable **Developer mode** using the toggle in the top-right corner.
3. Click **Load unpacked**.
4. Select the cloned `Antigravity-NoShorts` repository folder.
5. Open or refresh `https://www.youtube.com/` — Shorts will be hidden immediately.

## Running Tests

Run the automated static, Manifest V3, and real headless Chromium integration test suite:

```bash
python3 tests/test_extension.py
```

## Project Structure

```text
Antigravity-NoShorts/
├── manifest.json             # Manifest V3 configuration (min Chrome 105, storage-only permission)
├── icons/                    # Extension icons (16, 32, 48, 128px)
├── src/
│   ├── styles.css            # document_start CSS rules for zero-FOUC hiding
│   ├── content.js            # Throttled MutationObserver, SPA navigation hooks, menu & URL handling
│   ├── popup.html            # Accessible extension popup markup
│   ├── popup.css             # Adaptive dark/light popup styling with reduced-motion support
│   └── popup.js              # Async MV3 storage sync and active-tab stats controller
├── tests/
│   └── test_extension.py     # MV3 static checks + real headless Chrome integration tests
└── README.md
```
