# NoShorts — Hide YouTube Shorts (Chrome Extension)

A lightweight Manifest V3 Chrome extension that disables and hides YouTube Shorts across `youtube.com` and `m.youtube.com` with zero flash of unhidden content.

## Features

- **Hide Sidebar Shorts**: Removes Shorts navigation links from YouTube's expanded sidebar, collapsed mini-sidebar, and mobile bottom bar.
- **Strip Main Feed & Reels**: Removes Shorts reels/shelves (`ytd-rich-shelf-renderer`, `ytd-reel-shelf-renderer`, `grid-shelf-view-model`) and individual Shorts cards from the Home feed, Subscriptions, Search results, Watch sidebar, and Channel pages (including the Shorts channel tab and Shorts filter chips).
- **Clean Context Menus**: Dynamically filters out Shorts-related actions (e.g., *Create a Short*, *Remix into a Short*, *Show fewer Shorts*) from 3-dot (`⋮`) popup menus, YouTube's sheet menus, the topbar Create menu, and the HTML5 video player right-click menu — without accidentally hiding items like *Keyboard shortcuts*, and safely restoring recycled Polymer/Lit menu items.
- **Redirect Shorts URLs**: Automatically redirects `/shorts/<id>` links to the standard `/watch?v=<id>` video player (and bare `/shorts` to the YouTube home page).
- **Popup Controls & Live Stats**: Toggle the extension or each individual filter in real time with live per-tab hidden element counters.

## Installation (Load Unpacked in Chrome)

1. Open Google Chrome and navigate to `chrome://extensions/`.
2. Enable **Developer mode** using the toggle in the top-right corner.
3. Click **Load unpacked**.
4. Select this folder (`/Users/schykle/Antigravity-NoShorts`).
5. Open or refresh `https://www.youtube.com/` — Shorts will be hidden immediately.

## Project Structure

```text
Antigravity-NoShorts/
├── manifest.json       # Manifest V3 configuration
├── icons/              # Extension icons (16, 32, 48, 128px)
├── src/
│   ├── styles.css      # document_start CSS rules for zero-FOUC hiding
│   ├── content.js      # MutationObserver, SPA navigation hooks, context-menu & URL handling
│   ├── popup.html      # Extension popup markup
│   ├── popup.css       # Adaptive dark/light popup styling
│   └── popup.js        # Storage sync and active-tab stats controller
└── README.md
```
