import { app, BrowserWindow, components } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MainWindow } from './window';
import { Browser } from './browser';
import { registerIpc } from './ipc';
import { buildMenu } from './menu';
import { initAutoUpdate } from './updater';

// Look like plain Chrome (as Brave does): sites such as Netflix and Google sign-in turn
// away user agents carrying "Electron/…" or an unknown app token.
app.userAgentFallback = app.userAgentFallback.replace(/ (Electron|bro-browser)\/\S+/g, '');

/**
 * Links in a command line: what the desktop passes when Bro is the default browser
 * (`bro-browser %U`) or someone runs `bro-browser https://…` / `bro-browser page.html`.
 * Switches and the app path itself (`electron .` in development) are skipped.
 */
function urlsFromArgv(argv: string[], cwd = process.cwd()): string[] {
  const out: string[] = [];
  for (const arg of argv.slice(app.isPackaged ? 1 : 2)) {
    if (!arg || arg.startsWith('-')) continue;
    if (/^(https?|file):/i.test(arg)) {
      out.push(arg);
      continue;
    }
    const file = path.resolve(cwd, arg);
    try {
      if (fs.statSync(file).isFile()) out.push(pathToFileURL(file).href);
    } catch {
      /* not a file: ignore */
    }
  }
  return out;
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  let browser: Browser | null = null;
  let launchUrls = urlsFromArgv(process.argv); // consumed by the first window only

  const boot = () => {
    const b = new Browser(new MainWindow());
    browser = b;
    registerIpc(b);
    b.openUrls(launchUrls);
    launchUrls = [];
    buildMenu(b);
    b.shortcuts.onChange = () => buildMenu(b); // keep menu labels in sync with rebinding
    // macOS keeps running without a window; save + release hotkeys once the last
    // window closes so a later re-boot starts clean.
    b.onAllClosed = () => {
      b.flush();
      if (browser === b) browser = null;
    };
  };

  app.on('second-instance', (_e, argv, cwd) => {
    browser?.openUrls(urlsFromArgv(argv, cwd));
    browser?.reveal();
  });

  // `components` only exists in castlabs' Electron (Widevine). On upstream Electron it is
  // undefined; start without DRM instead of throwing here and never opening a window.
  const widevine = async (): Promise<void> => {
    if (typeof components?.whenReady !== 'function') {
      console.warn('[bro] Widevine not available: this Electron build has no components API');
      return;
    }
    await Promise.race([
      components.whenReady().then(
        () => undefined,
        (e: unknown) => console.warn('[bro] Widevine not available:', e),
      ),
      new Promise<void>((r) => setTimeout(r, 15_000)),
    ]);
  };

  app.whenReady().then(async () => {
    await widevine().catch((e: unknown) => console.warn('[bro] Widevine check failed:', e));
    boot();
    initAutoUpdate();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) boot();
      else browser?.reveal(); // dock click after the boss key
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // Quitting closes the windows one by one: save them all before the first one goes.
  app.on('before-quit', () => {
    browser?.prepareQuit();
  });

  app.on('will-quit', () => {
    browser?.flush();
  });
}
