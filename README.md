# Hukam Flow

[![Manifest V3](https://img.shields.io/badge/Manifest-V3-success.svg)](https://developer.chrome.com/docs/extensions/develop/migrate/manifest-v3)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Google%20Flow-blue.svg)](https://flow.google.com)
[![Build Status](https://img.shields.io/badge/Tests-Passing-brightgreen.svg)](scripts/test.js)

**Hukam Flow** is an open-source browser-based workflow automation tool designed to help creators and developers run, monitor, and manage repetitive AI workflows at scale.

Built specifically for Google Flow (`flow.google.com`), Hukam Flow runs inside a dedicated Chrome Side Panel to queue multi-prompt generations, pace API requests to avoid rate limits, track live generation states via direct network interception, and automatically download output assets with clean prompt-based naming.

---

## Table of Contents

- [Overview & Problem Statement](#overview--problem-statement)
- [Target Audience](#target-audience)
- [Core Features](#core-features)
- [Architecture & Technical Overview](#architecture--technical-overview)
- [Installation Guide](#installation-guide)
- [Usage Guide](#usage-guide)
- [Local Development](#local-development)
- [Building & Packaging](#building--packaging)
- [Project Status](#project-status)
- [Troubleshooting](#troubleshooting)
- [Roadmap & Future Integrations](#roadmap--future-integrations)
- [Contributing](#contributing)
- [License](#license)

---

## Overview & Problem Statement

Generating high volumes of AI video and image assets typically requires hours of manual input: pasting prompts one at a time, waiting through queue delays, monitoring generation errors, and manually downloading each finished file.

**Hukam Flow solves this by turning the browser into an automated pipeline runner:**
- Paste batches of prompts and execute them sequentially with configurable jitter and pacing.
- Real-time page hooks intercept generation tokens and asset endpoints directly from the page context.
- Automatic retry handles rate limits (HTTP 429) and failed generation slots.
- Direct download management saves all finished media to dedicated subfolders without interrupting the browser.

---

## Target Audience

- **AI Creators & Filmmakers**: Producing episodic content, B-roll libraries, or visual effects sequences requiring dozens or hundreds of prompt variations.
- **Prompt Engineers & Researchers**: Benchmarking prompt iterations, negative constraints, and parameter consistency across large batches.
- **Developers & Automation Engineers**: Seeking a reliable, self-contained browser automation engine that operates without heavy external browser automation infrastructure.

---

## Core Features

- **Chrome Manifest V3 Architecture**: Fully compliant with current Chromium extension standards using service workers, alarms, and main-world script execution.
- **Dedicated Chrome Side Panel**: Dockable control surface (`Alt + Shift + F`) that sits beside Google Flow without obscuring viewport content.
- **Smart Auto Mode**: End-to-end automation that sends prompt queues, tracks asynchronous generation, automatically downloads outputs when ready, and auto-retries failed prompts.
- **Direct & Emergency Media Downloader**:
  - *Standard Download*: Preserves 1-to-1 prompt index mapping (e.g. if prompt 3 fails, outputs reflect items 1, 2, 4, 5).
  - *Emergency Download*: Sequential fallback that crawls and downloads all available rendered media cards from any active session.
- **Pacing & Anti-Throttling Engine**: Customizable delays (seconds) with jittered random offsets to prevent platform rate-limiting.
- **Live Terminal & HUD**: Real-time estimated completion timer, active prompt status badge, and an in-panel logging console.
- **Multi-Tab Isolation**: Independent session tracking, countdowns, and storage keys per browser tab.
- **Zero Third-Party Dependencies / 100% Local**: No external telemetry, no remote servers, no authentication gates, and no license checks. Everything runs locally in your browser.
- **Multi-Language Support**: Fully localized in English, Spanish (`es`), and Brazilian Portuguese (`pt_BR`).

---

## Architecture & Technical Overview

Hukam Flow uses a multi-tier Manifest V3 architecture designed to overcome MV3 background idling constraints and modern Angular/Single-Page-App DOM protections:

```
hukam-flow/
├── manifest.json         # Chrome MV3 manifest with permissions & side panel config
├── background.js         # Service Worker: download router, keepawake, alarm scheduler
├── content.js            # Content script: DOM observer, queue runner, state manager
├── page_hook.js          # MAIN-world hook: Angular event bypass & API response sniffer
├── popup.html            # Side panel user interface
├── popup.css             # Cyber-Glass responsive theme
├── popup.js              # Side panel UI controller, HUD timers, and i18n renderer
├── _locales/             # Multi-language message catalogs (en, es, pt_BR)
│   ├── en/messages.json
│   ├── es/messages.json
│   └── pt_BR/messages.json
├── icons/                # Extension icon assets (16px, 48px, 128px)
├── scripts/              # Developer build, test, and lint toolchain
│   ├── build.js          # Production release packager
│   ├── lint.js           # Schema, syntax, and locale validator
│   └── test.js           # Automated test suite with Chrome headless runner
└── package.json          # Project metadata and development scripts
```

### Component Flow

1. **`page_hook.js` (World: MAIN)**: Injected at `document_start` before Google Flow loads. It intercepts `addEventListener` to dispatch trusted events for Angular button clicks and hooks `XMLHttpRequest` / `fetch` to capture media URLs and batch execution IDs (`batchexecute`, `asb`, `trpc`).
2. **`content.js` (World: ISOLATED)**: Manages prompt queues, DOM input injection, real-time mapping between prompt text and output URLs, and status reporting.
3. **`background.js` (Service Worker)**: Coordinates file system writes through `chrome.downloads`, prevents background tab suspension via `chrome.power` and `chrome.alarms`, and synchronizes folder names.
4. **`popup.js` (Side Panel)**: Provides real-time controls, multiline prompt input, countdown estimations, and execution logs.

---

## Installation Guide

### Option 1: Load Unpacked (Development / Source)

1. Clone this repository:
   ```bash
   git clone https://github.com/hellohukam/hukam-flow.git
   cd hukam-flow
   ```
2. Open Google Chrome (or any Chromium browser: Brave, Edge, Vivaldi).
3. Navigate to `chrome://extensions/`.
4. Enable **Developer mode** using the toggle in the upper-right corner.
5. Click **Load unpacked** in the top-left toolbar.
6. Select the `hukam-flow` repository root directory (the folder containing `manifest.json`).
7. Hukam Flow is now installed! Pin it to your Chrome toolbar for easy access.

### Option 2: Pre-Packaged Release Archive

1. Download the latest `hukam-flow-v*.zip` from the [Releases](https://github.com/hellohukam/hukam-flow/releases) page.
2. Extract the ZIP archive into a folder on your computer.
3. Follow the steps above to **Load unpacked** from the extracted directory.

---

## Usage Guide

1. **Open Google Flow**:
   Navigate to [https://flow.google.com](https://flow.google.com) and ensure you are logged into your account.
2. **Launch Side Panel**:
   Click the **Hukam Flow** toolbar icon or press **`Alt + Shift + F`** to dock the side panel.
3. **Configure Settings**:
   - **Delay (seconds)**: Set the pacing delay between prompt submissions (default: 20 seconds).
   - **Download Folder**: Enter a target folder name (e.g., `cinematic-project-01`). Files will be saved in your browser's default download directory under this subfolder.
4. **Add Prompts**:
   Paste your prompt batch into the text area (one prompt per line).
5. **Select Automation Mode**:
   - **Auto Mode ON (Recommended)**: Automatically submits prompts, waits for generation to complete, downloads the rendered media, and automatically retries any failed prompt slots.
   - **Auto Mode OFF**: Submits prompts to queue; allows manual review before clicking **💾 Download**.
6. **Start Automation**:
   Click **Start Automation** (or **🤖 Start Auto**). Watch live progress and logs in the terminal card.

---

## Local Development

### Prerequisites

- [Node.js](https://nodejs.org/) v18.0.0 or higher
- Google Chrome or Chromium-based browser

### Available Scripts

- **Run Linter & Schema Checks**:
  ```bash
  npm run lint
  ```
  Validates JavaScript syntax, JSON schema validity, Manifest V3 compliance, locale keys across all languages, and checks for prohibited hardcoded paths.

- **Run Automated Tests**:
  ```bash
  npm test
  ```
  Runs unit tests for folder sanitization, time formatting, prompt parsing, and launches a headless Chrome instance to verify extension loading.

- **Build Production Package**:
  ```bash
  npm run build
  ```
  Executes linter and tests, then generates a clean, deployable distribution ZIP archive in `dist/`.

---

## Building & Packaging

To create a clean release ZIP archive for distribution or publishing:

```bash
npm run build
```

The output file will be generated in `dist/hukam-flow-v6.3.1.zip`.

---

## Project Status

- **Status**: Production-Ready / Active Development
- **Version**: 6.3.1 (Core Standalone Engine)
- **License**: MIT
- **Dependencies**: 0 runtime npm dependencies (pure standard web platform APIs)

---

## Troubleshooting

| Issue | Cause | Solution |
| :--- | :--- | :--- |
| **"OPEN_GOOGLE_LABS" / Tab warning** | Side panel was triggered without an active Google Flow tab | Open [https://flow.google.com](https://flow.google.com) in your active tab and retry. |
| **Rate Limit (HTTP 429)** | Prompts submitted too rapidly | Hukam Flow automatically detects 429 errors and pauses for cooldown. Increase default delay to 25–30s. |
| **Download location prompt appears** | Chrome setting "Ask where to save each file before downloading" is enabled | In Chrome settings (`chrome://settings/downloads`), disable the prompt toggle so batch downloads proceed uninterrupted. |
| **Partial generation / Missing file** | Google Flow rejected a specific prompt or timed out | Auto Mode will flag failed slots under "Failed Prompts" and queue them for automated retry. |

---

## Roadmap & Future Integrations

- **AI Prompt Augmentation (Claude / Gemini)**: Planned support for connecting external API keys (Anthropic Claude, Google Gemini) to dynamically generate, expand, and diversify prompt batches directly inside the side panel before queuing.
- **External Webhooks & Queue Triggers**: Ingest prompt queues remotely from webhooks or local JSON configuration files.
- **Cloud Storage Exporters**: Optional direct sync to Google Drive, AWS S3, or Cloudflare R2 buckets upon batch completion.
- **Platform Expansion**: Generic connector architecture to support additional browser-based generative AI creation tools.

---

## Contributing

Contributions are welcome! Please feel free to submit issues and pull requests:

1. Fork the repository.
2. Create your feature branch (`git checkout -b feature/amazing-feature`).
3. Ensure all tests and linting pass (`npm test && npm run lint`).
4. Commit your changes (`git commit -m 'feat: add amazing feature'`).
5. Push to the branch (`git push origin feature/amazing-feature`).
6. Open a Pull Request.

---

## License

Distributed under the **MIT License**. See [`LICENSE`](LICENSE) for details.

Developed and maintained by [hellohukam](https://github.com/hellohukam).
