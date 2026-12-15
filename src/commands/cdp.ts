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
/** A script in a busy page can be held for ever: every lookup is given this long. */
const SCRIPT_MS = 1_000;
const TIMED_OUT = Symbol("timed out");
const DEFAULT_REFUSAL = `Cannot access a ${FOREIGN_FRAME_REFUSAL}`;

function isForeignFrameRefusal(error: unknown): boolean {
  return messageOf(error).includes(FOREIGN_FRAME_REFUSAL);
}

export class CdpRelay {
  private readonly attached = new Set<number>();
  /** Counts `detachAll`s: an attach that began before one must not leave its tab attached. */
  private epoch = 0;
  /** A `cdpDetached` still being worked out, per tab: an attach for that tab waits for it to go out. */
  private readonly pendingReports = new Map<number, Promise<void>>();
  /** Tabs being attached, with the reason Chrome detached them meanwhile (they are not in `attached` yet). */
  private readonly attempts = new Map<number, { detachedBy: string | null }>();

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
      if (source.tabId === undefined) return;
      const tabId = source.tabId;
      if (!this.attached.delete(tabId)) {
        // Mid-attach: no frame goes out for an attach that has not been answered; `attach` reads this.
        const attempt = this.attempts.get(tabId);
        if (attempt !== undefined) attempt.detachedBy ??= reason;
        return;
      }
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
   * the reason is "extension_frame". A lookup that fails or hangs gives Chrome's own reason.
   */
  private async detachReason(tabId: number, chromeReason: string): Promise<string> {
    const look = async (): Promise<string> => {
      await this.platform.chrome.tabsGet(tabId);
      return (await this.lookForFrames(tabId)).length > 0 ? "extension_frame" : chromeReason;
    };
    const answer = await this.bounded(look()).catch(() => chromeReason);
    return answer === TIMED_OUT ? chromeReason : answer;
  }

  /** `work`, or `TIMED_OUT` when it has not answered within `SCRIPT_MS` on the platform's clock. */
  private bounded<T>(work: Promise<T>): Promise<T | typeof TIMED_OUT> {
    return new Promise((resolve, reject) => {
      const cancel = this.platform.clock.after(SCRIPT_MS, () => resolve(TIMED_OUT));
      work.then(
        (value) => (cancel(), resolve(value)),
        (error: unknown) => (cancel(), reject(error)),
      );
    });
  }

  /** Other extensions' frames in the tab, look only; a script that fails or hangs sees none. */
  private async lookForFrames(tabId: number): Promise<string[]> {
    const found = await this.bounded(this.platform.chrome.foreignFrames(tabId)).catch(() => []);
    return found === TIMED_OUT ? [] : found;
  }

  /**
   * Attach, with strip rounds when another extension's iframe is in the way. Chrome either refuses
   * ("chrome-extension:// URL of different extension") or accepts while the frame is still loading
   * and then fails every command, so a fresh attach is always followed by a look (look only). Each
   * of at most `MAX_STRIP_ROUNDS` rounds removes the iframes and attaches again; nothing is removed
   * unless Chrome refused or a frame was seen.
   */
  async attach(spec: HelperCdpAttachSpec): Promise<HelperCdpAttachValue> {
    const { tabId } = spec;
    // Before any wait: a socket that closes while this attach waits must still be seen.
    const epoch = this.epoch;
    // A detach report in flight for this tab goes out before anything this attach makes.
    await this.pendingReports.get(tabId);
    const tab = await currentTab(this.platform, tabId);
    if (this.epoch !== epoch) throw interrupted();
    if (this.attached.has(tabId)) return { url: tab.url, removedFrames: [] };
    const attempt: { detachedBy: string | null } = { detachedBy: null };
    this.attempts.set(tabId, attempt);
    const removed = new Set<string>();
    const ids = (): string[] | undefined => (removed.size > 0 ? [...removed] : undefined);
    let refusal = DEFAULT_REFUSAL;
    try {
      for (let round = 0; round <= MAX_STRIP_ROUNDS; round++) {
        if (round > 0) {
          if (round > 1) await sleep(this.platform.clock, STRIP_PAUSE_MS);
          let found: string[] | typeof TIMED_OUT;
          try {
            found = await this.bounded(this.platform.chrome.removeForeignFrames(tabId));
          } catch {
            found = TIMED_OUT;
          }
          // No script can run here (another extension's own page, a chrome:// page) or it hangs: Chrome's refusal stands.
          if (found === TIMED_OUT) throw new CommandError("refused", refusal, ids());
          for (const id of found) removed.add(id);
          if (this.epoch !== epoch) throw interrupted();
        }
        let attached = false;
        attempt.detachedBy = null; // what an earlier round's own detach may have reported
        try {
          await this.platform.chrome.debuggerAttach(tabId);
          attached = true;
        } catch (error) {
          if (isForeignFrameRefusal(error)) refusal = messageOf(error);
          else if (await this.reclaim(tabId)) attached = true;
          else throw new CommandError("refused", messageOf(error), ids());
        }
        if (!attached) continue;
        const back = await this.lookForFrames(tabId);
        if (this.epoch !== epoch) {
          // The socket closed meanwhile and `detachAll` has run: nobody is driving, so no debugging bar.
          await this.platform.chrome.debuggerDetach(tabId).catch(() => undefined);
          throw interrupted();
        }
        const reason = attempt.detachedBy;
        if (reason !== null) {
          // Chrome ended the session while we were checking: it is not attached, whatever the look saw.
          attempt.detachedBy = null;
          if (reason !== "target_closed") {
            throw new CommandError("refused", `Chrome detached the debugger while attaching (${reason}).`, ids());
          }
          await currentTab(this.platform, tabId);
        } else if (back.length === 0) {
          this.attached.add(tabId);
          return { url: tab.url, removedFrames: [...removed] };
        } else {
          await this.platform.chrome.debuggerDetach(tabId).catch(() => undefined);
        }
      }
      throw new CommandError("refused", refusal, [...removed]);
    } finally {
      if (this.attempts.get(tabId) === attempt) this.attempts.delete(tabId);
    }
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
