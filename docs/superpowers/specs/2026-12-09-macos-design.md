# macOS version design

## Intent

Add a first-class macOS version in the existing repository while preserving the Windows widget. The same renderer, quota sources, pacing, history, and model statistics will ship on both platforms. The first macOS deliverable is an ad-hoc-signed personal `.app` and DMG built on the user's Mac, with no Apple Developer certificate or notarization.

## Goals

- Support macOS menu-bar operation without a Dock icon.
- Support native macOS launch-at-login and show its actual operating-system state in settings.
- Provide application and menu-bar icons that follow macOS conventions.
- Produce ad-hoc-signed DMGs for Apple Silicon (`arm64`) and Intel (`x64`) on macOS.
- Preserve all current Windows behavior and verification coverage.
- Document installation, Gatekeeper approval, development, and verification on macOS.

## Non-goals

- Apple Developer signing, notarization, automatic updates, or Mac App Store packaging.
- Linux support, a Windows installer, or migration of Windows settings to macOS.
- A second renderer or a forked macOS codebase.
- Generating or claiming to have tested a DMG on the Windows development machine.

## Anti-goals

- Regressing the existing Windows startup shortcut or resize workarounds.
- Replacing the current quota/history logic during the port.
- Reporting platform behavior as verified when it has only been inspected statically.

## Constraints

- Keep Electron `33.4.11`; there are no native Node modules to port.
- Pin `electron-builder` `26.18.0` as the packaging dependency and begin committing `package-lock.json` for reproducible installs.
- Build macOS DMGs on macOS. Ad-hoc local signing is approved; no Apple certificate is assumed, and distribution signing is deferred.
- The existing local Kimi API discovery uses home-relative paths and remains shared. The cloud API-token source remains available when the desktop app is absent.

## Approaches

1. **Shared cross-platform app with native packaging (selected).** Add narrow platform branches around startup, tray icons, Dock/workspace behavior, and resize escalation. This delivers a standalone macOS app without duplicating product logic.
2. **Source compatibility only.** Branch enough for `npm start` on macOS, with no app bundle or native startup integration. Rejected because the user selected a standalone `.app`/DMG.

## Runtime design

- Add a small platform helper for autostart, labels, and icon selection; keep platform-independent quota and history code untouched.
- On Windows, preserve the existing startup-folder `.lnk` → hidden VBS launch path.
- On macOS, read and change login items with Electron `app.getLoginItemSettings()` and `app.setLoginItemSettings({ openAtLogin })`. Reconcile the checkbox with actual OS state at startup, as on Windows. Use the label `Launch at login` on macOS and retain `Launch at Windows login` on Windows. Document that macOS 13+ may require approval under System Settings → Login Items.
- Hide the Dock icon on macOS and keep the widget accessible through the menu-bar tray. Make the frameless widget visible across workspaces.
- Keep the existing tray click show/hide behavior and current window placement; no popover rewrite.
- Use black/alpha `Template.png` and `Template@2x.png` menu-bar images on macOS, with template mode enabled. Retain `icon.ico` on Windows.
- Keep the renderer zoom accounting and layout heartbeat shared. Restrict the Windows-specific resize escalation ladder to `win32`; use normal Electron sizing on macOS.

## Packaging and assets

- Extend `scripts/make-icon.py` to generate `assets/icon.icns` plus the menu-bar template PNGs from the existing master artwork.
- Set product name to `Kimi Usage Widget` and use a stable application ID.
- Whitelist only runtime files in the package: main/preload, renderer, `src`, assets, and package metadata.
- Add `npm run dist:mac` to build separate `arm64` and `x64` DMGs into an ignored output directory.
- Configure `mac.identity: "-"` for ad-hoc local signing. Let electron-builder apply its built-in JIT and library-validation entitlements; no custom signing hook, auto-update metadata, or notarization credentials.
- Document `npm ci`, `npm start`, and `npm run dist:mac` on macOS, installation into `/Applications`, and per-app Gatekeeper approval. The ad-hoc build is intended for the Mac that built it, not redistribution. Do not recommend disabling Gatekeeper globally.

## Verification

On Windows, before delivery:

- Add focused tests for macOS/Windows platform selection and login-item calls using the real helper with an injected Electron app boundary.
- Validate packaging configuration and generated icon assets.
- Run `npm run test:data`, the real-renderer pace suite, and the settings suite using isolated Electron profiles.
- Confirm the Windows startup path and existing layout behavior remain unchanged.

On the user's Mac, document and leave these explicit final checks:

- `npm ci`, `npm start`, quota refresh, tray show/hide, settings persistence, launch at login, workspaces, and display scaling.
- `npm run dist:mac`; install and open the DMG matching the Mac's architecture.
- Approve the ad-hoc-signed app in macOS privacy/security settings if requested.
- Verify the other architecture's DMG only if suitable hardware is available; do not claim universal hardware coverage from one Mac.

## Documentation and memory

- Update `README.md` with macOS development, build, installation, and limitations.
- Update `docs/PROJECT-NOTES.md` with the platform boundary and macOS verification status.
- Reopen/update the Obsidian project memory when the port is implemented; do not change its completed status merely because design work started.

## Decisions and assumptions

- The user selected the standalone `.app`/DMG approach and accepted an ad-hoc-signed personal first version without an Apple Developer certificate.
- Build separate architecture-specific DMGs rather than one larger universal binary.
- The app name and current interaction model stay unchanged.
- The builder may choose the smallest helper-module structure that preserves these boundaries and matches the repository's CommonJS style.

## API references

- Electron 33 login items: https://github.com/electron/electron/blob/v33.4.11/docs/api/app.md
- Electron Dock API: https://github.com/electron/electron/blob/v33.4.11/docs/api/dock.md
- Electron template images: https://github.com/electron/electron/blob/v33.4.11/docs/api/native-image.md
- electron-builder DMG configuration: https://github.com/electron-userland/electron-builder/blob/master/website/docs/dmg.md
- electron-builder macOS signing: https://github.com/electron-userland/electron-builder/blob/master/website/docs/features/code-signing/code-signing-mac.md
