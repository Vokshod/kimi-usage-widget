'use strict';

const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { createPlatform } = require('./src/platform');
const pkg = require('./package.json');

let passed = 0, failed = 0;
const check = (name, cond, detail) => {
  if (cond) { passed++; console.log(`  PASS ${name}${detail ? ' — ' + detail : ''}`); }
  else { failed++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
};

function macFixture() {
  const calls = [];
  const app = {
    getLoginItemSettings: () => ({ openAtLogin: true }),
    setLoginItemSettings: (settings) => calls.push(['setLoginItemSettings', settings]),
    dock: { hide: () => calls.push(['dock.hide']) },
  };
  return { app, calls };
}

console.log('== labels and icons ==');
const mac = macFixture();
const darwin = createPlatform({ app: mac.app, platform: 'darwin', projectDir: '/project' });
const windowsApp = { dock: { hide: () => { throw new Error('dock.hide called on Windows'); } } };
const win32 = createPlatform({ app: windowsApp, platform: 'win32', projectDir: 'C:\\project' });
check('Darwin autostart label', darwin.autostartLabel === 'Launch at login', darwin.autostartLabel);
check('Windows autostart label', win32.autostartLabel === 'Launch at Windows login', win32.autostartLabel);
check('Darwin tray icon', darwin.trayIconPath.endsWith(path.join('assets', 'menubarTemplate.png')), darwin.trayIconPath);
check('Windows tray icon', win32.trayIconPath.endsWith(path.join('assets', 'icon.ico')), win32.trayIconPath);

console.log('== macOS integration ==');
check('Darwin reads actual login-item state', darwin.autostartEnabled() === true);
darwin.setAutostart(true);
darwin.setAutostart(false);
check('Darwin writes exact login-item settings', mac.calls.length === 2
  && mac.calls[0][0] === 'setLoginItemSettings' && mac.calls[0][1].openAtLogin === true
  && mac.calls[1][0] === 'setLoginItemSettings' && mac.calls[1][1].openAtLogin === false
  && Object.keys(mac.calls[0][1]).length === 1 && Object.keys(mac.calls[1][1]).length === 1,
  JSON.stringify(mac.calls));
darwin.configureApp();
check('Darwin hides Dock', mac.calls.some(([name]) => name === 'dock.hide'));
const macWindowCalls = [];
const macWindow = {
  setVisibleOnAllWorkspaces: (...args) => macWindowCalls.push(['setVisibleOnAllWorkspaces', ...args]),
  setSize: (...args) => macWindowCalls.push(['setSize', ...args]),
};
darwin.configureWindow(macWindow);
darwin.setWindowSize(macWindow, 340, 200);
check('Darwin enables all workspaces', JSON.stringify(macWindowCalls[0]) === '["setVisibleOnAllWorkspaces",true]');
check('Darwin uses plain setSize', JSON.stringify(macWindowCalls[1]) === '["setSize",340,200]' && macWindowCalls.length === 2);

console.log('== Windows integration ==');
win32.configureApp();
win32.configureWindow({ setVisibleOnAllWorkspaces: () => { throw new Error('workspace call on Windows'); } });
check('Windows leaves Dock and workspaces alone', true);
const immediateCalls = [];
const immediateWindow = {
  setBounds: (bounds) => { immediateCalls.push('setBounds'); immediateWindow.size = [bounds.width, bounds.height]; },
  getBounds: () => ({ x: 0, y: 0, width: immediateWindow.size[0], height: immediateWindow.size[1] }),
  getSize: () => immediateWindow.size,
  size: [100, 100],
};
win32.setWindowSize(immediateWindow, 340, 200);
check('Windows setBounds succeeds first', immediateCalls.join(',') === 'setBounds', immediateCalls.join(','));
const fallbackCalls = [];
const fallbackWindow = {
  setBounds: () => fallbackCalls.push('setBounds'),
  setSize: () => fallbackCalls.push('setSize'),
  setContentSize: () => fallbackCalls.push('setContentSize'),
  hide: () => fallbackCalls.push('hide'),
  show: () => fallbackCalls.push('show'),
  getBounds: () => ({ x: 0, y: 0, width: 1, height: 1 }),
  getSize: () => [1, 1],
};
win32.setWindowSize(fallbackWindow, 340, 200);
check('Windows retains four-attempt resize ladder', fallbackCalls.join(',') === 'setBounds,setSize,setContentSize,hide,setSize,show', fallbackCalls.join(','));

const fsCalls = [];
const execCalls = [];
let shortcutPath = null;
const startupApp = { getPath: () => 'C:\\Users\\Test\\AppData\\Roaming' };
const fsImpl = {
  existsSync: (file) => { shortcutPath = file; fsCalls.push(['existsSync', file]); return true; },
  unlinkSync: (file) => fsCalls.push(['unlinkSync', file]),
};
const execFileImpl = (...args) => execCalls.push(args);
const windowsStartup = createPlatform({
  app: startupApp, platform: 'win32', projectDir: 'C:\\project', fsImpl, execFileImpl,
});
check('Windows detects startup shortcut', windowsStartup.autostartEnabled() === true
  && shortcutPath.includes('Startup') && shortcutPath.endsWith('Kimi Usage Widget.lnk'), shortcutPath);
windowsStartup.setAutostart(false);
check('Windows removes startup shortcut', fsCalls.some(([name, file]) => name === 'unlinkSync' && file === shortcutPath));
windowsStartup.setAutostart(true);
check('Windows uses PowerShell shortcut creation', execCalls.length === 1 && execCalls[0][0] === 'powershell'
  && execCalls[0][1].includes('-NoProfile') && execCalls[0][1].includes('-NonInteractive'));
const startupCommand = execCalls[0][1][execCalls[0][1].length - 1];
check('Windows shortcut retains hidden VBS launch', startupCommand.includes('Kimi Usage Widget.vbs')
  && startupCommand.includes('wscript.exe') && startupCommand.includes('C:\\project'));

function validTemplate(file, expectedSize) {
  try {
    const png = fs.readFileSync(file);
    if (png.readUInt32BE(16) !== expectedSize || png.readUInt32BE(20) !== expectedSize || png[25] !== 6) return false;
    const chunks = [];
    let offset = 8;
    while (offset < png.length) {
      const length = png.readUInt32BE(offset);
      const type = png.toString('ascii', offset + 4, offset + 8);
      if (type === 'IDAT') chunks.push(png.subarray(offset + 8, offset + 8 + length));
      offset += length + 12;
    }
    const raw = zlib.inflateSync(Buffer.concat(chunks));
    const rowBytes = expectedSize * 4;
    const stride = rowBytes + 1;
    if (raw.length !== stride * expectedSize) return false;
    const paeth = (a, b, c) => {
      const p = a + b - c;
      const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    };
    let previous = Buffer.alloc(rowBytes);
    let visible = false;
    for (let y = 0; y < expectedSize; y++) {
      const row = y * stride;
      const filter = raw[row];
      const current = Buffer.alloc(rowBytes);
      for (let i = 0; i < rowBytes; i++) {
        const left = i >= 4 ? current[i - 4] : 0;
        const up = previous[i];
        const upLeft = i >= 4 ? previous[i - 4] : 0;
        const predictors = [0, left, up, Math.floor((left + up) / 2), paeth(left, up, upLeft)];
        if (filter > 4) return false;
        current[i] = (raw[row + 1 + i] + predictors[filter]) & 255;
      }
      for (let x = 0; x < expectedSize; x++) {
        const pixel = x * 4;
        if (current[pixel] !== 0 || current[pixel + 1] !== 0 || current[pixel + 2] !== 0) return false;
        if (current[pixel + 3] !== 0) visible = true;
      }
      previous = current;
    }
    return visible;
  } catch (_) {
    return false;
  }
}

console.log('== macOS packaging ==');
check('electron-builder pinned', pkg.devDependencies?.['electron-builder'] === '26.18.0', String(pkg.devDependencies?.['electron-builder']));
check('macOS build command', pkg.scripts['dist:mac'] === 'electron-builder --mac dmg', String(pkg.scripts['dist:mac']));
check('combined test command', pkg.scripts.test === 'npm run test:platform && npm run test:data', String(pkg.scripts.test));
check('ad-hoc signing', pkg.build?.mac?.identity === '-', String(pkg.build?.mac?.identity));
check('notarization disabled', pkg.build?.mac?.notarize === false, String(pkg.build?.mac?.notarize));
check('macOS application icon', pkg.build?.mac?.icon === 'assets/icon.icns', String(pkg.build?.mac?.icon));
check('separate Apple Silicon and Intel targets', JSON.stringify(pkg.build?.mac?.target?.[0]?.arch) === '["arm64","x64"]', JSON.stringify(pkg.build?.mac?.target));
check('architecture in artifact name', pkg.build?.artifactName?.includes('${arch}') === true, String(pkg.build?.artifactName));
check('release output directory', pkg.build?.directories?.output === 'release', String(pkg.build?.directories?.output));
const expectedFiles = ['main.js', 'preload.js', 'renderer/**/*', 'src/**/*', 'assets/**/*', 'package.json'];
check('runtime-only package whitelist', JSON.stringify(pkg.build?.files) === JSON.stringify(expectedFiles), JSON.stringify(pkg.build?.files));
const ignoreRules = fs.readFileSync('.gitignore', 'utf8').split(/\r?\n/).map((line) => line.trim());
check('lockfile tracked and release output ignored', !ignoreRules.includes('package-lock.json') && ignoreRules.includes('release/'));

console.log('== generated macOS assets ==');
const icns = fs.existsSync('assets/icon.icns') ? fs.readFileSync('assets/icon.icns') : null;
check('ICNS magic bytes', !!icns && icns.toString('ascii', 0, 4) === 'icns');
check('18px black/alpha menu-bar icon', validTemplate('assets/menubarTemplate.png', 18));
check('36px black/alpha menu-bar icon', validTemplate('assets/menubarTemplate@2x.png', 36));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
