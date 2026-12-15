/** A fake host socket, a fake `chrome.*`, a fake fetch and a clock the test moves by hand. */

import type {
  ChromeApi,
  Clock,
  InjectionResult,
  ListedTab,
  Platform,
  SessionRule,
  SocketLike,
  StorageArea,
  TabInfo,
} from "../src/platform";
import type { HelperInMsg } from "../src/protocol";

export class FakeClock implements Clock {
  time = 1_000_000;
  private timers: { at: number; fn: () => void; live: boolean }[] = [];

  now(): number {
    return this.time;
  }

  after(ms: number, fn: () => void): () => void {
    const timer = { at: this.time + ms, fn, live: true };
    this.timers.push(timer);
    return () => {
      timer.live = false;
    };
  }

  /** Move time on, running every timer that comes due, in order, letting promises settle between. */
  async advance(ms: number): Promise<void> {
    const end = this.time + ms;
    for (;;) {
      const due = this.timers
        .filter((timer) => timer.live && timer.at <= end)
        .sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      this.time = Math.max(this.time, due.at);
      due.live = false;
      due.fn();
      await settle();
    }
    this.time = end;
    this.timers = this.timers.filter((timer) => timer.live);
    await settle();
  }

  pending(): number {
    return this.timers.filter((timer) => timer.live).length;
  }
}

/**
 * Let every promise chain that can move, move. Microtasks plus a few `setImmediate` turns (for
 * Response bodies): no timer, so it never waits on the wall clock or a 1 ms timer clamp under load.
 */
export async function settle(): Promise<void> {
  for (let round = 0; round < 5; round++) {
    for (let i = 0; i < 50; i++) await Promise.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export class FakeSocket implements SocketLike {
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  /** Frames the extension sent, parsed. */
  readonly sent: HelperInMsg[] = [];
  closedByClient = false;

  constructor(readonly url: string) {}

  send(data: string): void {
    if (this.readyState !== 1) throw new Error("send on a socket that is not open");
    this.sent.push(JSON.parse(data) as HelperInMsg);
  }

  close(): void {
    this.closedByClient = true;
    this.readyState = 3;
  }

  // ---- what the host does

  accept(): void {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }

  /** The connection never opens: nothing listens on the port. */
  refuse(): void {
    this.readyState = 3;
    this.onerror?.(new Event("error"));
    this.onclose?.(new CloseEvent("close", { code: 1006, reason: "" }));
  }

  drop(code = 1006, reason = ""): void {
    this.readyState = 3;
    this.onclose?.(new CloseEvent("close", { code, reason }));
  }

  receive(frame: unknown): void {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }

  /** The sent frames of one type. */
  of<T extends HelperInMsg["type"]>(type: T): Extract<HelperInMsg, { type: T }>[] {
    return this.sent.filter((frame) => frame.type === type) as Extract<HelperInMsg, { type: T }>[];
  }
}

export class FakeStorage implements StorageArea {
  data: Record<string, unknown> = {};

  async get(keys: string[]): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const key of keys) if (key in this.data) out[key] = structuredClone(this.data[key]);
    return out;
  }

  async set(items: Record<string, unknown>): Promise<void> {
    for (const [key, value] of Object.entries(items)) this.data[key] = structuredClone(value);
  }

  async remove(keys: string[]): Promise<void> {
    for (const key of keys) delete this.data[key];
  }
}

/** A 2x3 PNG's first bytes: signature, then IHDR with width 2 and height 3. */
export const TINY_PNG_BASE64 = btoa(
  String.fromCharCode(
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
    0, 0, 0, 2, 0, 0, 0, 3,
    8, 6, 0, 0, 0,
  ),
);

export class FakeChrome implements ChromeApi {
  local = new FakeStorage();
  session = new FakeStorage();
  scriptsAllowed = true;
  tabs: TabInfo[] = [];
  nextTabId = 100;
  rules: SessionRule[] = [];
  cookieJar: Record<string, string> = {};
  executed: { tabId: number; code: string; world: string }[] = [];
  /** What `userScripts.execute` answers; the default runs nothing and answers 42. */
  onExecute: (injection: { tabId: number; code: string; world: string }) => Promise<InjectionResult[]> =
    async () => [{ result: 42 }];
  activated: number[] = [];
  /** What `tabs` lists: the tabs of the normal windows, in any order. */
  listedTabs: ListedTab[] = [];
  focusedWindowId: number | null = null;

  // ---- chrome.debugger
  /** Tabs this extension is attached to. */
  debugged = new Set<number>();
  /** Tabs another debugger or DevTools holds. */
  heldByOthers = new Set<number>();
  debuggerCalls: string[] = [];
  /** Every `sendCommand`, as the extension made it. */
  debuggerSent: { target: { tabId: number; sessionId?: string }; method: string; params: unknown }[] = [];
  /** What `sendCommand` answers; the default answers `{}`. */
  onDebuggerSend: (
    target: { tabId: number; sessionId?: string },
    method: string,
    params: Record<string, unknown>,
  ) => Promise<unknown> = async () => ({});
  /** Other extensions' iframes per tab (their extension ids): Chrome refuses to attach while there are any. */
  foreignFrameIds = new Map<number, string[]>();
  /** How many times a removed frame is put back at once (Infinity: always). */
  frameComesBack = new Map<number, number>();
  /** How many attaches Chrome accepts although a frame was put back (it is still loading), per tab. */
  acceptDespiteFrames = new Map<number, number>();
  /** Tabs whose scripts never answer (a busy page). */
  hangScripts = new Set<number>();
  /** Run once at the start of the next `foreignFrames`, to let something happen during a look. */
  beforeLook: (() => Promise<void>) | null = null;
  /** Tabs where no script can run. */
  scriptsBlocked = new Set<number>();
  removedFrameCalls = 0;
  /** Held once at the start of the next `tabsGet`, to stop an answer midway. */
  gateTabsGet: (() => Promise<void>) | null = null;
  /** Held at the start of every `removeForeignFrames`. */
  gateRemoveFrames: (() => Promise<void>) | null = null;
  private eventListeners: ((source: { tabId?: number; sessionId?: string }, method: string, params?: object) => void)[] = [];
  private detachListeners: ((source: { tabId?: number }, reason: string) => void)[] = [];

  extensionVersion(): string {
    return "0.1.0";
  }

  browser(): string {
    return "Chrome 141";
  }

  async os(): Promise<string> {
    return "Windows";
  }

  userScriptsAllowed(): boolean {
    return this.scriptsAllowed;
  }

  async userScriptsExecute(injection: {
    tabId: number;
    code: string;
    world: "USER_SCRIPT" | "MAIN";
  }): Promise<InjectionResult[]> {
    if (!this.scriptsAllowed) throw new Error("userScripts is not allowed");
    this.executed.push(injection);
    return this.onExecute(injection);
  }

  async tabsQuery(): Promise<TabInfo[]> {
    return this.tabs.map((tab) => ({ ...tab }));
  }

  async tabsGet(tabId: number): Promise<TabInfo> {
    const gate = this.gateTabsGet;
    this.gateTabsGet = null;
    if (gate !== null) await gate();
    const tab = this.tabs.find((each) => each.id === tabId);
    if (tab === undefined) throw new Error(`No tab with id: ${tabId}.`);
    return { ...tab };
  }

  async tabsCreate(props: { url: string; active: boolean }): Promise<TabInfo> {
    const tab: TabInfo = { id: this.nextTabId++, url: props.url, status: "complete", windowId: 1, active: props.active };
    this.tabs.push(tab);
    return { ...tab };
  }

  async tabsActivate(tabId: number): Promise<void> {
    const tab = this.tabs.find((each) => each.id === tabId);
    if (tab === undefined) throw new Error(`No tab with id: ${tabId}.`);
    for (const other of this.tabs) if (other.windowId === tab.windowId) other.active = false;
    tab.active = true;
    this.activated.push(tabId);
  }

  async captureVisibleTab(windowId: number): Promise<string> {
    if (!this.tabs.some((tab) => tab.windowId === windowId && tab.active)) throw new Error("no visible tab");
    return `data:image/png;base64,${TINY_PNG_BASE64}`;
  }

  async tabsListNormal(): Promise<{ tabs: ListedTab[]; focusedWindowId: number | null }> {
    return { tabs: this.listedTabs.map((tab) => ({ ...tab })), focusedWindowId: this.focusedWindowId };
  }

  async debuggerAttach(tabId: number): Promise<void> {
    this.debuggerCalls.push(`attach ${tabId}`);
    const tab = this.tabs.find((each) => each.id === tabId);
    if (tab === undefined) throw new Error(`No tab with id: ${tabId}.`);
    if (tab.url.startsWith("chrome://")) throw new Error(`Cannot access a chrome:// URL`);
    const lenient = this.acceptDespiteFrames.get(tabId) ?? 0;
    if (lenient > 0 && (this.foreignFrameIds.get(tabId)?.length ?? 0) > 0) {
      this.acceptDespiteFrames.set(tabId, lenient - 1);
      this.debugged.add(tabId);
      return;
    }
    if (tab.url.startsWith("chrome-extension://") || (this.foreignFrameIds.get(tabId)?.length ?? 0) > 0) {
      throw new Error("Cannot access a chrome-extension:// URL of different extension");
    }
    if (this.heldByOthers.has(tabId) || this.debugged.has(tabId)) {
      throw new Error(`Another debugger is already attached to the tab with id: ${tabId}.`);
    }
    this.debugged.add(tabId);
  }

  async debuggerDetach(tabId: number): Promise<void> {
    this.debuggerCalls.push(`detach ${tabId}`);
    if (!this.debugged.delete(tabId)) throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
  }

  async debuggerSend(
    target: { tabId: number; sessionId?: string },
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    this.debuggerSent.push({ target, method, params });
    return this.onDebuggerSend(target, method, params);
  }

  onDebuggerEvent(
    listener: (source: { tabId?: number; sessionId?: string }, method: string, params?: object) => void,
  ): void {
    this.eventListeners.push(listener);
  }

  onDebuggerDetach(listener: (source: { tabId?: number }, reason: string) => void): void {
    this.detachListeners.push(listener);
  }

  /** Chrome says a CDP event came from a tab (or one of its child sessions). */
  emitDebuggerEvent(source: { tabId?: number; sessionId?: string }, method: string, params?: object): void {
    for (const listener of this.eventListeners) listener(source, method, params);
  }

  /** Chrome ended the session: the tab closed, or the reader clicked Cancel on the bar. */
  emitDebuggerDetach(tabId: number, reason: string): void {
    this.debugged.delete(tabId);
    for (const listener of this.detachListeners) listener({ tabId }, reason);
  }

  async foreignFrames(tabId: number): Promise<string[]> {
    if (this.hangScripts.has(tabId)) return new Promise<string[]>(() => undefined);
    const before = this.beforeLook;
    this.beforeLook = null;
    if (before !== null) await before();
    if (this.scriptsBlocked.has(tabId)) throw new Error("Cannot access contents of the page.");
    return [...(this.foreignFrameIds.get(tabId) ?? [])];
  }

  async removeForeignFrames(tabId: number): Promise<string[]> {
    if (this.gateRemoveFrames !== null) await this.gateRemoveFrames();
    if (this.hangScripts.has(tabId)) return new Promise<string[]>(() => undefined);
    this.removedFrameCalls++;
    const ids = await this.foreignFrames(tabId);
    const back = this.frameComesBack.get(tabId) ?? 0;
    if (back > 0) this.frameComesBack.set(tabId, back - 1);
    else this.foreignFrameIds.delete(tabId);
    return ids;
  }

  async sessionRules(): Promise<{ id: number }[]> {
    return this.rules.map((rule) => ({ id: rule.id }));
  }

  async updateSessionRules(change: { addRules?: SessionRule[]; removeRuleIds?: number[] }): Promise<void> {
    const remove = new Set(change.removeRuleIds ?? []);
    this.rules = this.rules.filter((rule) => !remove.has(rule.id));
    this.rules.push(...(change.addRules ?? []));
  }

  async cookies(_url: string, name: string): Promise<{ name: string; value: string }[]> {
    const value = this.cookieJar[name];
    return value === undefined ? [] : [{ name, value }];
  }
}

export type FetchCall = { url: string; init: RequestInit; rulesAtFetch: SessionRule[] };

export function fakePlatform() {
  const clock = new FakeClock();
  const chrome = new FakeChrome();
  const sockets: FakeSocket[] = [];
  const fetches: FetchCall[] = [];
  let answer: (url: string, init: RequestInit) => Promise<Response> = async () =>
    new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  const platform: Platform = {
    chrome,
    clock,
    openSocket(url) {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    fetch(url, init) {
      fetches.push({ url, init, rulesAtFetch: structuredClone(chrome.rules) });
      return answer(url, init);
    },
  };
  return {
    platform,
    clock,
    chrome,
    sockets,
    fetches,
    /** The socket the client opened last. */
    socket(): FakeSocket {
      const last = sockets.at(-1);
      if (last === undefined) throw new Error("no socket opened");
      return last;
    },
    answerFetch(fn: (url: string, init: RequestInit) => Promise<Response>) {
      answer = fn;
    },
  };
}
