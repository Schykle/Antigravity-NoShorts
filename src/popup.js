(() => {
  'use strict';

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    hideSidebar: true,
    hideFeed: true,
    hideContextMenus: true,
    redirectShorts: true,
  });

  const appEl = document.getElementById('app');
  const statusLabel = document.getElementById('status-label');
  const tabNote = document.getElementById('tab-note');

  const statSidebar = document.getElementById('stat-sidebar');
  const statFeed = document.getElementById('stat-feed');
  const statMenus = document.getElementById('stat-menus');

  const inputs = {
    enabled: document.getElementById('toggle-enabled'),
    hideSidebar: document.getElementById('toggle-sidebar'),
    hideFeed: document.getElementById('toggle-feed'),
    hideContextMenus: document.getElementById('toggle-menus'),
    redirectShorts: document.getElementById('toggle-redirect'),
  };

  function renderSettings(settings) {
    for (const [key, input] of Object.entries(inputs)) {
      if (input) {
        input.checked = Boolean(settings[key]);
      }
    }

    const active = Boolean(settings.enabled);
    appEl.classList.toggle('is-disabled', !active);
    statusLabel.textContent = active ? 'Active on YouTube' : 'Paused';
  }

  function renderStats(stats) {
    if (!stats) {
      statSidebar.textContent = '—';
      statFeed.textContent = '—';
      statMenus.textContent = '—';
      tabNote.textContent = 'Open YouTube to view hidden counts';
      return;
    }

    statSidebar.textContent = String(stats.sidebar ?? 0);
    statFeed.textContent = String(stats.feed ?? 0);
    statMenus.textContent = String(stats.menus ?? 0);
    const total = (stats.sidebar ?? 0) + (stats.feed ?? 0) + (stats.menus ?? 0);
    tabNote.textContent =
      total === 1
        ? '1 Shorts element hidden on this tab'
        : `${total} Shorts elements hidden on this tab`;
  }

  function queryActiveTabStats() {
    if (!chrome.tabs || !chrome.tabs.query) return;

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs && tabs[0];
      if (!tab || tab.id == null) {
        renderStats(null);
        return;
      }

      chrome.tabs.sendMessage(tab.id, { type: 'NOSHORTS_GET_STATS' }, (response) => {
        if (chrome.runtime.lastError || !response || !response.stats) {
          renderStats(null);
          return;
        }
        renderStats(response.stats);
      });
    });
  }

  function init() {
    chrome.storage.sync.get(DEFAULT_SETTINGS, (stored) => {
      const current = { ...DEFAULT_SETTINGS, ...stored };
      renderSettings(current);
      queryActiveTabStats();
    });

    for (const [key, input] of Object.entries(inputs)) {
      input.addEventListener('change', () => {
        const update = { [key]: input.checked };
        chrome.storage.sync.set(update, () => {
          chrome.storage.sync.get(DEFAULT_SETTINGS, (stored) => {
            renderSettings({ ...DEFAULT_SETTINGS, ...stored });
            // Wait a brief frame for the content script to re-scan the active tab
            setTimeout(queryActiveTabStats, 120);
          });
        });
      });
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
