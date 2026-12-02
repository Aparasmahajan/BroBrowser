import { Menu, WebContentsView, session, shell, type ContextMenuParams, type MenuItemConstructorOptions, type Session, type WebContents } from 'electron';
import { join } from 'node:path';
import type { MainWindow } from './window';
import { CHROME_H, PANEL_W, RAIL_W, VTABS_W } from './window';
import { TabManager, type TabSessions } from './tabs';
import { Library } from './library';
import { AdBlock } from './adblock';
import { Extensions } from './extensions';
import { JsonStore } from './store';
import { Sessions } from './sessions';
import { SearchSettings } from './search';
import { ShortcutManager } from './shortcuts';
import { commandHandlers } from './commands';
import { Profiles, DEFAULT_PROFILE } from './profiles';
import { DownloadManager } from './downloads';
import { OfflineManager } from './offline';
import { VideoTools } from './video-tools';
import { CleanShare } from './clean-share';
import { ScreenshotGuard } from './screenshot-guard';
import { showTabContextMenu, showUiContextMenu, type ContextMenuDeps } from './context-menu';
import type { TabContext } from './tabs';
import { Palette } from './palette';
import { WebPanels } from './panels';
import { extractArticle, readerUrl } from './reader';
import { togglePip } from './pip';
import {
  Event,
  GROUP_COLORS,
  type FindPayload,
  type LayoutState,
  type LibraryView,
  type OfflineWhat,
  type PaletteData,
  type PaletteMode,
  type Prefs,
  type ProfilesState,
} from '../shared/ipc-contract';
import { COMMANDS, type CommandId, type CustomShortcut } from '../shared/shortcuts';

const BRIDGE_PRELOAD = join(__dirname, '../preload/bridge.js');
const CHROME_PRELOAD = join(__dirname, '../preload/chrome.js'); // bridge + extension toolbar
const CHROME_HTML = join(__dirname, '../ui/index.html');
const SETTINGS_HTML = join(__dirname, '../ui/settings.html');
const LIBRARY_HTML = join(__dirname, '../ui/library.html');
/** No "persist:" prefix → Chromium keeps it in memory only; nothing reaches disk. */
const PRIVATE_PARTITION = 'bro-private';

interface AppSettings {
  adblockEnabled: boolean;
}

const DEFAULT_PREFS: Prefs = {
  startup: 'restore',
  downloadDir: '',
  askWhereToSave: false,
  downloadConnections: 8,
  maxDownloads: 4,
  torrents: true,
  videoQuality: 720,
  videoSubtitles: true,
  screenshotGuard: false,
  verticalTabs: false,
  sidebar: true,
  tabSleepMinutes: 60,
};
/** Settings → "Put inactive tabs to sleep after" choices (minutes, 0 = never). */
const SLEEP_CHOICES = [0, 5, 15, 30, 60, 120, 240];
/** "Save for offline" quality choices: max height, 0 = best, -1 = audio only. */
const VIDEO_QUALITIES: [number, string][] = [
  [360, '360p — smallest, fine for slides and talks'],
  [480, '480p'],
  [720, '720p HD'],
  [1080, '1080p Full HD'],
  [0, 'Best available (biggest)'],
  [-1, 'Audio only — least data'],
];

/**
 * Assembles the browser window: a top chrome bar (tabs + toolbar), the tab
 * content area below it, and two full-area overlays (Settings, Library) that
 * slide over the tabs on demand. Only the chrome + overlay views get the
 * privileged preload.
 */
export class Browser {
  private readonly chrome: WebContentsView;
  private readonly settings: WebContentsView;
  private readonly libraryView: WebContentsView;
  private readonly overlays: WebContentsView[];
  private readonly settingsCfg: JsonStore<AppSettings>;
  private readonly prefs: JsonStore<Prefs>;
  private readonly libraries = new Map<string, Library>();
  /** Sessions already given ad blocking, downloads (and extensions, per profile). */
  private readonly wired = new Set<Session>();
  private readonly privateSession: Session;

  readonly tabs: TabManager;
  readonly adblock: AdBlock;
  readonly extensions: Extensions;
  readonly sessions: Sessions;
  readonly search: SearchSettings;
  readonly shortcuts: ShortcutManager;
  readonly profiles: Profiles;
  readonly downloads: DownloadManager;
  readonly videoTools: VideoTools;
  readonly offline: OfflineManager;
  readonly cleanShare: CleanShare;
  readonly screenshotGuard: ScreenshotGuard;
  readonly palette: Palette;
  readonly panels: WebPanels;
  private readonly sleepTimer: NodeJS.Timeout;
  /** Split-view divider x reported by the tab manager (null = no split showing). */
  private splitX: number | null = null;

  private open: WebContentsView | null = null;
  private lastFind = '';
  /** Set once the window starts closing, so teardown can't overwrite the autosaved session. */
  private closing = false;
  /** Profile last announced to the UI (Library shows its bookmarks/history). */
  private shownProfile: string;

  constructor(private mw: MainWindow) {
    const win = mw.win;
    // Overlay views are trusted but sandboxed (they only load our local pages).
    const mkOverlay = () =>
      new WebContentsView({
        webPreferences: { preload: BRIDGE_PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false },
      });

    // The chrome view hosts the extension toolbar, whose preload needs Node
    // require + ipcRenderer → sandbox:false (contextIsolation stays on; it only
    // ever loads our own index.html).
    this.chrome = new WebContentsView({
      webPreferences: { preload: CHROME_PRELOAD, contextIsolation: true, sandbox: false, nodeIntegration: false },
    });
    this.settings = mkOverlay();
    this.libraryView = mkOverlay();
    this.overlays = [this.settings, this.libraryView];

    win.contentView.addChildView(this.chrome);
    void this.chrome.webContents.loadFile(CHROME_HTML);
    for (const v of this.overlays) {
      win.contentView.addChildView(v);
      v.setVisible(false);
    }
    void this.settings.webContents.loadFile(SETTINGS_HTML);
    void this.libraryView.webContents.loadFile(LIBRARY_HTML);

    // Services. Route all their events to every UI view.
    const send = (ch: string, p: unknown) => this.send(ch, p);
    this.settingsCfg = new JsonStore<AppSettings>('settings', { adblockEnabled: true });
    this.prefs = new JsonStore<Prefs>('prefs', DEFAULT_PREFS);
    this.profiles = new Profiles();
    this.shownProfile = this.profiles.current;
    this.adblock = new AdBlock(send, this.settingsCfg.get().adblockEnabled);
    this.sessions = new Sessions(send);
    this.search = new SearchSettings(send);
    this.downloads = new DownloadManager(
      send,
      () => this.getPrefs(),
      () => (win.isDestroyed() ? null : win),
      (partition) => (partition ? session.fromPartition(partition) : session.defaultSession),
    );
    this.videoTools = new VideoTools(send);
    this.cleanShare = new CleanShare(win, send);
    this.screenshotGuard = new ScreenshotGuard(win);
    this.offline = new OfflineManager(
      send,
      () => this.getPrefs(),
      this.videoTools,
      (partition) => (partition ? session.fromPartition(partition) : session.defaultSession),
      (url) => {
        this.closeOverlay();
        this.tabs.newTab(url);
      },
    );

    // Private tabs: one shared in-memory session. Ads are blocked and downloads
    // tracked there too; extensions are never attached to it.
    this.privateSession = session.fromPartition(PRIVATE_PARTITION);
    this.wire(this.privateSession, { private: true, profileId: DEFAULT_PROFILE, partition: PRIVATE_PARTITION });
    this.wire(session.defaultSession, { private: false, profileId: DEFAULT_PROFILE, partition: '' });

    const tabSessions: TabSessions = {
      forProfile: (id) => this.profileSession(id),
      partition: (id) => this.profiles.partition(id),
      validProfile: (id) => this.profiles.valid(id),
      privateSession: this.privateSession,
      privatePartition: PRIVATE_PARTITION,
    };
    this.tabs = new TabManager(
      win,
      () => this.tabRegion(),
      send,
      (profileId, url, title) => this.libraryFor(profileId).addVisit(url, title),
      (profileId, url) => this.libraryFor(profileId).isBookmarked(url),
      tabSessions,
      this.profiles.current,
    );
    this.tabs.search = () => this.search.get();
    this.tabs.bridgePreload = BRIDGE_PRELOAD; // Library tabs (bro://downloads, bro://offline)
    this.tabs.onMagnet = (url, wc) => void this.openMagnet(url, wc);
    this.tabs.onChanged = () => {
      this.autosave();
      this.syncProfile();
    };
    // Pages playing a video light up the "Save for offline" button.
    this.tabs.hasVideo = (wc) => this.offline.hasVideo(wc);
    this.offline.onMediaChanged = (wcId) => this.tabs.refresh(wcId);

    // Chrome-extension runtime, one per profile (also sets tabs.hooks).
    this.extensions = new Extensions(win, this.tabs, (id) => this.profileSession(id));
    this.extensions.ensure(DEFAULT_PROFILE);

    // Right-click menus.
    const menuDeps: ContextMenuDeps = {
      window: win,
      openTab: (url, o) => this.tabs.newTab(url, o),
      saveAs: (url, w) => this.downloads.saveAs(url, w),
      saveOffline: (w, what, mediaUrl) => this.saveOffline(what, w, mediaUrl),
      resolve: (text) => this.tabs.resolve(text),
      searchEngineName: () => {
        const cfg = this.search.get();
        return cfg.engines.find((e) => e.keyword === cfg.defaultKeyword)?.name ?? 'the web';
      },
      profiles: () => this.profiles.list(),
      extensionItems: (profileId, w, p) => this.extensions.getContextMenuItems(profileId, w, p),
      pip: (w) => void this.pip(w),
      reader: (tabId) => void this.toggleReader(tabId),
    };
    this.tabs.onContextMenu = (wc, params, ctx) => showTabContextMenu(wc, params, ctx, menuDeps);
    const pageMenu = (wc: WebContents, params: ContextMenuParams, ctx: TabContext) => showTabContextMenu(wc, params, ctx, menuDeps);
    for (const v of [this.chrome, ...this.overlays]) {
      v.webContents.on('context-menu', (_e, params) => showUiContextMenu(v.webContents, params, win));
    }

    // Keyboard shortcuts: in-app ones are matched on every view we own.
    this.shortcuts = new ShortcutManager(send, commandHandlers(mw, this), (s) => this.runCustom(s));
    for (const v of [this.chrome, ...this.overlays]) this.shortcuts.attach(v.webContents);
    this.tabs.onWebContents = (wc) => {
      this.shortcuts.attach(wc);
      this.offline.track(wc);
    };

    // Split view's divider moved → the chrome UI moves its drag handle.
    this.tabs.onSplitChanged = (x) => {
      this.splitX = x;
      this.sendLayout();
    };

    // Command palette + tab search (one floating view).
    this.palette = new Palette(
      win,
      BRIDGE_PRELOAD,
      (wc) => this.shortcuts.attach(wc),
      () => this.tabs.activeWebContents?.focus(),
    );

    // Sidebar web panels: browse in the default profile (same logins as your tabs).
    this.panels = new WebPanels({
      win,
      send,
      session: () => this.profileSession(DEFAULT_PROFILE),
      onWebContents: (wc) => {
        this.shortcuts.attach(wc);
        wc.on('context-menu', (_e, params) => pageMenu(wc, params, { tabId: -1, private: false, profileId: DEFAULT_PROFILE }));
      },
      openTab: (url) => {
        this.closeOverlay();
        this.tabs.newTab(url, { profileId: DEFAULT_PROFILE });
      },
      relayout: () => this.layout(),
    });

    // Sleeping tabs: every minute, unload background tabs unused for the chosen time.
    this.sleepTimer = setInterval(() => this.tabs.sleepIdle(this.getPrefs().tabSleepMinutes), 60_000);

    mw.emit = send;
    win.on('resize', () => this.layout());
    // Last chance to snapshot the tabs while their webContents still exist.
    win.on('close', () => {
      this.autosave();
      this.closing = true;
    });

    this.chrome.webContents.on('did-finish-load', () => this.sendLayout());
    this.chrome.webContents.once('did-finish-load', () => {
      const last = this.sessions.getLast();
      const restoring = this.getPrefs().startup === 'restore' && last.tabs.length > 0;
      if (restoring) this.tabs.restore(last.tabs, last.active);
      // Links Bro was launched with (default browser, `bro-browser <url>`).
      const launch = this.pendingUrls ?? [];
      this.pendingUrls = null;
      for (const url of launch) this.tabs.newTab(url);
      if (!restoring && !launch.length) this.tabs.newTab();
      this.layout();
      win.show();
      this.cleanShare.markWindow(); // tag the window so Linux clean-share can exclude it
      this.screenshotGuard.setEnabled(this.getPrefs().screenshotGuard); // Linux: off by default
      void this.adblock.init();      // async: filter lists load in the background
      void this.extensions.init();   // async: Web Store + restore installed extensions
      this.downloads.init();         // continue downloads interrupted by the last exit
      this.offline.init();           // …and offline saves
    });
  }

  // --- Sessions: every one tabs use gets ad blocking + downloads ---------------

  private wire(s: Session, ctx: { private: boolean; profileId: string; partition: string }): void {
    if (this.wired.has(s)) return;
    this.wired.add(s);
    this.adblock.addSession(s);
    this.downloads.attach(s, ctx);
    this.offline.attach(s, ctx.partition);
  }

  /** A profile's session, wired on first use (extensions too). */
  private profileSession(id: string): Session {
    const profileId = this.profiles.valid(id);
    const s = this.profiles.session(profileId);
    if (!this.wired.has(s)) {
      this.wire(s, { private: false, profileId, partition: this.profiles.partition(profileId) });
      this.extensions?.ensure(profileId);
    }
    return s;
  }

  // --- Profiles ------------------------------------------------------------------

  /** Bookmarks + history of the current profile. */
  get library(): Library {
    return this.libraryFor(this.currentProfile());
  }

  private currentProfile(): string {
    return this.tabs ? this.tabs.currentProfile : this.profiles.current;
  }

  private libraryFor(id: string): Library {
    const profileId = this.profiles.valid(id);
    let lib = this.libraries.get(profileId);
    if (!lib) {
      // Only the profile on screen talks to the Library page.
      lib = new Library((ch, p) => {
        if (profileId === this.currentProfile()) this.send(ch, p);
      }, profileId);
      this.libraries.set(profileId, lib);
    }
    return lib;
  }

  profilesState(): ProfilesState {
    return { profiles: this.profiles.list(), current: this.currentProfile() };
  }

  /** The active tab moved to another profile → Library + switcher follow it. */
  private syncProfile(): void {
    const current = this.currentProfile();
    if (current === this.shownProfile) return;
    this.shownProfile = current;
    this.profiles.setCurrent(current);
    this.send(Event.ProfilesChanged, this.profilesState());
    this.send(Event.BookmarksChanged, this.library.getBookmarks());
    this.send(Event.HistoryChanged, this.library.getHistory());
  }

  createProfile(name: string, color: string): string {
    const p = this.profiles.create(name, color);
    this.send(Event.ProfilesChanged, this.profilesState());
    this.newTabInProfile(p.id);
    return p.id;
  }

  updateProfile(id: string, patch: { name?: string; color?: string }): void {
    this.profiles.update(id, patch);
    this.send(Event.ProfilesChanged, this.profilesState());
    this.send(Event.TabsChanged, this.tabs.list());
  }

  removeProfile(id: string): boolean {
    if (id === DEFAULT_PROFILE || !this.profiles.get(id)) return false;
    this.tabs.closeProfileTabs(id);
    this.downloads.dropProfile(id);
    this.libraries.get(id)?.flush();
    this.libraries.delete(id);
    const ok = this.profiles.remove(id);
    this.shownProfile = '';
    this.syncProfile();
    this.send(Event.ProfilesChanged, this.profilesState());
    return ok;
  }

  newTabInProfile(id: string): void {
    this.closeOverlay();
    this.tabs.newTab(undefined, { profileId: this.profiles.valid(id) });
    this.focusOmnibox();
  }

  /** Native menu under the profile button: switch (= new tab in that profile), private tab, manage. */
  showProfileMenu(): void {
    const current = this.currentProfile();
    const menu = Menu.buildFromTemplate([
      ...this.profiles.list().map((p) => ({
        label: p.name,
        type: 'radio' as const,
        checked: p.id === current,
        click: () => this.newTabInProfile(p.id),
      })),
      { type: 'separator' },
      { label: 'New private tab', click: () => this.shortcuts.run('tab.newPrivate') },
      { label: 'Manage profiles…', click: () => this.openSettingsAt('profiles') },
    ]);
    menu.popup({ window: this.mw.win });
  }

  /** Cookies/cache actions in Settings apply to the profile on screen. */
  currentSession(): Session {
    return this.profileSession(this.currentProfile());
  }

  // --- Overlays ------------------------------------------------------------

  toggleSettings(): void {
    this.toggleOverlay(this.settings);
  }
  closeSettings(): void {
    this.closeOverlay();
  }
  toggleLibrary(): void {
    this.toggleOverlay(this.libraryView);
  }
  closeLibrary(): void {
    this.closeOverlay();
  }

  /** Open Settings scrolled to a section. */
  openSettingsAt(section: string): void {
    if (this.open !== this.settings) this.toggleOverlay(this.settings);
    void this.settings.webContents
      .executeJavaScript(`document.getElementById(${JSON.stringify(section)})?.scrollIntoView()`)
      .catch(() => {});
  }

  /** Open the Library on a given view (unlike toggle, never closes it). */
  /** Open a Library view as a page in a tab (Ctrl/Cmd+J → bro://downloads), like Chrome. */
  openLibraryTab(view: LibraryView): void {
    this.closeOverlay();
    this.tabs.openLibrary(view);
  }

  openLibrary(view: LibraryView): void {
    this.libraryView.webContents.send(Event.LibraryView, view);
    if (this.open !== this.libraryView) this.toggleOverlay(this.libraryView);
  }

  private toggleOverlay(view: WebContentsView): void {
    if (this.open === view) {
      this.closeOverlay();
    } else {
      if (this.open) this.open.setVisible(false);
      this.open = view;
      this.mw.win.contentView.addChildView(view); // raise to top
      view.setBounds(this.tabRegion());
      view.setVisible(true);
      view.webContents.focus();
    }
  }

  private closeOverlay(): void {
    if (this.open) this.open.setVisible(false);
    this.open = null;
    this.chrome.webContents.focus();
  }

  focusOmnibox(): void {
    this.closeOverlay();
    this.chrome.webContents.send(Event.FocusOmnibox);
    this.chrome.webContents.focus();
  }

  /** Right-click on a tab in the strip: Chrome's tab menu (plus split view and sleep). */
  showTabMenu(id: number): void {
    const tabs = this.tabs;
    const list = tabs.list();
    const state = list.find((t) => t.id === id);
    if (!state) return;
    const sc = this.shortcuts;
    const keys = (cmd: CommandId) => ({ accelerator: sc.accelFor(cmd), registerAccelerator: false });
    const at = list.indexOf(state);
    const active = list.find((t) => t.active);
    const partner = tabs.splitPartner(id);
    const groups = tabs.groupList().filter((g) => g.id !== state.group?.id);
    const groupLabel = (name: string, color: string) => `${name || 'Unnamed group'} (${color})`;

    const template: MenuItemConstructorOptions[] = [
      { label: 'New tab to the right', click: () => tabs.newTab(undefined, { afterId: id, private: state.private, profileId: state.profileId }) },
      state.pinned
        ? { label: 'Add tab to group', enabled: false }
        : {
            label: 'Add tab to group',
            submenu: [
              { label: 'New group', ...keys('tab.group'), click: () => this.groupTab(id) },
              ...(groups.length ? [{ type: 'separator' as const }] : []),
              ...groups.map((g) => ({ label: groupLabel(g.name, g.color), click: () => tabs.addToGroup(id, g.id) })),
            ],
          },
      ...(state.group ? [{ label: 'Remove from group', click: () => tabs.removeFromGroup(id) }] : []),
      { type: 'separator' },
      { label: 'Reload', ...keys('nav.reload'), click: () => tabs.reload(id) },
      { label: 'Duplicate', ...keys('tab.duplicate'), click: () => tabs.duplicate(id) },
      { label: state.pinned ? 'Unpin' : 'Pin', ...keys('tab.pin'), click: () => tabs.setPinned(id, !state.pinned) },
      { label: state.muted ? 'Unmute site' : 'Mute site', ...keys('tab.mute'), click: () => tabs.setMuted(id, !state.muted) },
      partner != null
        ? { label: 'Exit split view', ...keys('tab.split'), click: () => tabs.unsplit() }
        : active && active.id !== id
          ? { label: 'Open in split view with current tab', click: () => tabs.splitWith(active.id, id) }
          : { label: 'Open in split view', ...keys('tab.split'), click: () => tabs.toggleSplit() },
      { label: 'Put to sleep', ...keys('tab.sleep'), enabled: !state.active && !state.sleeping && partner == null, click: () => tabs.sleep(id) },
      { type: 'separator' },
      { label: 'Close', ...keys('tab.close'), click: () => tabs.closeTab(id) },
      { label: 'Close other tabs', enabled: list.some((t) => t.id !== id && !t.pinned), click: () => tabs.closeOthers(id) },
      { label: 'Close tabs to the right', enabled: list.slice(at + 1).some((t) => !t.pinned), click: () => tabs.closeToRight(id) },
      { type: 'separator' },
      { label: 'Reopen closed tab', ...keys('tab.reopenClosed'), enabled: tabs.canReopen, click: () => tabs.reopenClosed() },
    ];
    Menu.buildFromTemplate(template).popup({ window: this.mw.win });
  }

  /** Put a tab in a new group and let the user name it straight away (Chrome does this). */
  groupTab(id = this.tabs.list().find((t) => t.active)?.id): void {
    if (id == null) return;
    const groupId = this.tabs.newGroup(id);
    if (groupId) this.editGroupName(groupId);
  }

  /** Put the group's chip into rename mode (the chrome UI needs keyboard focus for that). */
  private editGroupName(groupId: string): void {
    this.closeOverlay(); // also focuses the chrome UI
    this.chrome.webContents.send(Event.TabGroupEdit, groupId);
  }

  /** Right-click on a group's chip. */
  showGroupMenu(groupId: string): void {
    const g = this.tabs.groupList().find((x) => x.id === groupId);
    if (!g) return;
    const tabs = this.tabs;
    Menu.buildFromTemplate([
      { label: 'New tab in group', click: () => tabs.newTabInGroup(groupId) },
      { label: 'Rename group…', click: () => this.editGroupName(groupId) },
      {
        label: 'Colour',
        submenu: Object.keys(GROUP_COLORS).map((c) => ({
          label: c[0].toUpperCase() + c.slice(1),
          type: 'radio' as const,
          checked: g.color === c,
          click: () => tabs.updateGroup(groupId, { color: c }),
        })),
      },
      { label: g.collapsed ? 'Expand group' : 'Collapse group', click: () => tabs.toggleGroup(groupId) },
      { type: 'separator' },
      { label: 'Ungroup', click: () => tabs.ungroup(groupId) },
      { label: 'Close group', click: () => tabs.closeGroup(groupId) },
    ]).popup({ window: this.mw.win });
  }

  // --- Reader view + picture-in-picture --------------------------------------

  /** Reader view on/off for a tab (default: the active one). */
  async toggleReader(tabId?: number): Promise<void> {
    const id = tabId ?? this.tabs.list().find((t) => t.active)?.id;
    const wc = id == null ? undefined : this.tabs.webContentsFor(id);
    if (id == null || !wc || wc.isDestroyed()) return;
    const source = this.tabs.readerSource(id);
    if (source) {
      // Leave: Back if the article is right behind us (keeps its scroll position), else load it.
      const nav = wc.navigationHistory;
      const prev = nav.canGoBack() ? nav.getEntryAtIndex(nav.getActiveIndex() - 1) : null;
      if (prev?.url === source) nav.goBack();
      else void wc.loadURL(source).catch(() => {});
      return;
    }
    const page = wc.getURL();
    if (!/^https?:/i.test(page)) return this.notice('Reader view works on web pages');
    try {
      const article = await extractArticle(wc);
      const url = article && readerUrl(article, page);
      if (!article) return this.notice('No article found on this page for Reader view');
      if (!url) return this.notice('This article is too long for Reader view');
      if (wc.isDestroyed() || wc.getURL() !== page) return; // the user moved on meanwhile
      this.tabs.showReader(id, url, page);
    } catch (e) {
      console.warn('[bro] reader view failed:', e);
      this.notice('Reader view couldn’t read this page');
    }
  }

  /** Float the page's video (or bring it back). */
  async pip(wc = this.tabs.activeWebContents): Promise<void> {
    if (!wc || wc.isDestroyed()) return;
    const msg = await togglePip(wc).catch(() => 'Picture-in-picture failed');
    if (msg) this.notice(msg);
  }

  /** A short message in the toolbar (e.g. "No video on this page"). */
  notice(text: string): void {
    this.chrome.webContents.send(Event.Notice, text);
  }

  // --- Command palette / tab search ---------------------------------------------

  showPalette(mode: PaletteMode): void {
    this.palette.toggle(mode);
  }

  paletteData(): PaletteData {
    const lib = this.library;
    return {
      mode: 'all',
      tabs: this.tabs.list(),
      closed: this.tabs.closedTabs(),
      commands: COMMANDS.filter((c) => c.id !== 'app.palette').map((c) => ({
        id: c.id,
        label: c.label,
        keys: this.shortcuts.accelFor(c.id) ?? '',
      })),
      bookmarks: lib.getBookmarks().map((b) => ({ url: b.url, title: b.title })),
      history: lib.getHistory().slice(0, 400).map((h) => ({ url: h.url, title: h.title })),
    };
  }

  // --- Sidebar web panels -----------------------------------------------------------

  /** Dock the active tab's site in the sidebar. */
  addPanel(): void {
    const info = this.tabs.activeInfo();
    if (!info || !/^https?:/i.test(info.url)) return this.notice('Open a website first, then add it to the sidebar');
    if (!this.getPrefs().sidebar) this.setPrefs({ sidebar: true });
    this.panels.add(info.url, info.title);
  }

  showPanelMenu(id: string): void {
    const p = this.panels.list().find((x) => x.id === id);
    if (!p) return;
    Menu.buildFromTemplate([
      { label: p.title, enabled: false },
      { type: 'separator' },
      { label: 'Reload', click: () => this.panels.reload(id) },
      { label: 'Back to home page', click: () => this.panels.home(id) },
      { label: 'Open in a tab', click: () => this.tabs.newTab(p.url, { profileId: DEFAULT_PROFILE }) },
      { type: 'separator' },
      { label: 'Move up', click: () => this.panels.shift(id, -1) },
      { label: 'Move down', click: () => this.panels.shift(id, 1) },
      { label: 'Remove from sidebar', click: () => this.panels.remove(id) },
      { type: 'separator' },
      { label: 'Hide sidebar', click: () => this.setPrefs({ sidebar: false }) },
    ]).popup({ window: this.mw.win });
  }

  /** Bookmark (or un-bookmark) the active tab — used by Ctrl/Cmd+D. */
  bookmarkActiveTab(): void {
    const info = this.tabs.activeInfo();
    if (info) this.library.toggleBookmark(info.url, info.title);
  }

  // --- Save for offline --------------------------------------------------------

  /** Save a tab (default: the active one) for offline: page snapshot and/or its videos. */
  saveOffline(what: OfflineWhat, wc = this.tabs.activeWebContents, mediaUrl?: string): void {
    const ctx = wc && this.tabs.contextOf(wc);
    if (!wc || !ctx || !/^https?:/i.test(wc.getURL())) return;
    const partition = ctx.private ? PRIVATE_PARTITION : this.profiles.partition(ctx.profileId);
    this.offline.save(wc, { private: ctx.private, profileId: ctx.profileId, partition }, what, mediaUrl);
  }

  /** Native menu under the toolbar's "Save for offline" button. */
  showOfflineMenu(): void {
    const wc = this.tabs.activeWebContents;
    const url = wc?.getURL() ?? '';
    const web = /^https?:/i.test(url);
    const prefs = this.getPrefs();
    const tools = this.videoTools.getState();
    const playlist = web && /[?&]list=|\/playlist|\/course/i.test(url);
    const quality = VIDEO_QUALITIES.find(([q]) => q === prefs.videoQuality)?.[1].split(' — ')[0] ?? '720p HD';
    const menu = Menu.buildFromTemplate([
      { label: `Save page + video (${quality})`, enabled: web, click: () => this.saveOffline('page+video') },
      { label: 'Save video only', enabled: web, click: () => this.saveOffline('video') },
      { label: 'Save page only', enabled: web, click: () => this.saveOffline('page') },
      ...(playlist ? [{ label: 'Save the whole playlist / course', click: () => this.saveOffline('playlist') }] : []),
      { type: 'separator' },
      {
        label: 'Video quality',
        submenu: VIDEO_QUALITIES.map(([q, label]) => ({
          label,
          type: 'radio' as const,
          checked: prefs.videoQuality === q,
          click: () => this.setPrefs({ videoQuality: q }),
        })),
      },
      { label: 'Save English subtitles', type: 'checkbox', checked: prefs.videoSubtitles, click: () => this.setPrefs({ videoSubtitles: !prefs.videoSubtitles }) },
      { type: 'separator' },
      { label: 'Offline library (Ctrl+Shift+J)', click: () => this.openLibraryTab('offline') },
      ...(!tools.ready && !tools.installing
        ? [{ label: 'The first video save fetches the video tools (~50 MB, once)', enabled: false }]
        : []),
    ]);
    menu.popup({ window: this.mw.win });
  }

  // --- Find in page ----------------------------------------------------------

  showFind(): void {
    this.closeOverlay();
    this.chrome.webContents.send(Event.FindShow);
    this.chrome.webContents.focus();
  }

  find(p: FindPayload): void {
    this.lastFind = p.text;
    this.tabs.find(p);
  }

  /** F3 / Shift+F3: repeat the last search, or open the find bar if there is none. */
  findAgain(forward: boolean): void {
    if (!this.lastFind) return this.showFind();
    this.tabs.find({ text: this.lastFind, forward, newSession: false });
  }

  stopFind(): void {
    this.tabs.stopFind();
  }

  // --- Sessions --------------------------------------------------------------

  saveSession(name: string): void {
    this.sessions.save(name, this.tabs.snapshot().tabs);
  }

  /** Ctrl/Cmd+Shift+D: snapshot all tabs under a dated name, then show the list. */
  saveSessionNow(): void {
    const stamp = new Date().toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    this.saveSession(`Session ${stamp}`);
    this.openLibrary('sessions');
  }

  openSession(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    this.closeOverlay();
    this.tabs.restore(s.tabs, 0);
  }

  /** URLs handed over before the first tab exists; null once the window has loaded. */
  private pendingUrls: string[] | null = [];

  /** Open external links (command line, another app clicking a link) in new tabs. */
  openUrls(urls: string[]): void {
    if (!urls.length) return;
    if (this.pendingUrls) {
      this.pendingUrls.push(...urls);
      return;
    }
    this.closeOverlay();
    for (const url of urls) this.tabs.newTab(url);
  }

  private autosave(): void {
    if (this.closing) return;
    this.sessions.setLast(this.tabs.snapshot());
  }

  // --- Custom shortcuts ------------------------------------------------------

  private runCustom(s: CustomShortcut): void {
    if (s.global) {
      // Fired from another app: bring Bro forward to show the result.
      if (!this.mw.win.isVisible()) this.mw.win.show();
      this.mw.win.focus();
    }
    this.closeOverlay();
    if (s.newTab) this.tabs.newTab(s.target);
    else this.tabs.navigate(s.target);
  }

  // --- Persisted settings ----------------------------------------------------

  setAdblockEnabled(enabled: boolean): void {
    this.settingsCfg.update((s) => ({ ...s, adblockEnabled: enabled }));
    this.adblock.setEnabled(enabled);
  }

  getPrefs(): Prefs {
    return { ...DEFAULT_PREFS, ...this.prefs.get() };
  }

  setPrefs(p: Partial<Prefs>): void {
    const next = this.getPrefs();
    if (p.startup === 'restore' || p.startup === 'newtab') next.startup = p.startup;
    if (typeof p.downloadDir === 'string') next.downloadDir = p.downloadDir;
    if (typeof p.askWhereToSave === 'boolean') next.askWhereToSave = p.askWhereToSave;
    if (typeof p.downloadConnections === 'number' && Number.isFinite(p.downloadConnections)) {
      next.downloadConnections = Math.min(16, Math.max(1, Math.round(p.downloadConnections)));
    }
    if (typeof p.maxDownloads === 'number' && Number.isFinite(p.maxDownloads)) {
      next.maxDownloads = Math.min(10, Math.max(1, Math.round(p.maxDownloads)));
    }
    if (typeof p.torrents === 'boolean') next.torrents = p.torrents;
    if (typeof p.videoQuality === 'number' && VIDEO_QUALITIES.some(([q]) => q === p.videoQuality)) next.videoQuality = p.videoQuality;
    if (typeof p.videoSubtitles === 'boolean') next.videoSubtitles = p.videoSubtitles;
    if (typeof p.screenshotGuard === 'boolean') next.screenshotGuard = p.screenshotGuard;
    if (typeof p.verticalTabs === 'boolean') next.verticalTabs = p.verticalTabs;
    if (typeof p.sidebar === 'boolean') next.sidebar = p.sidebar;
    if (typeof p.tabSleepMinutes === 'number' && SLEEP_CHOICES.includes(p.tabSleepMinutes)) next.tabSleepMinutes = p.tabSleepMinutes;
    const relayout = next.verticalTabs !== this.getPrefs().verticalTabs || next.sidebar !== this.getPrefs().sidebar;
    if (!next.sidebar) this.panels.close();
    this.prefs.set(next);
    if (relayout) this.layout();
    this.send(Event.PrefsChanged, next);
    this.screenshotGuard.setEnabled(next.screenshotGuard); // Linux screenshot guard on/off
    this.downloads.schedule(); // a higher limit starts queued downloads right away
  }

  // --- Downloads ---------------------------------------------------------------

  /** Downloads page → "New download": a web address or a magnet link, in the profile on screen. */
  addDownload(raw: string): string | null {
    const url = raw.trim();
    if (/^magnet:/i.test(url)) return this.openMagnet(url);
    if (!/^https?:\/\/\S+$/i.test(url)) return 'Paste a web address (https://…) or a magnet link.';
    this.currentSession().downloadURL(url);
    return null;
  }

  /** A magnet link was clicked or typed. `wc` = the tab it came from (private tabs stay private). */
  openMagnet(url: string, wc?: WebContents): string | null {
    if (!this.getPrefs().torrents) {
      void shell.openExternal(url).catch(() => {}); // the system's torrent app
      return null;
    }
    const ctx = wc && this.tabs.contextOf(wc);
    const isPrivate = !!ctx?.private;
    const profileId = ctx?.profileId ?? this.currentProfile();
    const err = this.downloads.addTorrent(url, {
      private: isPrivate,
      profileId,
      partition: isPrivate ? PRIVATE_PARTITION : this.profiles.partition(profileId),
    });
    if (!err && wc) this.openLibraryTab('downloads'); // show it, like a download starting
    return err;
  }

  // --- Layout --------------------------------------------------------------

  /**
   * The area tabs (and Settings/Library) get: below the top bar, right of the vertical
   * tabs column, left of the sidebar rail and any open web panel.
   */
  private tabRegion() {
    const [w, h] = this.mw.win.getContentSize();
    const prefs = this.getPrefs();
    const left = prefs.verticalTabs ? VTABS_W : 0;
    const rail = prefs.sidebar ? RAIL_W : 0;
    const panel = prefs.sidebar && this.panels?.isOpen ? Math.min(PANEL_W, Math.max(0, w - left - rail - 320)) : 0;
    return { x: left, y: CHROME_H, width: Math.max(0, w - left - rail - panel), height: Math.max(0, h - CHROME_H) };
  }

  private layout(): void {
    const [w, h] = this.mw.win.getContentSize();
    // The chrome UI fills the window *under* every other view: the top bar, the vertical
    // tabs column, the sidebar rail and the split-view divider are the parts left uncovered.
    this.chrome.setBounds({ x: 0, y: 0, width: w, height: h });
    const r = this.tabRegion();
    this.tabs.layout();
    if (this.open) this.open.setBounds(r);
    const panelW = w - (this.getPrefs().sidebar ? RAIL_W : 0) - (r.x + r.width);
    this.panels?.layout(panelW > 0 ? { x: r.x + r.width, y: CHROME_H, width: panelW, height: r.height } : null);
    this.palette?.place();
    this.sendLayout();
  }

  private sendLayout(): void {
    const p = this.getPrefs();
    const state: LayoutState = { verticalTabs: p.verticalTabs, sidebar: p.sidebar, splitX: this.splitX };
    if (!this.chrome.webContents.isDestroyed()) this.chrome.webContents.send(Event.Layout, state);
  }

  private send(channel: string, payload: unknown): void {
    for (const v of [this.chrome, ...this.overlays]) {
      if (!v.webContents.isDestroyed()) v.webContents.send(channel, payload);
    }
    // Library tabs (bro://downloads, bro://offline…) get the same live updates.
    for (const wc of this.tabs?.internalWebContents() ?? []) wc.send(channel, payload);
  }

  /** Persist pending writes and release global hotkeys (window closed / app quitting). */
  flush(): void {
    this.settingsCfg.flush();
    this.prefs.flush();
    for (const lib of this.libraries.values()) lib.flush();
    this.sessions.flush();
    this.search.flush();
    this.profiles.flush();
    this.downloads.flush();
    this.offline.flush();
    this.cleanShare.dispose();
    this.screenshotGuard.dispose();
    clearInterval(this.sleepTimer);
    this.panels.dispose();
    this.shortcuts.dispose();
  }
}
