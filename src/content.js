(() => {
  'use strict';

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    hideSidebar: true,
    hideFeed: true,
    hideContextMenus: true,
    redirectShorts: true,
  });

  // Matches "Short" or "Shorts" as whole words — intentionally avoids matching "Shortcut" / "Shortcuts".
  const SHORTS_WORD_RE = /\bshorts?\b/i;
  const EXACT_SHORTS_RE = /^shorts$/i;
  const SHORTS_HREF_RE = /(?:^|youtube\.com)\/shorts(?:\/|\?|$)/i;
  const SHORTS_PATH_ID_RE = /^\/shorts\/([A-Za-z0-9_-]{6,})(?:\/.*)?$/;
  const SHORTS_HUB_PATH_RE = /^\/shorts\/?$/;

  let settings = { ...DEFAULT_SETTINGS };
  let settingsLoaded = false;
  let scanScheduled = false;
  let observer = null;

  /**
   * Sync root <html> attributes so CSS rules in styles.css reflect settings immediately.
   */
  function syncRootAttributes() {
    const root = document.documentElement;
    if (!root) return;

    if (!settings.enabled) {
      root.setAttribute('data-noshorts-disabled', 'true');
    } else {
      root.removeAttribute('data-noshorts-disabled');
    }

    toggleCategoryAttr(root, 'data-noshorts-sidebar', settings.hideSidebar);
    toggleCategoryAttr(root, 'data-noshorts-feed', settings.hideFeed);
    toggleCategoryAttr(root, 'data-noshorts-menus', settings.hideContextMenus);
  }

  function toggleCategoryAttr(root, attrName, active) {
    if (active) {
      root.removeAttribute(attrName);
    } else {
      root.setAttribute(attrName, 'off');
    }
  }

  /**
   * Non-destructively hide an element so YouTube's Polymer/Lit runtime never throws
   * removeChild errors when recycling nodes across SPA navigations or popup menus.
   */
  function hideElement(el, category) {
    if (!el || !(el instanceof Element)) return;
    if (el.dataset.noshortsHidden !== category) {
      el.dataset.noshortsHidden = category;
    }
    if (el.getAttribute('aria-hidden') !== 'true') {
      el.setAttribute('aria-hidden', 'true');
    }
    if (!el.inert) {
      el.inert = true;
    }
  }

  /**
   * Restore an element that was previously hidden by NoShorts (crucial for recycled
   * Polymer/Lit menu items and when the user toggles a category OFF).
   */
  function restoreElement(el) {
    if (!el || !(el instanceof Element)) return;
    if ('noshortsHidden' in el.dataset) {
      delete el.dataset.noshortsHidden;
      el.removeAttribute('aria-hidden');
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

  function hasShortsHref(el) {
    if (el.matches('a[href]')) {
      const href = el.getAttribute('href') || '';
      if (SHORTS_HREF_RE.test(href)) return true;
    }
    const links = el.querySelectorAll('a[href]');
    for (const link of links) {
      const href = link.getAttribute('href') || '';
      if (SHORTS_HREF_RE.test(href)) return true;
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

    const endpoint = el.querySelector('a#endpoint, a[title], [aria-label]');
    if (endpoint) {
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

    if (
      shelf.querySelector(
        'ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, ytd-reel-item-renderer'
      )
    ) {
      return true;
    }

    if (hasShortsHref(shelf)) return true;

    const heading = shelf.querySelector(
      '#title, #title-text, h2, .yt-shelf-header-layout__title'
    );
    if (heading && EXACT_SHORTS_RE.test(getNormalizedText(heading))) {
      return true;
    }

    return false;
  }

  function isShortsVideoCard(card) {
    if (hasShortsHref(card)) return true;
    if (
      card.querySelector(
        'ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, ytd-thumbnail-overlay-time-status-renderer[overlay-style="SHORTS"]'
      )
    ) {
      return true;
    }
    const badge = card.querySelector(
      'badge-shape[aria-label="Shorts"], [overlay-style="SHORTS"]'
    );
    if (badge) return true;
    return false;
  }

  function scanFeed(root) {
    if (!settings.enabled || !settings.hideFeed) {
      restoreCategory('feed');
      return;
    }

    // 2a. Shorts reels & shelves (and their wrapping section containers so no empty row remains)
    const shelfSelectors = [
      'ytd-rich-shelf-renderer',
      'ytd-reel-shelf-renderer',
      'grid-shelf-view-model',
      'reel-shelf-view-model',
      'ytm-reel-shelf-renderer',
    ].join(', ');

    for (const shelf of root.querySelectorAll(shelfSelectors)) {
      const match = isShortsShelf(shelf);
      evaluateElement(shelf, 'feed', match);

      const section = shelf.closest(
        'ytd-rich-section-renderer, ytm-rich-section-renderer'
      );
      if (section) {
        evaluateElement(section, 'feed', match);
      }

      const itemSection = shelf.closest('ytd-item-section-renderer');
      if (itemSection) {
        const contents = itemSection.querySelector(':scope > #contents');
        if (contents && contents.children.length === 1 && contents.contains(shelf)) {
          evaluateElement(itemSection, 'feed', match);
        }
      }
    }

    // 2b. Individual Shorts cards across feeds, search, subscriptions, and watch sidebar
    const cardSelectors = [
      'ytd-rich-item-renderer',
      'ytd-video-renderer',
      'ytd-grid-video-renderer',
      'ytd-compact-video-renderer',
      'yt-lockup-view-model',
      'ytm-video-with-context-renderer',
      'ytm-compact-video-renderer',
    ].join(', ');

    for (const card of root.querySelectorAll(cardSelectors)) {
      evaluateElement(card, 'feed', isShortsVideoCard(card));
    }

    // 2c. Direct Shorts lockup / reel item renderers
    const directShortSelectors = [
      'ytd-reel-item-renderer',
      'ytm-shorts-lockup-view-model',
      'ytm-shorts-lockup-view-model-v2',
    ].join(', ');

    for (const item of root.querySelectorAll(directShortSelectors)) {
      hideElement(item, 'feed');
    }

    // 2d. Channel "Shorts" tabs & feed filter "Shorts" chips
    const tabAndChipSelectors = [
      'yt-tab-shape',
      'tp-yt-paper-tab',
      'yt-chip-cloud-chip-renderer',
      'chip-shape',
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
    if (hasShortsHref(item)) return true;

    const ariaLabel = (item.getAttribute('aria-label') || '').trim();
    if (SHORTS_WORD_RE.test(ariaLabel)) return true;

    const titleAttr = (item.getAttribute('title') || '').trim();
    if (SHORTS_WORD_RE.test(titleAttr)) return true;

    const text = getNormalizedText(item);
    if (SHORTS_WORD_RE.test(text)) return true;

    // Also inspect inner elements with aria-label/title (e.g. yt-list-item-view-model buttons)
    const labelled = item.querySelectorAll('[aria-label], [title]');
    for (const child of labelled) {
      const cAria = child.getAttribute('aria-label') || '';
      const cTitle = child.getAttribute('title') || '';
      if (SHORTS_WORD_RE.test(cAria) || SHORTS_WORD_RE.test(cTitle)) {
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

    // 3a. YouTube 3-dot popups, sheet dropdowns, Create (+) menu, multi-page menus
    const menuItemSelectors = [
      'ytd-menu-service-item-renderer',
      'ytd-menu-navigation-item-renderer',
      'ytd-compact-link-renderer',
      'yt-list-item-view-model',
    ].join(', ');

    for (const item of root.querySelectorAll(menuItemSelectors)) {
      evaluateElement(item, 'menus', isShortsMenuItem(item));
    }

    // 3b. Standalone tp-yt-paper-item inside popup menus (not already wrapped by a menu renderer)
    const paperItems = root.querySelectorAll(
      'ytd-popup-container tp-yt-paper-item, tp-yt-paper-listbox tp-yt-paper-item, yt-sheet-view-model tp-yt-paper-item'
    );
    for (const item of paperItems) {
      if (
        item.closest(
          'ytd-menu-service-item-renderer, ytd-menu-navigation-item-renderer, ytd-compact-link-renderer'
        )
      ) {
        continue;
      }
      evaluateElement(item, 'menus', isShortsMenuItem(item));
    }

    // 3c. HTML5 video player right-click context menu (.ytp-contextmenu)
    const playerMenuItems = root.querySelectorAll('.ytp-contextmenu .ytp-menuitem');
    for (const item of playerMenuItems) {
      evaluateElement(item, 'menus', isShortsMenuItem(item));
    }
  }

  /* ========================================================================
     4. SHORTS URL REDIRECTION
     ======================================================================== */

  function maybeRedirectShortsUrl() {
    if (!settingsLoaded || !settings.enabled || !settings.redirectShorts) return;

    const { pathname, search } = window.location;
    const idMatch = pathname.match(SHORTS_PATH_ID_RE);
    if (idMatch) {
      const videoId = idMatch[1];
      const params = new URLSearchParams(search);
      params.set('v', videoId);
      const target = `/watch?${params.toString()}`;
      window.location.replace(target);
      return;
    }

    if (SHORTS_HUB_PATH_RE.test(pathname)) {
      window.location.replace('/');
    }
  }

  /* ========================================================================
     ORCHESTRATION & OBSERVERS
     ======================================================================== */

  function runFullScan() {
    scanScheduled = false;
    syncRootAttributes();
    maybeRedirectShortsUrl();

    if (!document.body) return;

    if (!settings.enabled) {
      restoreCategory(null);
      return;
    }

    scanSidebar(document);
    scanFeed(document);
    scanContextMenus(document);
  }

  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    requestAnimationFrame(runFullScan);
  }

  function startObserver() {
    if (observer) return;
    observer = new MutationObserver((mutations) => {
      // Fast-path: ignore mutations caused exclusively by our own data-noshorts-* attributes.
      let relevant = false;
      for (const m of mutations) {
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
        scheduleScan();
      }
    });

    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['href', 'title', 'aria-label', 'is-shorts', 'tab-title', 'style', 'hidden'],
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

  function loadSettings() {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync) {
      chrome.storage.sync.get(DEFAULT_SETTINGS, (stored) => {
        settings = { ...DEFAULT_SETTINGS, ...stored };
        settingsLoaded = true;
        runFullScan();
      });

      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== 'sync') return;
        for (const [key, { newValue }] of Object.entries(changes)) {
          if (key in DEFAULT_SETTINGS && typeof newValue === 'boolean') {
            settings[key] = newValue;
          }
        }
        settingsLoaded = true;
        runFullScan();
      });
    } else {
      settingsLoaded = true;
      runFullScan();
    }
  }

  function registerMessageListener() {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (msg && msg.type === 'NOSHORTS_GET_STATS') {
          sendResponse({ stats: getStats(), settings });
        }
      });
    }
  }

  // YouTube SPA navigation & context menu triggers
  window.addEventListener('yt-navigate-start', () => {
    maybeRedirectShortsUrl();
    scheduleScan();
  });
  window.addEventListener('yt-navigate-finish', () => {
    maybeRedirectShortsUrl();
    scheduleScan();
  });
  window.addEventListener('yt-page-data-updated', scheduleScan);
  window.addEventListener('popstate', () => {
    maybeRedirectShortsUrl();
    scheduleScan();
  });
  window.addEventListener('contextmenu', () => {
    // Re-scan immediately after right-click opens YouTube's custom player context menu
    setTimeout(scheduleScan, 0);
    setTimeout(scheduleScan, 60);
  }, true);
  window.addEventListener('click', (ev) => {
    // Re-scan when a 3-dot menu button or topbar menu button is clicked
    const target = ev.target;
    if (
      target instanceof Element &&
      target.closest(
        'ytd-menu-renderer, yt-icon-button, button[aria-haspopup], ytd-topbar-menu-button-renderer, .ytp-button'
      )
    ) {
      setTimeout(scheduleScan, 0);
      setTimeout(scheduleScan, 80);
    }
  }, true);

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
