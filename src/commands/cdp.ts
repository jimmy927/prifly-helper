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

import { FOREIGN_FRAME_REFUSAL } from "../frames";
import { type Platform, sleep } from "../platform";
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

/** Rounds of strip-then-attach before a frame that keeps coming back ends the attach as refused. */
const MAX_STRIP_ROUNDS = 5;
const STRIP_PAUSE_MS = 100;

function isForeignFrameRefusal(error: unknown): boolean {
  return messageOf(error).includes(FOREIGN_FRAME_REFUSAL);
}

export class CdpRelay {
  private readonly attached = new Set<number>();
  /** Counts `detachAll`s: an attach that began before one must not leave its tab attached. */
  private epoch = 0;
  /** A `cdpDetached` still being worked out, per tab: an attach for that tab waits for it to go out. */
  private readonly pendingReports = new Map<number, Promise<void>>();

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
      // Out of the set at once, so a command sent now fails as "not attached", not as a Chrome error.
      if (source.tabId === undefined || !this.attached.delete(source.tabId)) return;
      const tabId = source.tabId;
      if (reason !== "target_closed") {
        this.emit({ type: "cdpDetached", tabId, reason });
        return;
      }
      const report = this.detachReason(tabId, reason).then((answer) => {
        this.emit({ type: "cdpDetached", tabId, reason: answer });
        if (this.pendingReports.get(tabId) === report) this.pendingReports.delete(tabId);
      });
      this.pendingReports.set(tabId, report);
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

  /**
   * Chrome says "target_closed" for a tab that closed and for another extension's iframe that
   * appeared in it. Only a tab that is still open can be the second: then, if such a frame is in it,
   * the reason is "extension_frame". A lookup that fails reads as the tab being gone.
   */
  private async detachReason(tabId: number, chromeReason: string): Promise<string> {
    try {
      await this.platform.chrome.tabsGet(tabId);
      const frames = await this.platform.chrome.foreignFrames(tabId);
      return frames.length > 0 ? "extension_frame" : chromeReason;
    } catch {
      return chromeReason;
    }
  }

  async attach(spec: HelperCdpAttachSpec): Promise<HelperCdpAttachValue> {
    const { tabId } = spec;
    // A detach report in flight for this tab goes out before anything this attach makes.
    await this.pendingReports.get(tabId);
    const tab = await currentTab(this.platform, tabId);
    if (this.attached.has(tabId)) return { url: tab.url, removedFrames: [] };
    const epoch = this.epoch;
    let removedFrames: string[] = [];
    try {
      await this.platform.chrome.debuggerAttach(tabId);
    } catch (error) {
      if (isForeignFrameRefusal(error)) {
        removedFrames = await this.stripAndAttach(tabId, messageOf(error), epoch);
      } else if (!(await this.reclaim(tabId))) {
        throw new CommandError("refused", messageOf(error));
      }
    }
    if (this.epoch !== epoch) {
      // The socket closed meanwhile and `detachAll` has run: nobody is driving, so no debugging bar.
      await this.platform.chrome.debuggerDetach(tabId).catch((error: unknown) => {
        console.warn("prifly Helper: could not detach tab", tabId, messageOf(error));
      });
      throw interrupted();
    }
    this.attached.add(tabId);
    return { url: tab.url, removedFrames };
  }

  /**
   * Chrome refused because another extension's iframe is in the tab: take those iframes out and
   * attach, again if one was put back meanwhile, at most `MAX_STRIP_ROUNDS` times. On success the
   * tab is attached (the caller records it); the answer is the ids of the extensions removed.
   */
  private async stripAndAttach(tabId: number, firstRefusal: string, epoch: number): Promise<string[]> {
    const removed = new Set<string>();
    const ids = (): string[] | undefined => (removed.size > 0 ? [...removed] : undefined);
    let refusal = firstRefusal;
    for (let round = 1; round <= MAX_STRIP_ROUNDS; round++) {
      let found: string[];
      try {
        found = await this.platform.chrome.removeForeignFrames(tabId);
      } catch {
        // No script can run here (another extension's own page, a chrome:// page): Chrome's refusal stands.
        throw new CommandError("refused", firstRefusal, ids());
      }
      for (const id of found) removed.add(id);
      if (this.epoch !== epoch) throw interrupted();
      try {
        await this.platform.chrome.debuggerAttach(tabId);
        // A frame put back at once can still be loading when Chrome checks: it accepts the attach
        // and then fails every command. Look once more (look only) before calling the tab attached.
        const back = await this.platform.chrome.foreignFrames(tabId).catch(() => []);
        if (back.length === 0) return [...removed];
        for (const id of back) removed.add(id);
        await this.platform.chrome.debuggerDetach(tabId).catch(() => undefined);
        refusal = firstRefusal;
      } catch (error) {
        refusal = messageOf(error);
        if (!isForeignFrameRefusal(error)) throw new CommandError("refused", refusal, ids());
      }
      if (round < MAX_STRIP_ROUNDS) await sleep(this.platform.clock, STRIP_PAUSE_MS);
      if (this.epoch !== epoch) throw interrupted();
    }
    throw new CommandError("refused", refusal, [...removed]);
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
    this.epoch++;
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

function interrupted(): CommandError {
  return new CommandError("interrupted", "The connection to prifly closed while this tab was being attached.");
}
