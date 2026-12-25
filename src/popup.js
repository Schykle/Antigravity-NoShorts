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
  const controlsEl = document.getElementById('controls');
  const statusLabel = document.getElementById('status-label');
  const tabNote = document.getElementById('tab-note');
  const versionLabel = document.getElementById('version-label');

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

  let currentSettings = { ...DEFAULT_SETTINGS };
  let statsRequestSeq = 0;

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

  function renderVersion() {
    if (!versionLabel) return;
    try {
      const manifest = chrome.runtime?.getManifest?.();
      if (manifest && manifest.version) {
        versionLabel.textContent = `v${manifest.version}`;
      }
    } catch {
      // Retain HTML fallback if runtime metadata is unavailable
    }
  }

  function renderSettings(settings) {
    currentSettings = sanitizeSettings(settings);

    const active = Boolean(currentSettings.enabled);
    for (const [key, input] of Object.entries(inputs)) {
      if (!input) continue;
      input.checked = Boolean(currentSettings[key]);
      if (key !== 'enabled') {
        input.disabled = !active;
      }
    }

    appEl.classList.toggle('is-disabled', !active);
    if (controlsEl) {
      controlsEl.inert = !active;
    }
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

    if (!currentSettings.enabled) {
      tabNote.textContent = 'NoShorts is paused';
      return;
    }

    const total = (stats.sidebar ?? 0) + (stats.feed ?? 0) + (stats.menus ?? 0);
    tabNote.textContent =
      total === 1
        ? '1 Shorts element hidden on this tab'
        : `${total} Shorts elements hidden on this tab`;
  }

  async function sendToActiveTab(message) {
    if (!chrome.tabs || !chrome.tabs.query || !chrome.tabs.sendMessage) {
      return null;
    }

    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || tab.id == null) {
        return null;
      }
      return await chrome.tabs.sendMessage(tab.id, message);
    } catch {
      // Expected on non-YouTube tabs or tabs where the content script isn't active
      return null;
    }
  }

  async function queryActiveTabStats() {
    const seq = ++statsRequestSeq;
    const response = await sendToActiveTab({ type: 'NOSHORTS_GET_STATS' });
    if (seq !== statsRequestSeq) return;
    renderStats(response?.stats ?? null);
  }

  async function handleToggleChange(key, checked) {
    const seq = ++statsRequestSeq;
    const nextSettings = { ...currentSettings, [key]: checked };
    renderSettings(nextSettings);

    try {
      await chrome.storage.sync.set({ [key]: checked });
    } catch (err) {
      console.error('NoShorts: failed to save settings:', err);
    }

    // Apply immediately to the active YouTube tab and receive fresh exact counts
    const response = await sendToActiveTab({
      type: 'NOSHORTS_APPLY_SETTINGS',
      settings: nextSettings,
    });
    if (seq !== statsRequestSeq) return;
    renderStats(response?.stats ?? null);
  }

  async function init() {
    renderVersion();

    try {
      const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
      renderSettings(stored);
    } catch (err) {
      console.error('NoShorts: failed to load settings:', err);
      renderSettings(DEFAULT_SETTINGS);
    }

    await queryActiveTabStats();

    for (const [key, input] of Object.entries(inputs)) {
      if (!input) continue;
      input.addEventListener('change', () => {
        handleToggleChange(key, input.checked);
      });
    }

    if (chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== 'sync') return;
        const updated = { ...currentSettings };
        let changed = false;
        for (const [key, change] of Object.entries(changes)) {
          if (
            key in DEFAULT_SETTINGS &&
            typeof change?.newValue === 'boolean' &&
            change.newValue !== currentSettings[key]
          ) {
            updated[key] = change.newValue;
            changed = true;
          }
        }
        if (changed) {
          renderSettings(updated);
          queryActiveTabStats();
        }
      });
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    init();
  });
})();
