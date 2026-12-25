(() => {
  'use strict';

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    hideSidebar: true,
    hideFeed: true,
    hideContextMenus: true,
    redirectShorts: true,
  });

  // Matches "Short" or "Shorts" as whole words — intentionally avoids "Shortcut" / "Shortcuts".
  const SHORTS_WORD_RE = /\bshorts?\b/i;
  const EXACT_SHORTS_RE = /^shorts$/i;
  const SHORTS_SHELF_TITLE_RE = /^(?:shorts|shorts\s+remixing\b.*|trending\s+shorts)$/i;
  const DURATION_FILTER_RE = /(?:<\s*\d+\s*min|\bunder\s+\d+\s*min)/i;
  const SHORTS_HREF_RE = /^(?:https?:\/\/(?:www\.|m\.)?youtube\.com)?\/shorts(?:\/|\?|$)/i;
  const SHORTS_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
  const SHORTS_PATH_ID_RE = /^\/shorts\/([A-Za-z0-9_-]{11})(?:\/)?$/;
  const SHORTS_HUB_PATH_RE = /^\/shorts\/?$/;

  const ALLOWED_YOUTUBE_ORIGINS = new Set([
    'https://www.youtube.com',
    'https://m.youtube.com',
    'https://youtube.com',
  ]);

  const CARD_SELECTOR = [
    'ytd-rich-item-renderer',
    'ytd-rich-grid-slim-media',
    'ytd-video-renderer',
    'ytd-grid-video-renderer',
    'ytd-compact-video-renderer',
    'yt-lockup-view-model',
    'ytm-rich-item-renderer',
    'ytm-video-with-context-renderer',
    'ytm-compact-video-renderer',
  ].join(', ');

  const SHORTS_LOCKUP_SELECTOR = [
    'ytd-reel-item-renderer',
    'ytm-shorts-lockup-view-model',
    'ytm-shorts-lockup-view-model-v2',
    'shorts-lockup-view-model',
    'shorts-lockup-view-model-v2',
    'ytd-shorts-lockup-view-model',
    '.shortsLockupViewModelHost',
  ].join(', ');

  const SHORTS_BADGE_SELECTOR = [
    'ytd-thumbnail-overlay-time-status-renderer[overlay-style="SHORTS"]',
    'ytm-thumbnail-overlay-time-status-renderer[data-style="SHORTS"]',
    '[overlay-style="SHORTS"]',
    '[data-style="SHORTS"]',
    'badge-shape[aria-label="Shorts"]',
    'yt-thumbnail-overlay-badge-view-model [aria-label="Shorts"]',
  ].join(', ');

  const MENU_CONTAINER_SELECTOR = [
    'ytd-popup-container',
    'tp-yt-iron-dropdown',
    'yt-sheet-view-model',
    'yt-contextual-sheet-layout',
    'ytd-menu-popup-renderer',
    'ytd-multi-page-menu-renderer',
  ].join(', ');

  const EXCLUDED_DIALOG_SELECTOR = [
    'ytd-add-to-playlist-renderer',
    'ytd-playlist-add-to-option-renderer',
    'ytd-search-filter-group-renderer',
    'ytd-search-filter-renderer',
  ].join(', ');

  const SCAN_THROTTLE_MS = 80;

  let settings = { ...DEFAULT_SETTINGS };
  let settingsLoaded = false;
  let scanScheduled = false;
  let throttleTimer = null;
  let lastScanTime = 0;
  let scanCount = 0;
  let lastHref = window.location.href;
  let lastRedirectedTarget = null;
  let observer = null;

  function isExtensionContextValid() {
    try {
      return typeof chrome !== 'undefined' && Boolean(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  const startedWithChromeRuntime = isExtensionContextValid();

  function cleanupIfInvalidated() {
    if (!startedWithChromeRuntime || isExtensionContextValid()) return false;
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (throttleTimer !== null) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
    scanScheduled = false;
    return true;
  }

  function sanitizeSettings(raw) {
    const next = { ...DEFAULT_SETTINGS };
    if (!raw || typeof raw !== 'object') return next;
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (typeof raw[key] === 'boolean') {
        next[key] = raw[key];
      }
    }
    return next;
  }

  /**
   * Sync root <html> attributes so CSS rules in styles.css reflect settings immediately.
   */
  function syncRootAttributes() {
    const root = document.documentElement;
    if (!root) return;

    if (!settings.enabled) {
      if (root.getAttribute('data-noshorts-disabled') !== 'true') {
        root.setAttribute('data-noshorts-disabled', 'true');
      }
    } else if (root.hasAttribute('data-noshorts-disabled')) {
      root.removeAttribute('data-noshorts-disabled');
    }

    toggleCategoryAttr(root, 'data-noshorts-sidebar', settings.hideSidebar);
    toggleCategoryAttr(root, 'data-noshorts-feed', settings.hideFeed);
    toggleCategoryAttr(root, 'data-noshorts-menus', settings.hideContextMenus);
  }

  function toggleCategoryAttr(root, attrName, active) {
    if (active) {
      if (root.hasAttribute(attrName)) {
        root.removeAttribute(attrName);
      }
    } else if (root.getAttribute(attrName) !== 'off') {
      root.setAttribute(attrName, 'off');
    }
  }

  /**
   * Non-destructively hide an element so YouTube's Polymer/Lit runtime never throws
   * removeChild errors when recycling nodes across SPA navigations or popup menus.
   * Preserves any pre-existing aria-hidden / inert state for exact restoration.
   */
  function hideElement(el, category) {
    if (!el || !(el instanceof Element)) return;

    const alreadyHidden = 'noshortsHidden' in el.dataset;
    if (!alreadyHidden) {
      el.dataset.noshortsPrevAria = el.hasAttribute('aria-hidden')
        ? el.getAttribute('aria-hidden')
        : '__none__';
      if (!el.inert) {
        el.inert = true;
        el.dataset.noshortsSetInert = '1';
      }
    }

    if (el.dataset.noshortsHidden !== category) {
      el.dataset.noshortsHidden = category;
    }
    if (el.getAttribute('aria-hidden') !== 'true') {
      el.setAttribute('aria-hidden', 'true');
    }
  }

  /**
   * Restore an element that was previously hidden by NoShorts (crucial for recycled
   * Polymer/Lit menu items and when the user toggles a category OFF).
   */
  function restoreElement(el) {
    if (!el || !(el instanceof Element)) return;
    if (!('noshortsHidden' in el.dataset)) return;

    delete el.dataset.noshortsHidden;

    if ('noshortsPrevAria' in el.dataset) {
      const prevAria = el.dataset.noshortsPrevAria;
      delete el.dataset.noshortsPrevAria;
      if (prevAria === '__none__') {
        el.removeAttribute('aria-hidden');
      } else {
        el.setAttribute('aria-hidden', prevAria);
      }
    } else {
      el.removeAttribute('aria-hidden');
    }

    if (el.dataset.noshortsSetInert === '1') {
      delete el.dataset.noshortsSetInert;
      el.inert = false;
    }
  }

  function evaluateElement(el, category, shouldHide) {
    if (shouldHide) {
      hideElement(el, category);
    } else if (el.dataset.noshortsHidden === category) {
      restoreElement(el);
    }
  }

  function restoreCategory(category) {
    const selector = category
      ? `[data-noshorts-hidden="${category}"]`
      : '[data-noshorts-hidden]';
    document.querySelectorAll(selector).forEach(restoreElement);
  }

  /**
   * Fast-path check for any link pointing to YouTube Shorts.
   * Uses native CSS substring matching to reject 99% of non-Short cards in O(1) JS work.
   */
  function hasShortsHref(el) {
    if (el.matches('a[href]')) {
      const href = el.getAttribute('href') || '';
      if (SHORTS_HREF_RE.test(href)) return true;
    }
    if (!el.querySelector('a[href*="/shorts"]')) return false;

    const links = el.querySelectorAll('a[href*="/shorts"]');
    for (const link of links) {
      const href = link.getAttribute('href') || '';
      if (SHORTS_HREF_RE.test(href)) return true;
    }
    return false;
  }

  function hasRegularWatchHref(el) {
    const watchLinks = el.querySelectorAll(
      'a[href^="/watch"], a[href^="https://www.youtube.com/watch"], a[href^="https://m.youtube.com/watch"], a[href^="https://youtube.com/watch"]'
    );
    for (const link of watchLinks) {
      const card = link.closest(CARD_SELECTOR);
      if (!card || !card.querySelector(SHORTS_BADGE_SELECTOR)) {
        return true;
      }
    }
    return false;
  }

  function getNormalizedText(el) {
    return (el?.textContent || '').replace(/\s+/g, ' ').trim();
  }

  /* ========================================================================
     1. SIDEBAR SCANNING
     ======================================================================== */

  function isSidebarShortsItem(el) {
    if (hasShortsHref(el)) return true;

    const ariaLabel = (el.getAttribute('aria-label') || '').trim();
    if (EXACT_SHORTS_RE.test(ariaLabel)) return true;

    const endpoints = el.querySelectorAll('a#endpoint, a[title], [aria-label]');
    for (const endpoint of endpoints) {
      const titleAttr = (endpoint.getAttribute('title') || '').trim();
      const epAria = (endpoint.getAttribute('aria-label') || '').trim();
      if (EXACT_SHORTS_RE.test(titleAttr) || EXACT_SHORTS_RE.test(epAria)) {
        return true;
      }
    }

    if (el.querySelector('.pivot-shorts')) return true;

    const titleEl = el.querySelector(
      'yt-formatted-string.title, .title, .pivot-bar-item-title'
    );
    if (titleEl && EXACT_SHORTS_RE.test(getNormalizedText(titleEl))) {
      return true;
    }

    return false;
  }

  function scanSidebar(root) {
    if (!settings.enabled || !settings.hideSidebar) {
      restoreCategory('sidebar');
      return;
    }

    const sidebarSelectors = [
      'ytd-guide-entry-renderer',
      'ytd-mini-guide-entry-renderer',
      'ytm-pivot-bar-item-renderer',
    ].join(', ');

    const nodes = root.querySelectorAll(sidebarSelectors);
    for (const el of nodes) {
      evaluateElement(el, 'sidebar', isSidebarShortsItem(el));
    }
  }

  /* ========================================================================
     2. MAIN FEED, SHORTS REELS / SHELVES, CARDS & TABS SCANNING
     ======================================================================== */

  function isShortsShelf(shelf) {
    if (shelf.hasAttribute('is-shorts')) return true;

    const tag = shelf.tagName.toLowerCase();
    if (
      tag === 'ytd-reel-shelf-renderer' ||
      tag === 'ytm-reel-shelf-renderer' ||
      tag === 'reel-shelf-view-model'
    ) {
      return true;
    }

    const headings = shelf.querySelectorAll(
      '#title, #title-text, h2, .yt-shelf-header-layout__title, .ytShelfHeaderLayoutTitle, yt-shelf-header-layout'
    );
    for (const heading of headings) {
      // Skip titles belonging to individual video cards inside the shelf
      if (heading.closest(CARD_SELECTOR)) continue;
      if (SHORTS_SHELF_TITLE_RE.test(getNormalizedText(heading))) {
        return true;
      }
    }

    // For generic shelves (grid-shelf-view-model, ytd-rich-shelf-renderer, ytd-shelf-renderer),
    // only treat the entire shelf as a Shorts shelf if it contains Shorts AND no regular /watch videos.
    const containsShorts =
      Boolean(shelf.querySelector(SHORTS_LOCKUP_SELECTOR)) ||
      Boolean(shelf.querySelector('ytd-reel-shelf-renderer, ytm-reel-shelf-renderer, reel-shelf-view-model')) ||
      hasShortsHref(shelf);

    if (containsShorts && !hasRegularWatchHref(shelf)) {
      return true;
    }

    return false;
  }

  function isShortsVideoCard(card) {
    if (hasShortsHref(card)) return true;
    if (card.querySelector(SHORTS_LOCKUP_SELECTOR)) return true;
    if (card.querySelector(SHORTS_BADGE_SELECTOR)) return true;
    return false;
  }

  function scanFeed(root) {
    if (!settings.enabled || !settings.hideFeed) {
      restoreCategory('feed');
      return;
    }

    // 2a. Shorts reels & shelves (and wrapping section containers when no non-Shorts shelf shares them)
    const shelfSelectors = [
      'ytd-rich-shelf-renderer',
      'ytd-reel-shelf-renderer',
      'ytd-shelf-renderer',
      'grid-shelf-view-model',
      'reel-shelf-view-model',
      'ytm-reel-shelf-renderer',
    ].join(', ');

    const sectionStates = new Map();
    const itemSectionStates = new Map();
    const mobileItemSectionStates = new Map();
    const evaluatedWrappers = new Set();

    for (const shelf of root.querySelectorAll(shelfSelectors)) {
      const match = isShortsShelf(shelf);
      evaluateElement(shelf, 'feed', match);

      const section = shelf.closest(
        'ytd-rich-section-renderer, ytm-rich-section-renderer'
      );
      if (section) {
        evaluatedWrappers.add(section);
        const state = sectionStates.get(section) || { hasMatch: false, hasNonMatch: false };
        if (match) state.hasMatch = true;
        else state.hasNonMatch = true;
        sectionStates.set(section, state);
      }

      const itemSection = shelf.closest('ytd-item-section-renderer');
      if (itemSection) {
        const contents = itemSection.querySelector(':scope > #contents');
        if (contents && shelf.parentElement === contents) {
          evaluatedWrappers.add(itemSection);
          const state = itemSectionStates.get(itemSection) || {
            hasMatch: false,
            hasNonMatch: false,
            matchCount: 0,
            container: contents,
          };
          if (match) {
            state.hasMatch = true;
            state.matchCount += 1;
          } else {
            state.hasNonMatch = true;
          }
          itemSectionStates.set(itemSection, state);
        }
      }

      const mobileItemSection = shelf.closest('ytm-item-section-renderer');
      if (mobileItemSection && shelf.parentElement === mobileItemSection) {
        evaluatedWrappers.add(mobileItemSection);
        const state = mobileItemSectionStates.get(mobileItemSection) || {
          hasMatch: false,
          hasNonMatch: false,
          matchCount: 0,
          container: mobileItemSection,
        };
        if (match) {
          state.hasMatch = true;
          state.matchCount += 1;
        } else {
          state.hasNonMatch = true;
        }
        mobileItemSectionStates.set(mobileItemSection, state);
      }
    }

    for (const [section, state] of sectionStates.entries()) {
      const hideSection = state.hasMatch && !state.hasNonMatch && !hasRegularWatchHref(section);
      evaluateElement(section, 'feed', hideSection);
    }

    for (const wrapperStates of [itemSectionStates, mobileItemSectionStates]) {
      for (const [wrapper, state] of wrapperStates.entries()) {
        const allChildrenAreShortsShelves =
          state.container && state.matchCount === state.container.children.length;
        const hideWrapper =
          state.hasMatch &&
          !state.hasNonMatch &&
          allChildrenAreShortsShelves &&
          !hasRegularWatchHref(wrapper);
        evaluateElement(wrapper, 'feed', hideWrapper);
      }
    }

    // Restore any previously hidden wrapper sections recycled without Shorts shelves
    const wrapperSelectors = [
      'ytd-rich-section-renderer[data-noshorts-hidden="feed"]',
      'ytm-rich-section-renderer[data-noshorts-hidden="feed"]',
      'ytd-item-section-renderer[data-noshorts-hidden="feed"]',
      'ytm-item-section-renderer[data-noshorts-hidden="feed"]',
    ].join(', ');
    for (const wrapper of root.querySelectorAll(wrapperSelectors)) {
      if (!evaluatedWrappers.has(wrapper)) {
        restoreElement(wrapper);
      }
    }

    // 2b. Individual Shorts cards across feeds, search, subscriptions, watch sidebar, and mobile web
    for (const card of root.querySelectorAll(CARD_SELECTOR)) {
      evaluateElement(card, 'feed', isShortsVideoCard(card));
    }

    // 2c. Direct Shorts lockup / reel item renderers
    for (const item of root.querySelectorAll(SHORTS_LOCKUP_SELECTOR)) {
      hideElement(item, 'feed');
    }

    // 2d. Channel "Shorts" tabs & feed filter "Shorts" chips (desktop + mobile)
    const tabAndChipSelectors = [
      'yt-tab-shape',
      'tp-yt-paper-tab',
      'yt-chip-cloud-chip-renderer',
      'ytm-chip-cloud-chip-renderer',
      'chip-shape',
      'yt-chip-shape',
      'chip-view-model',
    ].join(', ');

    for (const el of root.querySelectorAll(tabAndChipSelectors)) {
      const tabTitle = (el.getAttribute('tab-title') || '').trim();
      const ariaLabel = (el.getAttribute('aria-label') || '').trim();
      const text = getNormalizedText(el);
      const isShortsTabOrChip =
        EXACT_SHORTS_RE.test(tabTitle) ||
        EXACT_SHORTS_RE.test(ariaLabel) ||
        EXACT_SHORTS_RE.test(text);
      evaluateElement(el, 'feed', isShortsTabOrChip);
    }
  }

  /* ========================================================================
     3. CONTEXT MENUS SCANNING
     ======================================================================== */

  function isShortsMenuItem(item) {
    if (item.closest(EXCLUDED_DIALOG_SELECTOR)) return false;

    if (hasShortsHref(item)) return true;

    const text = getNormalizedText(item);
    if (DURATION_FILTER_RE.test(text)) return false;

    const ariaLabel = (item.getAttribute('aria-label') || '').trim();
    if (ariaLabel && !DURATION_FILTER_RE.test(ariaLabel) && SHORTS_WORD_RE.test(ariaLabel)) {
      return true;
    }

    const titleAttr = (item.getAttribute('title') || '').trim();
    if (titleAttr && !DURATION_FILTER_RE.test(titleAttr) && SHORTS_WORD_RE.test(titleAttr)) {
      return true;
    }

    if (SHORTS_WORD_RE.test(text)) return true;

    // Also inspect inner elements with aria-label/title (e.g. yt-list-item-view-model buttons)
    const labelled = item.querySelectorAll('[aria-label], [title]');
    for (const child of labelled) {
      const cAria = child.getAttribute('aria-label') || '';
      const cTitle = child.getAttribute('title') || '';
      if (
        (cAria && !DURATION_FILTER_RE.test(cAria) && SHORTS_WORD_RE.test(cAria)) ||
        (cTitle && !DURATION_FILTER_RE.test(cTitle) && SHORTS_WORD_RE.test(cTitle))
      ) {
        return true;
      }
    }

    return false;
  }

  function scanContextMenus(root) {
    if (!settings.enabled || !settings.hideContextMenus) {
      restoreCategory('menus');
      return;
    }

    // 3a. Classic Polymer menu item renderers (inherently menu-scoped)
    const dedicatedMenuSelectors = [
      'ytd-menu-service-item-renderer',
      'ytd-menu-navigation-item-renderer',
    ].join(', ');

    for (const item of root.querySelectorAll(dedicatedMenuSelectors)) {
      evaluateElement(item, 'menus', isShortsMenuItem(item));
    }

    // 3b. Generic list/link view-models ONLY inside actual popup/sheet/menu containers
    //     (single deduplicated query so nested containers are never scanned multiple times)
    const menuViewModelSelector = `:is(${MENU_CONTAINER_SELECTOR}) :is(yt-list-item-view-model, ytd-compact-link-renderer)`;
    for (const item of root.querySelectorAll(menuViewModelSelector)) {
      evaluateElement(item, 'menus', isShortsMenuItem(item));
    }

    // 3c. Standalone tp-yt-paper-item inside popup menus (not already wrapped by a menu renderer)
    const paperItems = root.querySelectorAll(
      'ytd-popup-container tp-yt-paper-item, tp-yt-paper-listbox tp-yt-paper-item, yt-sheet-view-model tp-yt-paper-item'
    );
    for (const item of paperItems) {
      if (
        item.closest(
          'ytd-menu-service-item-renderer, ytd-menu-navigation-item-renderer, ytd-compact-link-renderer, yt-list-item-view-model'
        )
      ) {
        continue;
      }
      evaluateElement(item, 'menus', isShortsMenuItem(item));
    }

    // 3d. HTML5 video player right-click context menu (.ytp-contextmenu)
    const playerMenuItems = root.querySelectorAll('.ytp-contextmenu .ytp-menuitem');
    for (const item of playerMenuItems) {
      evaluateElement(item, 'menus', isShortsMenuItem(item));
    }
  }

  /* ========================================================================
     4. SHORTS URL REDIRECTION (HARDENED SAME-ORIGIN)
     ======================================================================== */

  /**
   * Pure URL mapper that computes the safe same-origin redirect target for a Shorts URL,
   * or returns null if the URL is not a redirectable Shorts route or is cross-origin.
   */
  function computeShortsRedirectUrl(rawUrl, currentOrigin) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;

    let parsed;
    try {
      parsed = new URL(rawUrl, currentOrigin);
    } catch {
      return null;
    }

    // Strictly enforce same-origin or official HTTPS YouTube origins to block open redirects and downgrades
    const isAllowedOrigin =
      parsed.origin === currentOrigin ||
      (parsed.protocol === 'https:' && ALLOWED_YOUTUBE_ORIGINS.has(parsed.origin));
    if (!isAllowedOrigin) return null;

    const idMatch = parsed.pathname.match(SHORTS_PATH_ID_RE);
    if (idMatch) {
      const videoId = idMatch[1];
      const params = new URLSearchParams(parsed.search);
      params.set('v', videoId);
      return `/watch?${params.toString()}${parsed.hash || ''}`;
    }

    if (SHORTS_HUB_PATH_RE.test(parsed.pathname)) {
      return '/';
    }

    return null;
  }

  /**
   * Extract navigation target URL from YouTube Polymer yt-navigate-start event detail.
   */
  function extractNavigateTargetUrl(detail) {
    if (!detail || typeof detail !== 'object') return undefined;
    if (typeof detail.url === 'string' && detail.url.length > 0) {
      return detail.url;
    }
    const webUrl = detail.endpoint?.commandMetadata?.webCommandMetadata?.url;
    if (typeof webUrl === 'string' && webUrl.length > 0) {
      return webUrl;
    }
    const reelVideoId = detail.endpoint?.reelWatchEndpoint?.videoId;
    if (typeof reelVideoId === 'string' && SHORTS_VIDEO_ID_RE.test(reelVideoId)) {
      return `/shorts/${reelVideoId}`;
    }
    return undefined;
  }

  function pauseAllVideos() {
    document.querySelectorAll('video').forEach((video) => {
      try {
        if (!video.paused) video.pause();
      } catch {
        // Ignore media playback errors during navigation
      }
    });
  }

  function maybeRedirectShortsUrl(candidateUrl) {
    if (!settingsLoaded || !settings.enabled || !settings.redirectShorts) return false;

    const sourceUrl = typeof candidateUrl === 'string' && candidateUrl.length > 0
      ? candidateUrl
      : window.location.href;
    const target = computeShortsRedirectUrl(sourceUrl, window.location.origin);
    if (!target) return false;
    if (lastRedirectedTarget === target) return true;

    lastRedirectedTarget = target;
    pauseAllVideos();
    window.location.replace(target);
    return true;
  }

  /* ========================================================================
     ORCHESTRATION & OBSERVERS
     ======================================================================== */

  function runFullScan() {
    scanScheduled = false;
    if (cleanupIfInvalidated()) return;
    lastScanTime = performance.now();
    scanCount += 1;

    if (window.location.href !== lastHref) {
      lastHref = window.location.href;
      lastRedirectedTarget = null;
    }

    syncRootAttributes();
    if (maybeRedirectShortsUrl()) return;

    if (!document.body) return;

    if (!settings.enabled) {
      restoreCategory(null);
      return;
    }

    scanSidebar(document);
    scanFeed(document);
    scanContextMenus(document);
  }

  function scheduleFrame(cb) {
    if (document.hidden) {
      setTimeout(cb, 0);
    } else {
      requestAnimationFrame(cb);
    }
  }

  function scheduleScan(immediate = false) {
    if (immediate) {
      if (throttleTimer !== null) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      if (scanScheduled) return;
      scanScheduled = true;
      scheduleFrame(runFullScan);
      return;
    }

    if (scanScheduled || throttleTimer !== null) return;

    const elapsed = performance.now() - lastScanTime;
    if (elapsed >= SCAN_THROTTLE_MS) {
      scanScheduled = true;
      scheduleFrame(runFullScan);
    } else {
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        if (!scanScheduled) {
          scanScheduled = true;
          scheduleFrame(runFullScan);
        }
      }, SCAN_THROTTLE_MS - elapsed);
    }
  }

  /**
   * Ignore high-frequency mutations inside the HTML5 video player (progress bar,
   * timer ticks, captions) and live chat unless they occur inside .ytp-contextmenu.
   */
  function isIgnoredMutationTarget(node) {
    const el = node instanceof Element ? node : node?.parentElement;
    if (!el) return false;
    if (el.closest('.ytp-contextmenu')) return false;
    return Boolean(el.closest('.html5-video-player, .ytp-time-display, yt-live-chat-app'));
  }

  function startObserver() {
    if (observer) return;
    observer = new MutationObserver((mutations) => {
      if (cleanupIfInvalidated()) return;
      let relevant = false;
      for (const m of mutations) {
        if (isIgnoredMutationTarget(m.target)) continue;

        if (m.type === 'childList' && (m.addedNodes.length > 0 || m.removedNodes.length > 0)) {
          relevant = true;
          break;
        }
        if (m.type === 'characterData') {
          relevant = true;
          break;
        }
        if (m.type === 'attributes') {
          if (
            m.attributeName &&
            !m.attributeName.startsWith('data-noshorts') &&
            m.attributeName !== 'aria-hidden' &&
            m.attributeName !== 'inert'
          ) {
            relevant = true;
            break;
          }
        }
      }
      if (relevant) {
        scheduleScan(false);
      }
    });

    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        'href',
        'title',
        'aria-label',
        'is-shorts',
        'tab-title',
        'hidden',
        'overlay-style',
        'data-style',
      ],
    });
  }

  function countTopLevelHidden(category) {
    const els = document.querySelectorAll(`[data-noshorts-hidden="${category}"]`);
    let count = 0;
    for (const el of els) {
      if (
        !el.parentElement ||
        !el.parentElement.closest(`[data-noshorts-hidden="${category}"]`)
      ) {
        count += 1;
      }
    }
    return count;
  }

  function getStats() {
    return {
      sidebar: countTopLevelHidden('sidebar'),
      feed: countTopLevelHidden('feed'),
      menus: countTopLevelHidden('menus'),
    };
  }

  async function loadSettings() {
    if (isExtensionContextValid() && chrome.storage && chrome.storage.sync) {
      try {
        const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
        settings = sanitizeSettings(stored);
      } catch {
        settings = { ...DEFAULT_SETTINGS };
      }

      try {
        chrome.storage.onChanged.addListener((changes, areaName) => {
          if (areaName !== 'sync') return;
          for (const [key, change] of Object.entries(changes)) {
            if (key in DEFAULT_SETTINGS && typeof change?.newValue === 'boolean') {
              settings[key] = change.newValue;
            }
          }
          settingsLoaded = true;
          runFullScan();
        });
      } catch {
        // Ignore if context was invalidated mid-init
      }
    }

    settingsLoaded = true;
    runFullScan();
  }

  function registerMessageListener() {
    if (!isExtensionContextValid() || !chrome.runtime.onMessage) return;

    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      // Defense-in-depth: accept messages only from extension pages (popup), never tabs or other extensions
      if (!sender || sender.id !== chrome.runtime.id || sender.tab) {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'NOSHORTS_GET_STATS') {
        sendResponse({ stats: getStats(), settings: { ...settings } });
        return;
      }

      if (msg.type === 'NOSHORTS_APPLY_SETTINGS' && msg.settings) {
        settings = sanitizeSettings(msg.settings);
        settingsLoaded = true;
        runFullScan();
        sendResponse({ stats: getStats(), settings: { ...settings } });
      }
    });
  }

  // YouTube desktop & mobile SPA navigation hooks
  window.addEventListener('yt-navigate-start', (ev) => {
    const targetUrl = extractNavigateTargetUrl(ev?.detail);
    maybeRedirectShortsUrl(targetUrl);
    scheduleScan(true);
  });
  window.addEventListener('yt-navigate-finish', () => {
    maybeRedirectShortsUrl();
    scheduleScan(true);
  });
  window.addEventListener('yt-page-data-updated', () => scheduleScan(false));
  window.addEventListener('state-navigateend', () => {
    maybeRedirectShortsUrl();
    scheduleScan(true);
  });
  window.addEventListener('popstate', () => {
    maybeRedirectShortsUrl();
    scheduleScan(true);
  });
  if (typeof window.navigation !== 'undefined' && window.navigation?.addEventListener) {
    window.navigation.addEventListener('currententrychange', () => {
      maybeRedirectShortsUrl();
      scheduleScan(true);
    });
  }

  // Context menu & click triggers
  window.addEventListener('contextmenu', () => {
    setTimeout(() => scheduleScan(true), 0);
    setTimeout(() => scheduleScan(true), 60);
  }, true);

  window.addEventListener('click', (ev) => {
    const target = ev.target;
    if (!(target instanceof Element)) return;

    // Intercept plain left-clicks on /shorts/<id> links when redirectShorts is enabled
    if (
      settingsLoaded &&
      settings.enabled &&
      settings.redirectShorts &&
      !ev.defaultPrevented &&
      ev.button === 0 &&
      !ev.metaKey &&
      !ev.ctrlKey &&
      !ev.shiftKey &&
      !ev.altKey
    ) {
      const anchor = target.closest('a[href*="/shorts"]');
      if (anchor && anchor.target !== '_blank') {
        const href = anchor.getAttribute('href') || '';
        const redirectTarget = computeShortsRedirectUrl(href, window.location.origin);
        if (redirectTarget) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          pauseAllVideos();
          window.location.assign(redirectTarget);
          return;
        }
      }
    }

    // Re-scan when a 3-dot menu button or topbar menu button is clicked
    if (
      target.closest(
        'ytd-menu-renderer, yt-icon-button, button-view-model, yt-button-shape, button[aria-haspopup], button[aria-label="More actions"], ytd-topbar-menu-button-renderer, .ytp-button'
      )
    ) {
      setTimeout(() => scheduleScan(true), 0);
      setTimeout(() => scheduleScan(true), 80);
    }
  }, true);

  // Expose pure test helpers ONLY when explicitly run inside our automated test harness
  if (window.__NOSHORTS_TEST_MODE__ === true) {
    window.__NOSHORTS_TEST_API__ = Object.freeze({
      computeShortsRedirectUrl,
      extractNavigateTargetUrl,
      getScanCount: () => scanCount,
    });
  }

  // Initialize immediately at document_start
  syncRootAttributes();
  startObserver();
  registerMessageListener();
  loadSettings();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', runFullScan, { once: true });
  } else {
    runFullScan();
  }
})();
