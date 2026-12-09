'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

function createPlatform({
  app,
  platform = process.platform,
  projectDir,
  fsImpl = fs,
  execFileImpl = execFile,
}) {
  const isMac = platform === 'darwin';

  function autostartLnkPath() {
    return path.join(
      app.getPath('appData'),
      'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup',
      'Kimi Usage Widget.lnk'
    );
  }

  return {
    isMac,
    autostartLabel: isMac ? 'Launch at login' : 'Launch at Windows login',
    trayIconPath: path.join(projectDir, 'assets', isMac ? 'menubarTemplate.png' : 'icon.ico'),

    autostartEnabled() {
      if (isMac) return !!app.getLoginItemSettings().openAtLogin;
      try { return fsImpl.existsSync(autostartLnkPath()); } catch (_) { return false; }
    },

    setAutostart(on) {
      if (isMac) {
        app.setLoginItemSettings({ openAtLogin: on });
        return;
      }
      const lnk = autostartLnkPath();
      if (!on) {
        try { fsImpl.unlinkSync(lnk); } catch (_) { /* not there */ }
        return;
      }
      const vbs = path.join(projectDir, 'Kimi Usage Widget.vbs');
      const icon = path.join(projectDir, 'assets', 'icon.ico');
      const ps = [
        `$s = (New-Object -ComObject WScript.Shell).CreateShortcut('${lnk}')`,
        `$s.TargetPath = 'C:\\Windows\\System32\\wscript.exe'`,
        `$s.Arguments = '"${vbs}"'`,
        `$s.WorkingDirectory = '${projectDir}'`,
        `$s.IconLocation = '${icon},0'`,
        `$s.Description = 'Kimi Code usage widget'`,
        `$s.Save()`,
      ].join('; ');
      execFileImpl('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], () => { /* best effort */ });
    },

    configureApp() {
      if (isMac && app.dock) app.dock.hide();
    },

    configureWindow(win) {
      if (isMac) win.setVisibleOnAllWorkspaces(true);
    },

    setWindowSize(win, width, height) {
      if (isMac) {
        win.setSize(width, height);
        return;
      }
      // Never toggle setResizable here: doing so can permanently freeze the
      // Windows min/max size. Read back every attempt because Windows can
      // silently ignore resizes; hide/show is the final known-good fallback.
      const attempts = [
        () => { const b = win.getBounds(); win.setBounds({ ...b, width, height }); },
        () => win.setSize(width, height),
        () => win.setContentSize(width, height),
        () => { win.hide(); win.setSize(width, height); win.show(); },
      ];
      for (const attempt of attempts) {
        attempt();
        const [actualWidth, actualHeight] = win.getSize();
        if (Math.abs(actualWidth - width) <= 2 && Math.abs(actualHeight - height) <= 2) return;
      }
    },
  };
}

module.exports = { createPlatform };
