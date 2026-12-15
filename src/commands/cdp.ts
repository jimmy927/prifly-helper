/**
 * `tabs`, `cdpAttach`, `cdpSend`, `cdpDetach`: a prifly session reads and drives
 * one of the reader's own tabs through `chrome.debugger` (CDP 1.3).
 *
 * None of these needs user scripts, and none waits on another: `cdpSend`s run
 * as concurrently as the host sends them, as a CDP client does. The only state
 * is the set of tabs this Helper attached, in memory: when the socket closes
 * every one is detached (Chrome's "started debugging this browser" bar must not
 * stay up with nobody driving), so the host treats every attachment as gone on
 * reconnect and attaches again.
 */

import type { Platform } from "../platform";
import type {
  HelperCdpAttachSpec,
  HelperCdpAttachValue,
  HelperCdpDetachSpec,
  HelperCdpDetachValue,
  HelperCdpDetached,
  HelperCdpEvent,
  HelperCdpSendSpec,
  HelperCdpSendValue,
  HelperTabsValue,
} from "../protocol";
import { CommandError, currentTab, messageOf } from "./common";

export type CdpFrame = HelperCdpEvent | HelperCdpDetached;

export class CdpRelay {
  private readonly attached = new Set<number>();

  /** `emit` sends a frame if the socket is open and drops it otherwise: events are never kept for a reconnect. */
  constructor(
    private readonly platform: Platform,
    private readonly emit: (frame: CdpFrame) => void,
  ) {
    platform.chrome.onDebuggerEvent((source, method, params) => {
      if (source.tabId === undefined || !this.attached.has(source.tabId)) return;
      this.emit({
        type: "cdpEvent",
        tabId: source.tabId,
        sessionId: source.sessionId ?? null,
        method,
        params: params ?? {},
      });
    });
    platform.chrome.onDebuggerDetach((source, reason) => {
      if (source.tabId === undefined || !this.attached.delete(source.tabId)) return;
      this.emit({ type: "cdpDetached", tabId: source.tabId, reason });
    });
  }

  async tabs(): Promise<HelperTabsValue> {
    const { tabs, focusedWindowId } = await this.platform.chrome.tabsListNormal();
    const sorted = [...tabs].sort((a, b) => a.windowId - b.windowId || a.index - b.index);
    return {
      tabs: sorted.map((tab) => ({
        tabId: tab.id,
        windowId: tab.windowId,
        title: tab.title,
        url: tab.url,
        active: tab.active,
        focusedWindow: tab.windowId === focusedWindowId,
      })),
    };
  }

  async attach(spec: HelperCdpAttachSpec): Promise<HelperCdpAttachValue> {
    const tab = await currentTab(this.platform, spec.tabId);
    if (this.attached.has(spec.tabId)) return { url: tab.url };
    try {
      await this.platform.chrome.debuggerAttach(spec.tabId);
    } catch (error) {
      if (!(await this.reclaim(spec.tabId))) throw new CommandError("refused", messageOf(error));
    }
    this.attached.add(spec.tabId);
    return { url: tab.url };
  }

  /**
   * An attachment of this extension that outlived the worker's memory (Chrome kept it, the set is
   * gone) makes `attach` fail "already attached": detaching succeeds only for our own, so a tab
   * another debugger or DevTools holds still reads as refused.
   */
  private async reclaim(tabId: number): Promise<boolean> {
    try {
      await this.platform.chrome.debuggerDetach(tabId);
      await this.platform.chrome.debuggerAttach(tabId);
      return true;
    } catch {
      return false;
    }
  }

  async send(spec: HelperCdpSendSpec): Promise<HelperCdpSendValue> {
    if (!this.attached.has(spec.tabId)) {
      throw new CommandError("cdp", `Tab ${spec.tabId} is not attached: attach it first.`);
    }
    const target = spec.sessionId === null ? { tabId: spec.tabId } : { tabId: spec.tabId, sessionId: spec.sessionId };
    try {
      return { result: await this.platform.chrome.debuggerSend(target, spec.method, spec.params) };
    } catch (error) {
      throw new CommandError("cdp", messageOf(error));
    }
  }

  async detach(spec: HelperCdpDetachSpec): Promise<HelperCdpDetachValue> {
    if (!this.attached.delete(spec.tabId)) return {};
    // Gone from the set first: a tab closed meanwhile is detached all the same.
    await this.platform.chrome.debuggerDetach(spec.tabId).catch((error: unknown) => {
      console.warn("prifly Helper: could not detach tab", spec.tabId, messageOf(error));
    });
    return {};
  }

  /** The socket closed (or is being replaced): let go of every tab. */
  async detachAll(): Promise<void> {
    const tabs = [...this.attached];
    this.attached.clear();
    await Promise.all(
      tabs.map((tabId) =>
        this.platform.chrome.debuggerDetach(tabId).catch((error: unknown) => {
          console.warn("prifly Helper: could not detach tab", tabId, messageOf(error));
        }),
      ),
    );
  }
}
