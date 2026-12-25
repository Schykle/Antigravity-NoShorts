#!/usr/bin/env python3
"""
Automated test suite for NoShorts Chrome Extension.
Runs:
  1. Static & Manifest V3 / security / accessibility / asset checks.
  2. JavaScript syntax verification via macOS JavaScriptCore (jsc).
  3. Real Chromium headless integration tests for content.js + styles.css and popup.html + popup.js.
"""

import html.parser
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
JSC_BIN = "/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc"


def read_png_dimensions(path: Path) -> tuple[int, int]:
    with path.open("rb") as f:
        header = f.read(24)
    if header[:8] != b"\x89PNG\r\n\x1a\n" or header[12:16] != b"IHDR":
        raise ValueError(f"Not a valid PNG: {path}")
    return struct.unpack(">II", header[16:24])


def run_chrome_harness(html_content: str) -> dict:
    """Execute an HTML test harness in real headless Chromium and parse JSON output."""
    if not os.path.exists(CHROME_BIN):
        raise unittest.SkipTest("Google Chrome binary not found")

    tmpdir = Path(tempfile.mkdtemp(prefix="noshorts_chrome_test_"))
    try:
        html_path = tmpdir / "harness.html"
        profile_dir = tmpdir / "profile"
        html_path.write_text(html_content, encoding="utf-8")

        cmd = [
            CHROME_BIN,
            "--headless=new",
            "--disable-gpu",
            "--no-sandbox",
            "--disable-extensions",
            "--virtual-time-budget=8000",
            f"--user-data-dir={profile_dir}",
            "--dump-dom",
            f"file://{html_path}",
        ]
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=30,
        )
        if proc.returncode != 0:
            raise AssertionError(
                f"Chrome exited with code {proc.returncode}\nSTDERR:\n{proc.stderr}"
            )

        match = re.search(
            r'<pre id="__TEST_RESULT__">(.*?)</pre>',
            proc.stdout,
            flags=re.DOTALL,
        )
        if not match:
            raise AssertionError(
                f"Test result marker not found in Chrome output.\nSTDOUT:\n{proc.stdout[:2000]}\nSTDERR:\n{proc.stderr[:1000]}"
            )

        raw_json = (
            match.group(1)
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&amp;", "&")
            .replace("&quot;", '"')
        )
        return json.loads(raw_json)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


class StaticAndMV3Tests(unittest.TestCase):
    def test_manifest_v3_validity_and_least_privilege(self):
        manifest_path = ROOT / "manifest.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

        self.assertEqual(manifest.get("manifest_version"), 3)
        self.assertEqual(manifest.get("version"), "1.1.1")
        self.assertNotIn("browser_action", manifest)
        self.assertNotIn("page_action", manifest)
        self.assertNotIn("background", manifest)  # Extension needs no SW
        self.assertIn("action", manifest)
        self.assertIn("default_popup", manifest["action"])
        self.assertTrue((ROOT / manifest["action"]["default_popup"]).is_file())

        # Minimum Chrome version for CSS :has() and MV3 Promises
        min_ver = manifest.get("minimum_chrome_version")
        self.assertIsNotNone(min_ver, "minimum_chrome_version should be set")
        self.assertGreaterEqual(int(str(min_ver).split(".")[0]), 105)

        # Least privilege permissions
        self.assertEqual(manifest.get("permissions"), ["storage"])
        self.assertNotIn("host_permissions", manifest)

        # Content script files exist and target YouTube origins
        cs_list = manifest.get("content_scripts", [])
        self.assertEqual(len(cs_list), 1)
        cs = cs_list[0]
        self.assertEqual(cs.get("run_at"), "document_start")
        for expected_match in (
            "https://www.youtube.com/*",
            "https://m.youtube.com/*",
            "https://youtube.com/*",
        ):
            self.assertIn(expected_match, cs.get("matches", []))
        for rel in cs.get("css", []) + cs.get("js", []):
            self.assertTrue((ROOT / rel).is_file(), f"Missing content script asset: {rel}")

    def test_icons_exist_with_exact_dimensions(self):
        manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
        for section in (manifest.get("icons", {}), manifest.get("action", {}).get("default_icon", {})):
            self.assertTrue(section, "Icon map should not be empty")
            for size_str, rel_path in section.items():
                expected = int(size_str)
                icon_path = ROOT / rel_path
                self.assertTrue(icon_path.is_file(), f"Missing icon: {rel_path}")
                w, h = read_png_dimensions(icon_path)
                self.assertEqual((w, h), (expected, expected), f"Icon {rel_path} size mismatch")

    def test_security_and_mv3_js_practices(self):
        forbidden_patterns = [
            (r"\beval\s*\(", "eval() is forbidden by MV3 CSP"),
            (r"\bnew\s+Function\s*\(", "new Function() is forbidden by MV3 CSP"),
            (r"\.innerHTML\s*=", "innerHTML assignment risks XSS"),
            (r"\.outerHTML\s*=", "outerHTML assignment risks XSS"),
            (r"document\.write\s*\(", "document.write() is unsafe"),
            (r"\.then\s*\(", "Use async/await instead of .then() chains"),
        ]
        for js_file in (ROOT / "src" / "content.js", ROOT / "src" / "popup.js"):
            code = js_file.read_text(encoding="utf-8")
            for pattern, reason in forbidden_patterns:
                self.assertIsNone(
                    re.search(pattern, code),
                    f"{js_file.name}: {reason}",
                )

            # Verify valid JS syntax using JavaScriptCore (parse without executing)
            if os.path.exists(JSC_BIN):
                proc = subprocess.run(
                    [JSC_BIN, "-e", f"new Function({json.dumps(code)}); print('SYNTAX_OK');"],
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(
                    proc.returncode,
                    0,
                    f"JS syntax check failed for {js_file.name}: {proc.stdout} {proc.stderr}",
                )

    def test_popup_html_csp_and_accessibility(self):
        popup_html = (ROOT / "src" / "popup.html").read_text(encoding="utf-8")

        class HTMLInspector(html.parser.HTMLParser):
            def __init__(self):
                super().__init__()
                self.in_inline_script = False
                self.inline_script_text = []
                self.inline_handlers = []
                self.checkboxes = []
                self.has_version_id = False

            def handle_starttag(self, tag, attrs):
                attr_dict = dict(attrs)
                for k, v in attrs:
                    if k.lower().startswith("on"):
                        self.inline_handlers.append((tag, k))
                    if v and "javascript:" in v.lower():
                        self.inline_handlers.append((tag, k))
                if tag == "script" and "src" not in attr_dict:
                    self.in_inline_script = True
                if tag == "input" and attr_dict.get("type") == "checkbox":
                    self.checkboxes.append(attr_dict)
                if attr_dict.get("id") == "version-label":
                    self.has_version_id = True

            def handle_endtag(self, tag):
                if tag == "script":
                    self.in_inline_script = False

            def handle_data(self, data):
                if self.in_inline_script and data.strip():
                    self.inline_script_text.append(data.strip())

        inspector = HTMLInspector()
        inspector.feed(popup_html)

        self.assertEqual(inspector.inline_handlers, [], "No inline event handlers allowed")
        self.assertEqual(inspector.inline_script_text, [], "No inline scripts allowed")
        self.assertTrue(inspector.has_version_id, "Version label should have id='version-label' for dynamic population")
        self.assertEqual(len(inspector.checkboxes), 5)
        for cb in inspector.checkboxes:
            self.assertEqual(cb.get("role"), "switch", f"Checkbox {cb.get('id')} should have role='switch'")
        master = next((c for c in inspector.checkboxes if c.get("id") == "toggle-enabled"), None)
        self.assertIsNotNone(master)
        self.assertTrue(master.get("aria-label"), "Master switch input must have aria-label")

    def test_popup_css_modern_features(self):
        css = (ROOT / "src" / "popup.css").read_text(encoding="utf-8")
        self.assertIn("color-scheme:", css)
        self.assertIn("prefers-reduced-motion", css)

    def test_gitignore_excludes_python_cache(self):
        gitignore = (ROOT / ".gitignore").read_text(encoding="utf-8").splitlines()
        self.assertIn("__pycache__/", gitignore)
        self.assertIn("*.py[cod]", gitignore)


class ChromeContentScriptTests(unittest.TestCase):
    def test_content_script_and_styles_in_real_chrome(self):
        styles_css = (ROOT / "src" / "styles.css").read_text(encoding="utf-8")
        content_js = (ROOT / "src" / "content.js").read_text(encoding="utf-8")

        harness = f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<style>{styles_css}</style>
</head>
<body>
  <!-- 1. SIDEBAR (Desktop Expanded, Mini, Mobile Pivot) -->
  <nav id="guide">
    <ytd-guide-entry-renderer id="sb-home">
      <a id="endpoint" href="/" title="Home"><yt-formatted-string class="title">Home</yt-formatted-string></a>
    </ytd-guide-entry-renderer>
    <ytd-guide-entry-renderer id="sb-shorts">
      <a id="endpoint" href="/shorts" title="Shorts"><yt-formatted-string class="title">Shorts</yt-formatted-string></a>
    </ytd-guide-entry-renderer>
    <ytd-guide-entry-renderer id="sb-shorts-preceded-icon">
      <span aria-label="icon"></span>
      <a id="endpoint" title="Shorts"><yt-formatted-string class="title">Nav</yt-formatted-string></a>
    </ytd-guide-entry-renderer>
    <ytd-guide-entry-renderer id="sb-shorts-no-href">
      <a id="endpoint" role="link" title="Shorts"><yt-formatted-string class="title">Shorts</yt-formatted-string></a>
    </ytd-guide-entry-renderer>
    <ytd-mini-guide-entry-renderer id="sb-mini-shorts-inner-aria">
      <a id="endpoint" aria-label="Shorts"></a>
    </ytd-mini-guide-entry-renderer>
    <ytd-mini-guide-entry-renderer id="sb-mini-shorts" aria-label="Shorts">
      <a id="endpoint" href="/shorts" title="Shorts"><span class="title">Shorts</span></a>
    </ytd-mini-guide-entry-renderer>
    <ytd-mini-guide-entry-renderer id="sb-mini-subs" aria-label="Subscriptions">
      <a id="endpoint" href="/feed/subscriptions" title="Subscriptions"><span class="title">Subscriptions</span></a>
    </ytd-mini-guide-entry-renderer>
    <ytm-pivot-bar-item-renderer id="sb-mobile-shorts">
      <div class="pivot-shorts"></div>
      <div class="pivot-bar-item-title">Shorts</div>
    </ytm-pivot-bar-item-renderer>
  </nav>

  <!-- 2. FEED, SHELVES, CARDS, TABS & CHIPS -->
  <main id="content">
    <!-- Pure Shorts rich section -->
    <ytd-rich-section-renderer id="sec-shorts-only">
      <ytd-rich-shelf-renderer id="shelf-shorts" is-shorts>
        <h2 id="title">Shorts</h2>
        <ytm-shorts-lockup-view-model-v2 id="short-lockup-v2">
          <a href="/shorts/dQw4w9WgXcQ">Short 1</a>
        </ytm-shorts-lockup-view-model-v2>
      </ytd-rich-shelf-renderer>
    </ytd-rich-section-renderer>

    <!-- Pure Shorts grid-shelf-view-model (modern Search/Home Shorts shelf) -->
    <ytd-item-section-renderer id="item-sec-shorts-grid">
      <div id="contents">
        <grid-shelf-view-model id="grid-shelf-shorts-only">
          <shorts-lockup-view-model-v2 class="shortsLockupViewModelHost">
            <a href="/shorts/abc123DEF45">Grid Short</a>
          </shorts-lockup-view-model-v2>
        </grid-shelf-view-model>
      </div>
    </ytd-item-section-renderer>

    <!-- MIXED grid-shelf-view-model ("People also watched" with 1 normal video + 1 Short) -->
    <ytd-item-section-renderer id="item-sec-mixed">
      <div id="contents">
        <grid-shelf-view-model id="grid-shelf-mixed">
          <h2 class="yt-shelf-header-layout__title">People also watched</h2>
          <yt-lockup-view-model id="mixed-normal-video">
            <a href="/watch?v=normalVid123">Normal Video</a>
          </yt-lockup-view-model>
          <yt-lockup-view-model id="mixed-short-video">
            <a href="/shorts/mixShort123">Mixed Short</a>
          </yt-lockup-view-model>
        </grid-shelf-view-model>
      </div>
    </ytd-item-section-renderer>

    <!-- Section with BOTH a normal shelf and a Shorts shelf (sibling test) -->
    <ytd-rich-section-renderer id="sec-sibling-shelves">
      <ytd-rich-shelf-renderer id="shelf-normal">
        <h2 id="title">Breaking news</h2>
        <ytd-rich-item-renderer id="news-video"><a href="/watch?v=newsVid1234">News</a></ytd-rich-item-renderer>
      </ytd-rich-shelf-renderer>
      <ytd-reel-shelf-renderer id="shelf-sibling-reel">
        <a href="/shorts/reelVid1234">Reel</a>
      </ytd-reel-shelf-renderer>
    </ytd-rich-section-renderer>

    <!-- Channel home ytd-shelf-renderer with Shorts only -->
    <ytd-shelf-renderer id="channel-shorts-shelf">
      <h2 id="title">Shorts</h2>
      <ytm-shorts-lockup-view-model><a href="/shorts/chanShort12">Chan Short</a></ytm-shorts-lockup-view-model>
    </ytd-shelf-renderer>

    <!-- ytd-rich-shelf-renderer WITHOUT is-shorts attribute containing only Shorts -->
    <ytd-rich-section-renderer id="sec-rich-shelf-no-attr">
      <ytd-rich-shelf-renderer id="rich-shelf-no-attr">
        <ytm-shorts-lockup-view-model-v2><a href="/shorts/noAttrShrt1">No Attr Short</a></ytm-shorts-lockup-view-model-v2>
      </ytd-rich-shelf-renderer>
    </ytd-rich-section-renderer>

    <!-- Normal shelf containing a regular video whose h2 title is literally "Shorts" -->
    <ytd-shelf-renderer id="shelf-regular-titled-shorts">
      <h2 id="shelf-heading-featured">Featured</h2>
      <ytd-video-renderer id="card-video-titled-shorts">
        <a href="/watch?v=shortsDoc12"><h2>Shorts</h2></a>
      </ytd-video-renderer>
    </ytd-shelf-renderer>

    <!-- ytd-item-section-renderer with a nested reel shelf inside a non-direct wrapper alongside a regular video -->
    <ytd-item-section-renderer id="item-sec-nested-reel">
      <div id="contents">
        <div id="item-sec-nested-wrapper">
          <ytd-video-renderer id="item-sec-nested-regular"><a href="/watch?v=nestedReg12">Regular</a></ytd-video-renderer>
          <ytd-reel-shelf-renderer id="item-sec-nested-reel-shelf"><a href="/shorts/nestedShrt1">Nested Reel</a></ytd-reel-shelf-renderer>
        </div>
      </div>
    </ytd-item-section-renderer>

    <!-- ytd-rich-grid-slim-media: Shorts vs Playables -->
    <ytd-rich-grid-slim-media id="slim-media-short">
      <a href="/shorts/slimShort12">Slim Short</a>
    </ytd-rich-grid-slim-media>
    <ytd-rich-grid-slim-media id="slim-media-playable">
      <a href="/playables/game123">Playable Game</a>
    </ytd-rich-grid-slim-media>

    <!-- Live Search: ytd-item-section-renderer with channel card (no /watch) + Shorts grid-shelf-view-model -->
    <ytd-item-section-renderer id="item-sec-channel-plus-shorts">
      <div id="contents">
        <ytd-channel-renderer id="search-channel-card">
          <a href="/@NickDiGiovanni">Nick DiGiovanni</a>
        </ytd-channel-renderer>
        <grid-shelf-view-model id="search-channel-shorts-shelf">
          <yt-section-header-view-model>
            <yt-shelf-header-layout>Shorts</yt-shelf-header-layout>
          </yt-section-header-view-model>
          <ytm-shorts-lockup-view-model-v2>
            <a href="/shorts/nickShort12">Short</a>
          </ytm-shorts-lockup-view-model-v2>
        </grid-shelf-view-model>
      </div>
    </ytd-item-section-renderer>

    <!-- Live Watch description false-positive trap (Video details uses yt-shelf-header-layout) -->
    <ytd-structured-description-content-renderer>
      <ytd-item-section-renderer id="desc-video-details">
        <yt-linear-layout-view-model>
          <yt-section-header-view-model>
            <yt-shelf-header-layout>Video details</yt-shelf-header-layout>
          </yt-section-header-view-model>
        </yt-linear-layout-view-model>
      </ytd-item-section-renderer>
    </ytd-structured-description-content-renderer>

    <!-- Live regular yt-lockup-view-model with non-Shorts badge-shape elements -->
    <yt-lockup-view-model id="card-lockup-regular-badges">
      <a href="/watch?v=regBadges12">Regular Video with Badges</a>
      <yt-thumbnail-badge-view-model>
        <badge-shape>8:11</badge-shape>
      </yt-thumbnail-badge-view-model>
      <yt-thumbnail-badge-view-model>
        <badge-shape>New</badge-shape>
      </yt-thumbnail-badge-view-model>
      <yt-thumbnail-badge-view-model>
        <badge-shape>CC</badge-shape>
      </yt-thumbnail-badge-view-model>
    </yt-lockup-view-model>

    <!-- Individual video cards (normal vs Short) -->
    <ytd-rich-item-renderer id="card-normal-video">
      <a href="/watch?v=regular1234">Regular Video</a>
    </ytd-rich-item-renderer>
    <ytd-rich-item-renderer id="card-spoofed-domain">
      <a href="https://evil-youtube.com/shorts/dQw4w9WgXcQ">External Link</a>
    </ytd-rich-item-renderer>
    <ytd-video-renderer id="card-search-short">
      <a href="/shorts/searchShrt1">Search Short</a>
    </ytd-video-renderer>
    <yt-lockup-view-model id="card-lockup-badge-short">
      <a href="/watch?v=badgeShort1">Badge Short</a>
      <yt-thumbnail-overlay-badge-view-model>
        <badge-shape aria-label="Shorts">Shorts</badge-shape>
      </yt-thumbnail-overlay-badge-view-model>
    </yt-lockup-view-model>
    <ytm-rich-item-renderer id="card-mobile-short">
      <ytm-thumbnail-overlay-time-status-renderer data-style="SHORTS"></ytm-thumbnail-overlay-time-status-renderer>
      <a href="/shorts/mobShort123">Mobile Short</a>
    </ytm-rich-item-renderer>
    <ytm-rich-item-renderer id="card-mobile-normal">
      <a href="/watch?v=mobNormal12">Mobile Normal</a>
    </ytm-rich-item-renderer>

    <!-- Channel tabs & chips -->
    <yt-tab-shape id="tab-videos" tab-title="Videos">Videos</yt-tab-shape>
    <yt-tab-shape id="tab-shorts" tab-title="Shorts">Shorts</yt-tab-shape>
    <yt-chip-cloud-chip-renderer id="chip-all"><chip-shape>All</chip-shape></yt-chip-cloud-chip-renderer>
    <yt-chip-cloud-chip-renderer id="chip-shorts"><chip-shape>Shorts</chip-shape></yt-chip-cloud-chip-renderer>
    <ytm-chip-cloud-chip-renderer id="chip-mobile-shorts">Shorts</ytm-chip-cloud-chip-renderer>

    <!-- Generic list item OUTSIDE popup menu (must NOT be hidden!) -->
    <section id="page-list">
      <yt-list-item-view-model id="non-menu-short-film">My Short Film Documentary</yt-list-item-view-model>
    </section>

    <!-- Save to playlist dialog (must NOT hide user playlist named "Short Films"!) -->
    <ytd-popup-container id="popup-root">
      <ytd-add-to-playlist-renderer>
        <yt-list-item-view-model id="playlist-short-films">Short Films</yt-list-item-view-model>
      </ytd-add-to-playlist-renderer>

      <!-- Search filter dialog (must NOT hide "Short (< 4 minutes)"!) -->
      <ytd-search-filter-group-renderer>
        <yt-list-item-view-model id="filter-duration-short">Short (&lt; 4 minutes)</yt-list-item-view-model>
      </ytd-search-filter-group-renderer>

      <!-- 3-dot sheet menu -->
      <yt-sheet-view-model id="sheet-menu">
        <yt-list-item-view-model id="menu-remix-short">Remix into a Short</yt-list-item-view-model>
        <yt-list-item-view-model id="menu-keyboard-shortcuts">Keyboard shortcuts</yt-list-item-view-model>
        <yt-list-item-view-model id="menu-recycled" aria-hidden="false">Create a Short</yt-list-item-view-model>
        <yt-list-item-view-model id="menu-preexisting-aria" aria-hidden="true">Show fewer Shorts</yt-list-item-view-model>
        <yt-list-item-view-model id="menu-duration-filter-in-sheet">Short (&lt; 4 min)</yt-list-item-view-model>
      </yt-sheet-view-model>

      <!-- Live nested ViewModel 3-dot sheet menu -->
      <tp-yt-iron-dropdown>
        <yt-sheet-view-model>
          <yt-contextual-sheet-layout>
            <yt-list-view-model>
              <yt-list-item-view-model id="live-menu-queue" role="presentation">
                <button role="menuitem">Add to queue</button>
              </yt-list-item-view-model>
              <yt-list-item-view-model id="live-menu-remix" role="presentation">
                <button role="menuitem">Remix into a Short</button>
              </yt-list-item-view-model>
            </yt-list-view-model>
          </yt-contextual-sheet-layout>
        </yt-sheet-view-model>
      </tp-yt-iron-dropdown>

      <!-- Classic Polymer menu -->
      <ytd-menu-popup-renderer>
        <ytd-menu-service-item-renderer id="menu-fewer-shorts">Show fewer Shorts</ytd-menu-service-item-renderer>
        <ytd-menu-service-item-renderer id="menu-save">Save to Watch later</ytd-menu-service-item-renderer>
      </ytd-menu-popup-renderer>
    </ytd-popup-container>

    <!-- Video player + right-click context menu -->
    <div class="html5-video-player" id="player">
      <div class="ytp-play-progress" id="progress-bar" style="transform: scaleX(0.1)"></div>
      <span class="ytp-time-display" id="time-display">0:01</span>
      <div class="ytp-contextmenu">
        <div class="ytp-menuitem" id="ytp-copy-url">Copy video URL</div>
        <div class="ytp-menuitem" id="ytp-create-short">Create a Short</div>
        <div class="ytp-menuitem" id="ytp-shortcuts">Keyboard shortcuts</div>
      </div>
    </div>

    <!-- Links for click-redirect testing -->
    <a id="link-valid-short" href="/shorts/dQw4w9WgXcQ?t=5">Watch Short</a>
  </main>

  <pre id="__TEST_RESULT__"></pre>

  <script>
    // Under Chrome --headless --virtual-time-budget, Chromium skips BeginMainFrame after initial load;
    // pump 60Hz animation frames on the virtual clock so requestAnimationFrame callbacks execute deterministically.
    window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16);

    // Mock Chrome Extension APIs before loading content.js
    const storageData = {{
      enabled: true,
      hideSidebar: true,
      hideFeed: true,
      hideContextMenus: true,
      redirectShorts: true,
    }};
    const storageListeners = [];
    const messageListeners = [];

    window.chrome = {{
      runtime: {{
        id: 'noshorts-test-id',
        onMessage: {{
          addListener(fn) {{ messageListeners.push(fn); }},
        }},
      }},
      storage: {{
        sync: {{
          get(defaults, cb) {{
            const res = {{ ...defaults, ...storageData }};
            if (typeof cb === 'function') {{ cb(res); return; }}
            return Promise.resolve(res);
          }},
          set(obj, cb) {{
            const changes = {{}};
            for (const [k, v] of Object.entries(obj)) {{
              changes[k] = {{ oldValue: storageData[k], newValue: v }};
              storageData[k] = v;
            }}
            storageListeners.forEach(fn => fn(changes, 'sync'));
            if (typeof cb === 'function') {{ cb(); return; }}
            return Promise.resolve();
          }},
        }},
        onChanged: {{
          addListener(fn) {{ storageListeners.push(fn); }},
        }},
      }},
    }};

    // Intercept redirects via a hook exposed only if needed; we also test URL helper via test hook or location spy
    window.__NOSHORTS_TEST_MODE__ = true;
    window.__redirectLog = [];
  </script>
  <script>{content_js}</script>
  <script>
    (async () => {{
      const results = {{ passed: [], failed: [] }};
      try {{
      function assert(name, cond, detail = '') {{
        if (cond) results.passed.push(name);
        else results.failed.push({{ name, detail }});
      }}
      function isHidden(id) {{
        const el = document.getElementById(id);
        return el && getComputedStyle(el).display === 'none';
      }}
      function waitFrames(n = 3) {{
        return new Promise(resolve => setTimeout(resolve, Math.max(250, n * 60)));
      }}
      function sendMsg(msg, sender = {{ id: 'noshorts-test-id' }}) {{
        let resp = null;
        for (const fn of messageListeners) {{
          fn(msg, sender, (r) => {{ resp = r; }});
        }}
        return resp;
      }}
      function sendMsgRaw(msg, sender) {{
        let resp = null;
        for (const fn of messageListeners) {{
          fn(msg, sender, (r) => {{ resp = r; }});
        }}
        return resp;
      }}

      await waitFrames(4);

      // 1. Sidebar checks
      assert('sidebar hides desktop Shorts', isHidden('sb-shorts'));
      assert('sidebar hides Shorts entry preceded by icon aria-label', isHidden('sb-shorts-preceded-icon'));
      assert('sidebar hides live expanded Shorts entry without href', isHidden('sb-shorts-no-href'));
      assert('sidebar hides live mini Shorts entry with inner endpoint aria-label', isHidden('sb-mini-shorts-inner-aria'));
      assert('sidebar hides mini Shorts', isHidden('sb-mini-shorts'));
      assert('sidebar hides mobile pivot Shorts', isHidden('sb-mobile-shorts'));
      assert('sidebar preserves Home', !isHidden('sb-home'));
      assert('sidebar preserves mini Subs', !isHidden('sb-mini-subs'));

      // 2. Shelves & false positives
      assert('hides pure Shorts rich section', isHidden('sec-shorts-only'));
      assert('hides pure Shorts shelf', isHidden('shelf-shorts'));
      assert('hides pure Shorts grid-shelf-view-model wrapper', isHidden('item-sec-shorts-grid'));
      assert('hides channel ytd-shelf-renderer Shorts', isHidden('channel-shorts-shelf'));
      assert('hides ytd-rich-shelf-renderer without is-shorts attr', isHidden('rich-shelf-no-attr'));
      assert('hides section wrapping ytd-rich-shelf-renderer without is-shorts attr', isHidden('sec-rich-shelf-no-attr'));
      assert('preserves normal shelf containing video titled "Shorts"', !isHidden('shelf-regular-titled-shorts'));
      assert('preserves regular video titled "Shorts"', !isHidden('card-video-titled-shorts'));
      assert('preserves item-section-renderer with nested reel shelf and regular video', !isHidden('item-sec-nested-reel'));
      assert('preserves regular video beside nested reel shelf', !isHidden('item-sec-nested-regular'));
      assert('hides nested reel shelf inside item-section-renderer', isHidden('item-sec-nested-reel-shelf'));

      assert('preserves mixed grid-shelf-view-model container', !isHidden('grid-shelf-mixed'));
      assert('preserves mixed item-section-renderer wrapper', !isHidden('item-sec-mixed'));
      assert('preserves normal video inside mixed shelf', !isHidden('mixed-normal-video'));
      assert('hides Short inside mixed shelf', isHidden('mixed-short-video'));

      assert('preserves section with sibling non-Shorts shelf', !isHidden('sec-sibling-shelves'));
      assert('preserves non-Shorts sibling shelf', !isHidden('shelf-normal'));
      assert('hides Shorts sibling reel shelf', isHidden('shelf-sibling-reel'));

      // 3. Individual video cards (desktop + mobile)
      assert('preserves normal desktop card', !isHidden('card-normal-video'));
      assert('does NOT false-positive on spoofed domain evil-youtube.com/shorts', !isHidden('card-spoofed-domain'));
      assert('hides search Short card', isHidden('card-search-short'));
      assert('hides lockup card with Shorts badge', isHidden('card-lockup-badge-short'));
      assert('hides mobile Short card with data-style=SHORTS', isHidden('card-mobile-short'));
      assert('preserves mobile normal card', !isHidden('card-mobile-normal'));
      assert('hides ytd-rich-grid-slim-media with /shorts/ link', isHidden('slim-media-short'));
      assert('preserves ytd-rich-grid-slim-media Playable card', !isHidden('slim-media-playable'));
      assert('preserves Search item-section with channel card and Shorts shelf', !isHidden('item-sec-channel-plus-shorts'));
      assert('preserves Search channel card beside Shorts shelf', !isHidden('search-channel-card'));
      assert('hides Search Shorts grid-shelf beside channel card', isHidden('search-channel-shorts-shelf'));
      assert('preserves Watch description Video details section', !isHidden('desc-video-details'));
      assert('preserves regular yt-lockup-view-model with non-Shorts badges', !isHidden('card-lockup-regular-badges'));

      // 4. Tabs & chips
      assert('preserves Videos tab', !isHidden('tab-videos'));
      assert('hides Shorts tab', isHidden('tab-shorts'));
      assert('preserves All chip', !isHidden('chip-all'));
      assert('hides desktop Shorts chip', isHidden('chip-shorts'));
      assert('hides mobile Shorts chip', isHidden('chip-mobile-shorts'));

      // 5. Context menus & false positives
      assert('hides Remix into a Short menu item', isHidden('menu-remix-short'));
      assert('hides Create a Short menu item', isHidden('menu-recycled'));
      assert('hides Show fewer Shorts menu item', isHidden('menu-fewer-shorts'));
      assert('hides player Create a Short item', isHidden('ytp-create-short'));

      assert('preserves Keyboard shortcuts in sheet', !isHidden('menu-keyboard-shortcuts'));
      assert('preserves Keyboard shortcuts in player', !isHidden('ytp-shortcuts'));
      assert('preserves Copy video URL in player', !isHidden('ytp-copy-url'));
      assert('preserves Save to Watch later', !isHidden('menu-save'));
      assert('preserves non-menu yt-list-item-view-model ("My Short Film")', !isHidden('non-menu-short-film'));
      assert('preserves user playlist "Short Films" in add-to-playlist', !isHidden('playlist-short-films'));
      assert('preserves search filter "Short (< 4 minutes)"', !isHidden('filter-duration-short'));
      assert('preserves duration filter "Short (< 4 min)" in sheet', !isHidden('menu-duration-filter-in-sheet'));
      assert('preserves live ViewModel menu item "Add to queue"', !isHidden('live-menu-queue'));
      assert('hides live ViewModel menu item "Remix into a Short"', isHidden('live-menu-remix'));

      // 6. Polymer/Lit menu recycling + aria-hidden restoration
      const recycled = document.getElementById('menu-recycled');
      recycled.textContent = 'Share video';
      await waitFrames(5);
      assert('recycled menu item becomes visible when text changes', !isHidden('menu-recycled'));
      assert('recycled menu item restores original aria-hidden="false"', recycled.getAttribute('aria-hidden') === 'false', 'got: ' + recycled.getAttribute('aria-hidden'));

      // 7. Stats & sender validation
      const unauthorizedResp = sendMsg({{ type: 'NOSHORTS_GET_STATS' }}, {{ id: 'evil-ext-id' }});
      assert('rejects message from unknown sender ID', unauthorizedResp === null);
      assert('rejects message with undefined sender', sendMsgRaw({{ type: 'NOSHORTS_GET_STATS' }}, undefined) === null);
      assert('rejects message with missing sender.id', sendMsgRaw({{ type: 'NOSHORTS_GET_STATS' }}, {{}}) === null);
      assert('rejects message originating from a tab sender', sendMsgRaw({{ type: 'NOSHORTS_GET_STATS' }}, {{ id: 'noshorts-test-id', tab: {{ id: 1 }} }}) === null);

      const statsResp = sendMsg({{ type: 'NOSHORTS_GET_STATS' }});
      assert('returns positive sidebar stats', statsResp && statsResp.stats.sidebar === 6, JSON.stringify(statsResp));
      assert('returns positive feed stats', statsResp && statsResp.stats.feed >= 8, JSON.stringify(statsResp));
      assert('returns positive menu stats', statsResp && statsResp.stats.menus >= 3, JSON.stringify(statsResp));

      // 8. Live pause/unpause via NOSHORTS_APPLY_SETTINGS & pre-existing aria-hidden preservation
      const pauseResp = sendMsg({{
        type: 'NOSHORTS_APPLY_SETTINGS',
        settings: {{ ...storageData, enabled: false }},
      }});
      assert('pause restores sidebar Shorts', !isHidden('sb-shorts'));
      assert('pause restores feed Shorts', !isHidden('sec-shorts-only'));
      assert('pause preserves pre-existing aria-hidden="true"', document.getElementById('menu-preexisting-aria').getAttribute('aria-hidden') === 'true');
      assert('pause reports 0 hidden stats', pauseResp && pauseResp.stats.sidebar === 0 && pauseResp.stats.feed === 0 && pauseResp.stats.menus === 0, JSON.stringify(pauseResp));

      // Re-enable
      sendMsg({{
        type: 'NOSHORTS_APPLY_SETTINGS',
        settings: {{ ...storageData, enabled: true }},
      }});
      assert('re-enable hides sidebar Shorts again', isHidden('sb-shorts'));

      // 8b. Independent category toggles (sidebar OFF keeps feed hidden)
      sendMsg({{
        type: 'NOSHORTS_APPLY_SETTINGS',
        settings: {{ ...storageData, enabled: true, hideSidebar: false }},
      }});
      assert('hideSidebar=false restores sidebar Shorts', !isHidden('sb-shorts'));
      assert('hideSidebar=false keeps feed Shorts hidden', isHidden('sec-shorts-only'));

      sendMsg({{
        type: 'NOSHORTS_APPLY_SETTINGS',
        settings: {{ ...storageData, enabled: true, hideSidebar: true }},
      }});

      // 8c. Recycled single-child item-section gaining a second child restores wrapper
      const itemSecContents = document.querySelector('#item-sec-shorts-grid > #contents');
      const extraVid = document.createElement('ytd-video-renderer');
      extraVid.id = 'added-regular-vid';
      const extraLink = document.createElement('a');
      extraLink.setAttribute('href', '/watch?v=addedReg123');
      extraLink.textContent = 'Added Regular Video';
      extraVid.appendChild(extraLink);
      itemSecContents.appendChild(extraVid);
      await waitFrames(4);
      assert('item-section wrapper restored when a regular video sibling is added', !isHidden('item-sec-shorts-grid'));
      assert('added regular video sibling is visible', !isHidden('added-regular-vid'));
      assert('Shorts grid shelf itself remains hidden', isHidden('grid-shelf-shorts-only'));

      // 9. URL redirect helper tests (exposed only when __NOSHORTS_TEST_MODE__ is set)
      const api = window.__NOSHORTS_TEST_API__;
      assert('test API exposed in test mode', Boolean(api));
      if (api) {{
        assert('redirects standard 11-char Short ID', api.computeShortsRedirectUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ', 'https://www.youtube.com') === '/watch?v=dQw4w9WgXcQ');
        assert('preserves query params and hash on redirect', api.computeShortsRedirectUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ?t=15&feature=share#comments', 'https://www.youtube.com') === '/watch?t=15&feature=share&v=dQw4w9WgXcQ#comments');
        assert('redirects trailing-slash Short ID', api.computeShortsRedirectUrl('https://m.youtube.com/shorts/dQw4w9WgXcQ/', 'https://m.youtube.com') === '/watch?v=dQw4w9WgXcQ');
        assert('redirects bare /shorts hub to /', api.computeShortsRedirectUrl('https://www.youtube.com/shorts/', 'https://www.youtube.com') === '/');
        assert('redirects official https://youtube.com Short link from www', api.computeShortsRedirectUrl('https://youtube.com/shorts/dQw4w9WgXcQ?si=xyz', 'https://www.youtube.com') === '/watch?si=xyz&v=dQw4w9WgXcQ');
        assert('redirects official https://m.youtube.com Short link from www', api.computeShortsRedirectUrl('https://m.youtube.com/shorts/dQw4w9WgXcQ', 'https://www.youtube.com') === '/watch?v=dQw4w9WgXcQ');
        assert('rejects http:// downgrade YouTube Short link from https', api.computeShortsRedirectUrl('http://youtube.com/shorts/dQw4w9WgXcQ', 'https://www.youtube.com') === null);
        assert('rejects protocol-relative external Short URL', api.computeShortsRedirectUrl('//evil.example/shorts/dQw4w9WgXcQ', 'https://www.youtube.com') === null);
        assert('rejects spoofed domain evil-youtube.com redirect', api.computeShortsRedirectUrl('https://evil-youtube.com/shorts/dQw4w9WgXcQ', 'https://www.youtube.com') === null);
        assert('does NOT redirect non-video subpath /shorts/subscriptions', api.computeShortsRedirectUrl('https://www.youtube.com/shorts/subscriptions', 'https://www.youtube.com') === null);
        assert('does NOT redirect channel /@user/shorts', api.computeShortsRedirectUrl('https://www.youtube.com/@ChannelName/shorts', 'https://www.youtube.com') === null);
        assert('blocks cross-origin open redirect', api.computeShortsRedirectUrl('https://evil.example/shorts/dQw4w9WgXcQ', 'https://www.youtube.com') === null);

        // 9b. Polymer yt-navigate-start detail URL extraction
        assert('extracts direct detail.url', api.extractNavigateTargetUrl({{ url: '/shorts/dQw4w9WgXcQ' }}) === '/shorts/dQw4w9WgXcQ');
        assert('extracts webCommandMetadata.url', api.extractNavigateTargetUrl({{ endpoint: {{ commandMetadata: {{ webCommandMetadata: {{ url: '/shorts/dQw4w9WgXcQ' }} }} }} }}) === '/shorts/dQw4w9WgXcQ');
        assert('extracts reelWatchEndpoint.videoId', api.extractNavigateTargetUrl({{ endpoint: {{ reelWatchEndpoint: {{ videoId: 'dQw4w9WgXcQ' }} }} }}) === '/shorts/dQw4w9WgXcQ');
        assert('rejects invalid non-11-char reelWatchEndpoint.videoId', api.extractNavigateTargetUrl({{ endpoint: {{ reelWatchEndpoint: {{ videoId: 'short' }} }} }}) === undefined);

        // 10. Performance: player style & time-display mutations must NOT trigger scans
        const scansBefore = api.getScanCount();
        const prog = document.getElementById('progress-bar');
        const timeEl = document.getElementById('time-display');
        for (let i = 0; i < 10; i++) {{
          prog.style.transform = `scaleX(${{0.1 + i * 0.05}})`;
          timeEl.firstChild.nodeValue = `0:0${{i + 2}}`;
        }}
        await new Promise(r => setTimeout(r, 200));
        await waitFrames(3);
        const scansAfter = api.getScanCount();
        assert('player progress style & timer mutations do NOT trigger scans', scansAfter === scansBefore, `before=${{scansBefore}} after=${{scansAfter}}`);

        // 11. Extension context invalidation disconnects MutationObserver
        const scansBeforeInv = api.getScanCount();
        delete window.chrome.runtime.id;
        const dummy = document.createElement('div');
        dummy.textContent = 'after invalidation';
        document.body.appendChild(dummy);
        await new Promise(r => setTimeout(r, 200));
        await waitFrames(3);
        const scansAfterInv = api.getScanCount();
        assert('invalidated context disconnects MutationObserver (no new scans)', scansAfterInv === scansBeforeInv, `before=${{scansBeforeInv}} after=${{scansAfterInv}}`);
      }}

      }} catch (err) {{
        results.failed.push({{ name: 'unhandled_harness_error', detail: String(err && err.stack || err) }});
      }}
      document.getElementById('__TEST_RESULT__').textContent = JSON.stringify(results);
    }})();
  </script>
</body>
</html>"""

        res = run_chrome_harness(harness)
        if res["failed"]:
            self.fail("Chrome content tests failed:\n" + json.dumps(res["failed"], indent=2))
        self.assertGreaterEqual(len(res["passed"]), 35)


class ChromePopupTests(unittest.TestCase):
    def test_popup_ui_and_interactions_in_real_chrome(self):
        popup_html = (ROOT / "src" / "popup.html").read_text(encoding="utf-8")
        popup_css = (ROOT / "src" / "popup.css").read_text(encoding="utf-8")
        popup_js = (ROOT / "src" / "popup.js").read_text(encoding="utf-8")
        manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))

        # Inline CSS and mock chrome APIs before popup.js
        mock_and_runner = f"""
<style>{popup_css}</style>
<script>
  const __errors = [];
  window.addEventListener('error', e => __errors.push(e.message));
  window.addEventListener('unhandledrejection', e => __errors.push(String(e.reason)));

  let __tabMode = 'youtube';
  const __sendDelays = [];
  const __storage = {{
    enabled: true,
    hideSidebar: true,
    hideFeed: true,
    hideContextMenus: true,
    redirectShorts: true,
  }};
  const __storageListeners = [];
  const __sentMessages = [];

  window.chrome = {{
    runtime: {{
      getManifest() {{ return {{ version: {json.dumps(manifest['version'])} }}; }},
    }},
    storage: {{
      sync: {{
        async get(defaults) {{ return {{ ...defaults, ...__storage }}; }},
        async set(obj) {{
          const changes = {{}};
          for (const [k, v] of Object.entries(obj)) {{
            changes[k] = {{ oldValue: __storage[k], newValue: v }};
            __storage[k] = v;
          }}
          __storageListeners.forEach(fn => fn(changes, 'sync'));
        }},
      }},
      onChanged: {{
        addListener(fn) {{ __storageListeners.push(fn); }},
      }},
    }},
    tabs: {{
      async query() {{ return [{{ id: 42 }}]; }},
      async sendMessage(tabId, msg) {{
        __sentMessages.push({{ tabId, msg }});
        if (__tabMode === 'non-youtube') {{
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }}
        const active = msg.settings ? msg.settings.enabled : __storage.enabled;
        const sb = active && (msg.settings ? msg.settings.hideSidebar : __storage.hideSidebar) ? 2 : 0;
        const fd = active && (msg.settings ? msg.settings.hideFeed : __storage.hideFeed) ? 7 : 0;
        const mn = active && (msg.settings ? msg.settings.hideContextMenus : __storage.hideContextMenus) ? 1 : 0;
        const delay = __sendDelays.length > 0 ? __sendDelays.shift() : 0;
        if (delay > 0) {{
          await new Promise(r => setTimeout(r, delay));
        }}
        return {{ stats: {{ sidebar: sb, feed: fd, menus: mn }} }};
      }},
    }},
  }};
</script>
"""
        # Replace stylesheet link and popup.js script tag with inline test harness versions
        modified = popup_html.replace(
            '<link rel="stylesheet" href="popup.css" />',
            mock_and_runner,
        ).replace(
            '<script src="popup.js"></script>',
            f"""<pre id="__TEST_RESULT__"></pre>
<script>{popup_js}</script>
<script>
  window.addEventListener('DOMContentLoaded', () => {{
    setTimeout(async () => {{
      const results = {{ passed: [], failed: [] }};
      function assert(name, cond, detail = '') {{
        if (cond) results.passed.push(name);
        else results.failed.push({{ name, detail }});
      }}
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      await sleep(80);

      // 1. Dynamic version & initial stats
      assert('populates version from manifest', document.getElementById('version-label')?.textContent === 'v{manifest["version"]}', document.getElementById('version-label')?.textContent);
      assert('renders initial sidebar stat', document.getElementById('stat-sidebar').textContent === '2');
      assert('renders initial feed stat', document.getElementById('stat-feed').textContent === '7');
      assert('renders initial menus stat', document.getElementById('stat-menus').textContent === '1');
      assert('renders total count note', document.getElementById('tab-note').textContent.includes('10 Shorts elements hidden'));

      // 2. Master toggle OFF disables sub-inputs & sets inert
      const enabledToggle = document.getElementById('toggle-enabled');
      enabledToggle.checked = false;
      enabledToggle.dispatchEvent(new Event('change'));
      await sleep(80);

      assert('paused sets is-disabled class', document.getElementById('app').classList.contains('is-disabled'));
      assert('paused disables sub-toggle inputs', document.getElementById('toggle-sidebar').disabled === true);
      assert('paused sets controls inert', document.getElementById('controls').inert === true);
      assert('paused updates status label', document.getElementById('status-label').textContent === 'Paused');
      assert('paused updates tab note', document.getElementById('tab-note').textContent === 'NoShorts is paused', document.getElementById('tab-note').textContent);
      assert('paused updates stats to 0', document.getElementById('stat-feed').textContent === '0');

      // 3. Re-enable & toggle hideFeed OFF
      enabledToggle.checked = true;
      enabledToggle.dispatchEvent(new Event('change'));
      await sleep(80);
      assert('re-enable unlocks sub-toggle inputs', document.getElementById('toggle-sidebar').disabled === false);
      assert('re-enable removes inert', document.getElementById('controls').inert === false);

      const feedToggle = document.getElementById('toggle-feed');
      feedToggle.checked = false;
      feedToggle.dispatchEvent(new Event('change'));
      await sleep(80);
      assert('toggling feed OFF persists to storage', __storage.hideFeed === false);
      assert('toggling feed OFF sends apply settings message', __sentMessages.some(m => m.msg.type === 'NOSHORTS_APPLY_SETTINGS'));
      assert('toggling feed OFF updates feed stat to 0', document.getElementById('stat-feed').textContent === '0');

      // 4. Non-YouTube tab graceful error handling (no unhandled rejections)
      __tabMode = 'non-youtube';
      const sbToggle = document.getElementById('toggle-sidebar');
      sbToggle.checked = false;
      sbToggle.dispatchEvent(new Event('change'));
      await sleep(80);
      assert('non-YouTube tab renders dash placeholders', document.getElementById('stat-sidebar').textContent === '—');
      assert('non-YouTube tab shows helpful note', document.getElementById('tab-note').textContent === 'Open YouTube to view hidden counts');

      // 5. External storage.onChanged syncs popup UI
      __storageListeners.forEach(fn => fn({{ hideFeed: {{ oldValue: false, newValue: true }} }}, 'sync'));
      await sleep(30);
      assert('external storage change updates checkbox', document.getElementById('toggle-feed').checked === true);

      // 6. Rapid double toggle ignores stale out-of-order response
      __tabMode = 'youtube';
      __storage.hideSidebar = true;
      __storage.hideFeed = true;
      __storageListeners.forEach(fn => fn({{ hideSidebar: {{ oldValue: false, newValue: true }} }}, 'sync'));
      await sleep(40);
      __sendDelays.push(150, 10);
      feedToggle.checked = false;
      feedToggle.dispatchEvent(new Event('change'));
      feedToggle.checked = true;
      feedToggle.dispatchEvent(new Event('change'));
      await sleep(260);
      assert('rapid double toggle ignores stale first response', document.getElementById('stat-feed').textContent === '7', 'got: ' + document.getElementById('stat-feed').textContent);

      // 7. External storage.onChanged turning enabled=false refreshes stats and tab note
      __storage.enabled = false;
      __storageListeners.forEach(fn => fn({{ enabled: {{ oldValue: true, newValue: false }} }}, 'sync'));
      await sleep(60);
      assert('external pause refreshes tab note to paused', document.getElementById('tab-note').textContent === 'NoShorts is paused', 'got: ' + document.getElementById('tab-note').textContent);
      assert('external pause refreshes stats to 0', document.getElementById('stat-feed').textContent === '0', 'got: ' + document.getElementById('stat-feed').textContent);

      assert('zero uncaught errors or promise rejections', __errors.length === 0, JSON.stringify(__errors));

      document.getElementById('__TEST_RESULT__').textContent = JSON.stringify(results);
    }}, 50);
  }});
</script>""",
        )

        res = run_chrome_harness(modified)
        if res["failed"]:
            self.fail("Chrome popup tests failed:\n" + json.dumps(res["failed"], indent=2))
        self.assertGreaterEqual(len(res["passed"]), 16)


if __name__ == "__main__":
    unittest.main(verbosity=2)
