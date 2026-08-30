# Hukam Flow (Chrome Extension)

[![GitHub Release](https://img.shields.io/github/v/release/hellohukam/hukam-flow?color=8e44ad&logo=github)](https://github.com/hellohukam/hukam-flow/releases)
[![Manifest V3](https://img.shields.io/badge/Manifest-V3-success.svg)](https://developer.chrome.com/docs/extensions/develop/migrate/manifest-v3)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

An advanced batch automation browser extension built on Chrome Manifest V3 for automated prompt generation, workflow monitoring, and direct media asset downloading via a dedicated browser side panel.

---

## Key Features

- **Chrome Manifest V3 Architecture**: Modern service worker background scripts and isolated content script hooks.
- **Dedicated SidePanel UI**: Clean side-docked control panel with real-time prompt status, queuing, and activity logging.
- **Batch Processing & Auto-Runner**: Execute prompt queues with configurable delays and automatic asset capture.
- **Direct Asset Downloader**: Seamlessly downloads generated media outputs without interrupting the workflow.
- **Keyboard Shortcuts**:
  - `Alt + Shift + F`: Open / Close Hukam Flow Side Panel
  - `Alt + Shift + R`: Start / Pause Automation Queue

---

## Step-by-Step Developer Sideloading Guide

Follow these instructions to install Hukam Flow in Google Chrome or any Chromium-based browser (Brave, Edge, Opera, Vivaldi):

### 1. Download Extension Package
- Go to the [Releases](https://github.com/hellohukam/hukam-flow/releases) page and download `hukam-flow-v1.0.0.zip`.
- Extract the downloaded `.zip` file into a local folder on your machine (e.g., `Documents/hukam-flow`).

### 2. Enable Developer Mode in Chrome
1. Open Google Chrome.
2. In the address bar, navigate to `chrome://extensions/`.
3. Enable the **Developer mode** toggle in the top-right corner of the page.

### 3. Load Unpacked Extension
1. Click the **Load unpacked** button in the top-left toolbar.
2. Browse to and select the extracted `hukam-flow` directory (the folder containing `manifest.json`).
3. The **Hukam Flow — Waleed's Batch Automation** extension is now installed and active!

### 4. Pin and Launch
1. Click the **Extensions** (puzzle piece) icon in the Chrome toolbar.
2. Click the Pin icon next to **Hukam Flow**.
3. Press `Alt + Shift + F` or click the extension icon to dock and launch the side panel interface.

---

## Extension Structure

```
hukam-flow/
├── manifest.json         # Chrome Manifest V3 configuration
├── icons/                # Extension icon assets (16px, 32px, 48px, 128px)
├── sidepanel/            # Side panel HTML, CSS, and UI logic
│   ├── sidepanel.html
│   ├── sidepanel.css
│   └── sidepanel.js
└── src/                  # Background worker & content scripts
    ├── background.js     # Service worker
    ├── content.js        # Content script injection
    ├── flow-dom.js       # DOM observer & injector
    └── page-hook.js      # Page hook scripts
```

---

## Building / Packaging Release Asset

To create a deployable ZIP archive:

```powershell
Compress-Archive -Path manifest.json, icons, sidepanel, src -DestinationPath dist/hukam-flow-v1.0.0.zip -Force
```

---

## License & Author

Developed and maintained by [hellohukam](https://github.com/hellohukam). Released under the MIT License.
