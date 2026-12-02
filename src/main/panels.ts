import { randomUUID } from 'node:crypto';
import { WebContentsView, shell, type BrowserWindow, type Session, type WebContents } from 'electron';
import { JsonStore } from './store';
import { Event, type PanelsState, type WebPanel } from '../shared/ipc-contract';

/**
 * Sidebar web panels (Opera / Vivaldi): sites docked at the right edge — chat,
 * AI, music — that open beside whatever tab you're on. A panel's page keeps
 * running after it's closed (messages keep arriving), and links in it open as
 * normal tabs.
 */

const DEFAULT_PANELS: WebPanel[] = [
  { id: 'whatsapp', url: 'https://web.whatsapp.com/', title: 'WhatsApp' },
  { id: 'telegram', url: 'https://web.telegram.org/a/', title: 'Telegram' },
  { id: 'chatgpt', url: 'https://chatgpt.com/', title: 'ChatGPT' },
  { id: 'claude', url: 'https://claude.ai/', title: 'Claude' },
];

export interface PanelHost {
  win: BrowserWindow;
  send(channel: string, payload: unknown): void;
  /** Session panels browse in (the default profile's: same logins as your tabs). */
  session(): Session;
  /** Each panel's webContents (keyboard shortcuts, right-click menu). */
  onWebContents(wc: WebContents): void;
  openTab(url: string): void;
  /** Open/close changed the space left for tabs. */
  relayout(): void;
}

export class WebPanels {
  private readonly store = new JsonStore<WebPanel[]>('panels', DEFAULT_PANELS);
  private readonly views = new Map<string, WebContentsView>();
  private openId: string | null = null;

  constructor(private host: PanelHost) {}

  list(): WebPanel[] {
    return this.store.get();
  }

  state(): PanelsState {
    return { panels: this.list(), open: this.openId };
  }

  get isOpen(): boolean {
    return this.openId != null;
  }

  toggle(id: string): void {
    if (!this.list().some((p) => p.id === id)) return;
    this.openId = this.openId === id ? null : id;
    if (this.openId) this.viewFor(this.openId);
    this.changed();
    if (this.openId) this.views.get(this.openId)?.webContents.focus();
  }

  close(): void {
    if (!this.openId) return;
    this.openId = null;
    this.changed();
  }

  /** Dock a site (the active tab's) as a new panel; opens it. */
  add(url: string, title: string): void {
    if (!/^https?:/i.test(url)) return;
    const existing = this.list().find((p) => sameSite(p.url, url));
    if (existing) return this.toggle(existing.id);
    const panel: WebPanel = { id: randomUUID(), url, title: title.trim().slice(0, 40) || new URL(url).hostname };
    this.store.update((list) => [...list, panel]);
    this.openId = panel.id;
    this.viewFor(panel.id);
    this.changed();
  }

  remove(id: string): void {
    this.store.update((list) => list.filter((p) => p.id !== id));
    const v = this.views.get(id);
    if (v) {
      this.views.delete(id);
      try { this.host.win.contentView.removeChildView(v); } catch { /* gone */ }
      try { v.webContents.close(); } catch { /* gone */ }
    }
    if (this.openId === id) this.openId = null;
    this.changed();
  }

  /** Move a panel up (-1) or down (+1) in the rail. */
  shift(id: string, dir: -1 | 1): void {
    this.store.update((list) => {
      const i = list.findIndex((p) => p.id === id);
      const j = i + dir;
      if (i === -1 || j < 0 || j >= list.length) return list;
      const next = [...list];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
    this.changed();
  }

  reload(id: string): void {
    this.views.get(id)?.webContents.reload();
  }

  /** Back to the panel's home page (e.g. after following a link inside it). */
  home(id: string): void {
    const p = this.list().find((x) => x.id === id);
    if (p) void this.views.get(id)?.webContents.loadURL(p.url).catch(() => {});
  }

  /** Place the open panel (or hide them all). Called by Browser.layout(). */
  layout(bounds: { x: number; y: number; width: number; height: number } | null): void {
    for (const [id, v] of this.views) {
      const show = !!bounds && id === this.openId;
      v.setVisible(show);
      if (show) {
        this.host.win.contentView.addChildView(v); // above the tabs
        v.setBounds(bounds!);
      }
    }
  }

  dispose(): void {
    for (const v of this.views.values()) {
      try { v.webContents.close(); } catch { /* gone */ }
    }
    this.views.clear();
    this.store.flush();
  }

  private viewFor(id: string): WebContentsView {
    let v = this.views.get(id);
    if (v) return v;
    const p = this.list().find((x) => x.id === id)!;
    v = new WebContentsView({
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, session: this.host.session() },
    });
    const wc = v.webContents;
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) this.host.openTab(url);
      else void shell.openExternal(url).catch(() => {});
      return { action: 'deny' };
    });
    this.host.onWebContents(wc);
    void wc.loadURL(p.url).catch(() => {});
    this.views.set(id, v);
    this.host.win.contentView.addChildView(v);
    v.setVisible(false);
    return v;
  }

  private changed(): void {
    this.host.relayout();
    this.host.send(Event.PanelsChanged, this.state());
  }
}

function sameSite(a: string, b: string): boolean {
  try {
    return new URL(a).host === new URL(b).host;
  } catch {
    return false;
  }
}
