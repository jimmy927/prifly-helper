import { describe, expect, test } from "bun:test";
import { FIRST_RETRY_MS, HelperClient } from "../src/client";
import type { HelperResult } from "../src/protocol";
import { fakePlatform, settle } from "./fakes";

const PAIRING = { deviceId: "dev-1", token: "tok-1" };

async function welcomed() {
  const fake = fakePlatform();
  fake.chrome.local.data.pairing = PAIRING;
  const client = new HelperClient(fake.platform);
  await client.start();
  fake.socket().accept();
  await settle();
  fake.socket().receive({ type: "welcome", deviceId: PAIRING.deviceId, name: "Chrome 141" });
  await settle();
  return { ...fake, client };
}

type Ctx = Awaited<ReturnType<typeof welcomed>>;

async function command(ctx: Ctx, id: string, kind: string, spec: Record<string, unknown>) {
  ctx.socket().receive({ type: "command", id, kind, spec, timeoutMs: 5_000 });
  await settle();
}

function resultOf(ctx: Ctx, id: string): HelperResult {
  const result = ctx.socket().of("result").find((each) => each.commandId === id);
  if (result === undefined) throw new Error(`no result for ${id}`);
  return result;
}

function openTab(ctx: Ctx, id: number, url = "https://example.com/") {
  ctx.chrome.tabs.push({ id, url, status: "complete", windowId: 1, active: true });
}

async function attached(ctx: Ctx, tabId: number) {
  openTab(ctx, tabId);
  await command(ctx, `attach-${tabId}`, "cdpAttach", { tabId });
  expect(resultOf(ctx, `attach-${tabId}`).ok).toBe(true);
}

describe("tabs", () => {
  test("lists every normal window's tabs in window then index order", async () => {
    const ctx = await welcomed();
    ctx.chrome.listedTabs = [
      { id: 5, windowId: 2, index: 1, title: "Two b", url: "https://b.example/", active: false },
      { id: 3, windowId: 1, index: 1, title: "One b", url: "https://a.example/b", active: true },
      { id: 6, windowId: 2, index: 0, title: "Two a", url: "", active: true },
      { id: 2, windowId: 1, index: 0, title: "One a", url: "https://a.example/", active: false },
    ];
    ctx.chrome.focusedWindowId = 2;
    await command(ctx, "t1", "tabs", {});
    expect(resultOf(ctx, "t1")).toEqual({
      type: "result",
      commandId: "t1",
      ok: true,
      value: {
        tabs: [
          { tabId: 2, windowId: 1, title: "One a", url: "https://a.example/", active: false, focusedWindow: false },
          { tabId: 3, windowId: 1, title: "One b", url: "https://a.example/b", active: true, focusedWindow: false },
          { tabId: 6, windowId: 2, title: "Two a", url: "", active: true, focusedWindow: true },
          { tabId: 5, windowId: 2, title: "Two b", url: "https://b.example/", active: false, focusedWindow: true },
        ],
      },
    });
  });
});

describe("cdpAttach and cdpDetach", () => {
  test("attaches, answers the tab's url, and attaching again succeeds with the same value", async () => {
    const ctx = await welcomed();
    openTab(ctx, 10, "https://example.com/page");
    await command(ctx, "a1", "cdpAttach", { tabId: 10 });
    expect(resultOf(ctx, "a1")).toMatchObject({ ok: true, value: { url: "https://example.com/page" } });
    await command(ctx, "a2", "cdpAttach", { tabId: 10 });
    expect(resultOf(ctx, "a2")).toMatchObject({ ok: true, value: { url: "https://example.com/page" } });
    expect(ctx.chrome.debuggerCalls).toEqual(["attach 10"]);
  });

  test("a chrome:// page is refused with Chrome's text", async () => {
    const ctx = await welcomed();
    openTab(ctx, 11, "chrome://settings/");
    await command(ctx, "a1", "cdpAttach", { tabId: 11 });
    expect(resultOf(ctx, "a1")).toMatchObject({
      ok: false,
      error: { kind: "refused", message: "Cannot access a chrome:// URL" },
    });
  });

  test("a tab another debugger holds is refused", async () => {
    const ctx = await welcomed();
    openTab(ctx, 12);
    ctx.chrome.heldByOthers.add(12);
    await command(ctx, "a1", "cdpAttach", { tabId: 12 });
    expect(resultOf(ctx, "a1")).toMatchObject({
      ok: false,
      error: { kind: "refused", message: "Another debugger is already attached to the tab with id: 12." },
    });
  });

  test("a closed tab is a tab error", async () => {
    const ctx = await welcomed();
    await command(ctx, "a1", "cdpAttach", { tabId: 404 });
    expect(resultOf(ctx, "a1")).toMatchObject({ ok: false, error: { kind: "tab" } });
    expect(ctx.chrome.debuggerCalls).toEqual([]);
  });

  test("an attachment this extension kept through a worker restart is taken over", async () => {
    const ctx = await welcomed();
    openTab(ctx, 13);
    ctx.chrome.debugged.add(13);
    await command(ctx, "a1", "cdpAttach", { tabId: 13 });
    expect(resultOf(ctx, "a1").ok).toBe(true);
    expect(ctx.chrome.debuggerCalls).toEqual(["attach 13", "detach 13", "attach 13"]);
  });

  test("detach lets go; detaching a tab that is not attached succeeds", async () => {
    const ctx = await welcomed();
    await attached(ctx, 10);
    await command(ctx, "d1", "cdpDetach", { tabId: 10 });
    expect(resultOf(ctx, "d1")).toMatchObject({ ok: true, value: {} });
    expect(ctx.chrome.debugged.has(10)).toBe(false);
    await command(ctx, "d2", "cdpDetach", { tabId: 10 });
    expect(resultOf(ctx, "d2")).toMatchObject({ ok: true, value: {} });
    expect(ctx.chrome.debuggerCalls.filter((call) => call.startsWith("detach"))).toEqual(["detach 10"]);
  });
});

describe("cdpSend", () => {
  test("sends to the tab itself without a sessionId, and to a child session with one", async () => {
    const ctx = await welcomed();
    await attached(ctx, 10);
    ctx.chrome.onDebuggerSend = async (_target, method) => ({ echoed: method });
    await command(ctx, "s1", "cdpSend", { tabId: 10, sessionId: null, method: "Page.enable", params: {} });
    await command(ctx, "s2", "cdpSend", {
      tabId: 10,
      sessionId: "child-1",
      method: "Runtime.evaluate",
      params: { expression: "1+1" },
    });
    expect(ctx.chrome.debuggerSent).toEqual([
      { target: { tabId: 10 }, method: "Page.enable", params: {} },
      { target: { tabId: 10, sessionId: "child-1" }, method: "Runtime.evaluate", params: { expression: "1+1" } },
    ]);
    expect("sessionId" in (ctx.chrome.debuggerSent[0]?.target ?? {})).toBe(false);
    expect(resultOf(ctx, "s1")).toMatchObject({ ok: true, value: { result: { echoed: "Page.enable" } } });
    expect(resultOf(ctx, "s2")).toMatchObject({ ok: true, value: { result: { echoed: "Runtime.evaluate" } } });
  });

  test("a failing command is a cdp error carrying Chrome's text verbatim", async () => {
    const ctx = await welcomed();
    await attached(ctx, 10);
    const text = '{"code":-32000,"message":"No node with given id found"}';
    ctx.chrome.onDebuggerSend = async () => {
      throw new Error(text);
    };
    await command(ctx, "s1", "cdpSend", { tabId: 10, sessionId: null, method: "DOM.describeNode", params: {} });
    expect(resultOf(ctx, "s1")).toMatchObject({ ok: false, error: { kind: "cdp", message: text } });
  });

  test("a tab this Helper is not attached to is a cdp error", async () => {
    const ctx = await welcomed();
    openTab(ctx, 10);
    await command(ctx, "s1", "cdpSend", { tabId: 10, sessionId: null, method: "Page.enable", params: {} });
    expect(resultOf(ctx, "s1")).toMatchObject({ ok: false, error: { kind: "cdp" } });
    expect(ctx.chrome.debuggerSent).toEqual([]);
  });

  test("several are in flight at once: the second answers while the first is still open", async () => {
    const ctx = await welcomed();
    await attached(ctx, 10);
    let releaseFirst: (value: unknown) => void = () => undefined;
    ctx.chrome.onDebuggerSend = (_target, method) =>
      method === "Slow.first" ? new Promise((resolve) => (releaseFirst = resolve)) : Promise.resolve({ method });
    await command(ctx, "first", "cdpSend", { tabId: 10, sessionId: null, method: "Slow.first", params: {} });
    await command(ctx, "second", "cdpSend", { tabId: 10, sessionId: null, method: "Fast.second", params: {} });
    await command(ctx, "third", "cdpSend", { tabId: 10, sessionId: "kid", method: "Fast.third", params: {} });
    expect(ctx.chrome.debuggerSent.map((sent) => sent.method)).toEqual(["Slow.first", "Fast.second", "Fast.third"]);
    expect(ctx.socket().of("result").map((each) => each.commandId)).toEqual(["attach-10", "second", "third"]);
    releaseFirst({ done: true });
    await settle();
    expect(resultOf(ctx, "first")).toMatchObject({ ok: true, value: { result: { done: true } } });
  });

  test("none of the cdp commands waits on user scripts", async () => {
    const ctx = await welcomed();
    ctx.chrome.scriptsAllowed = false;
    ctx.chrome.listedTabs = [{ id: 10, windowId: 1, index: 0, title: "t", url: "https://example.com/", active: true }];
    openTab(ctx, 10);
    await command(ctx, "t", "tabs", {});
    await command(ctx, "a", "cdpAttach", { tabId: 10 });
    await command(ctx, "s", "cdpSend", { tabId: 10, sessionId: null, method: "Page.enable", params: {} });
    await command(ctx, "d", "cdpDetach", { tabId: 10 });
    for (const id of ["t", "a", "s", "d"]) expect(resultOf(ctx, id).ok).toBe(true);
    // A `run` command is still refused the same way, so the check is real.
    await command(ctx, "r", "run", { tabId: 10, code: "1", world: "USER_SCRIPT", sites: ["https://example.com/*"] });
    expect(resultOf(ctx, "r")).toMatchObject({ ok: false, error: { kind: "no-user-scripts" } });
  });
});

describe("events and detaches", () => {
  test("every event and detach of an attached tab goes out as a frame, in order", async () => {
    const ctx = await welcomed();
    await attached(ctx, 10);
    ctx.chrome.emitDebuggerEvent({ tabId: 10 }, "Page.loadEventFired", { timestamp: 1 });
    ctx.chrome.emitDebuggerEvent({ tabId: 10, sessionId: "kid" }, "Network.requestWillBeSent", { requestId: "r" });
    ctx.chrome.emitDebuggerEvent({ tabId: 10 }, "Page.frameStoppedLoading");
    ctx.chrome.emitDebuggerDetach(10, "canceled_by_user");
    expect(ctx.socket().sent.filter((frame) => frame.type === "cdpEvent" || frame.type === "cdpDetached")).toEqual([
      { type: "cdpEvent", tabId: 10, sessionId: null, method: "Page.loadEventFired", params: { timestamp: 1 } },
      { type: "cdpEvent", tabId: 10, sessionId: "kid", method: "Network.requestWillBeSent", params: { requestId: "r" } },
      { type: "cdpEvent", tabId: 10, sessionId: null, method: "Page.frameStoppedLoading", params: {} },
      { type: "cdpDetached", tabId: 10, reason: "canceled_by_user" },
    ]);
  });

  test("a detach removes the tab: later events are dropped and a send is a cdp error", async () => {
    const ctx = await welcomed();
    await attached(ctx, 10);
    ctx.chrome.emitDebuggerDetach(10, "target_closed");
    ctx.chrome.emitDebuggerEvent({ tabId: 10 }, "Page.late", {});
    ctx.chrome.emitDebuggerDetach(10, "target_closed");
    await settle();
    expect(ctx.socket().of("cdpDetached")).toHaveLength(1);
    expect(ctx.socket().of("cdpEvent")).toEqual([]);
    await command(ctx, "s1", "cdpSend", { tabId: 10, sessionId: null, method: "Page.enable", params: {} });
    expect(resultOf(ctx, "s1")).toMatchObject({ ok: false, error: { kind: "cdp" } });
  });

  test("events of a tab this Helper did not attach are not forwarded", async () => {
    const ctx = await welcomed();
    ctx.chrome.emitDebuggerEvent({ tabId: 77 }, "Page.loadEventFired", {});
    ctx.chrome.emitDebuggerDetach(77, "target_closed");
    expect(ctx.socket().of("cdpEvent")).toEqual([]);
    expect(ctx.socket().of("cdpDetached")).toEqual([]);
  });

  test("while the socket is down events are dropped, never kept for the reconnect", async () => {
    const ctx = await welcomed();
    await attached(ctx, 10);
    ctx.socket().drop();
    await settle();
    ctx.chrome.emitDebuggerEvent({ tabId: 10 }, "Page.during", {});
    await ctx.clock.advance(FIRST_RETRY_MS);
    ctx.socket().accept();
    ctx.socket().receive({ type: "welcome", deviceId: PAIRING.deviceId, name: "Chrome 141" });
    await settle();
    expect(ctx.socket().of("cdpEvent")).toEqual([]);
  });
});

describe("socket close", () => {
  test("every attached tab is detached when the socket drops", async () => {
    const ctx = await welcomed();
    await attached(ctx, 10);
    await attached(ctx, 11);
    ctx.socket().drop();
    await settle();
    expect([...ctx.chrome.debugged]).toEqual([]);
    expect(ctx.chrome.debuggerCalls.filter((call) => call.startsWith("detach")).sort()).toEqual(["detach 10", "detach 11"]);
  });

  test("a socket the client replaces detaches them too, and the tab must be attached again", async () => {
    const ctx = await welcomed();
    await attached(ctx, 10);
    await ctx.client.retry();
    await settle();
    expect(ctx.chrome.debugged.has(10)).toBe(false);
    ctx.socket().accept();
    ctx.socket().receive({ type: "welcome", deviceId: PAIRING.deviceId, name: "Chrome 141" });
    await settle();
    await command(ctx, "s1", "cdpSend", { tabId: 10, sessionId: null, method: "Page.enable", params: {} });
    expect(resultOf(ctx, "s1")).toMatchObject({ ok: false, error: { kind: "cdp" } });
  });
});

const REFUSAL = "Cannot access a chrome-extension:// URL of different extension";

describe("another extension's frame", () => {
  test("a frame in the page is removed, then the tab attaches and names the extension", async () => {
    const ctx = await welcomed();
    openTab(ctx, 20);
    ctx.chrome.foreignFrameIds.set(20, ["manager"]);
    await command(ctx, "a1", "cdpAttach", { tabId: 20 });
    expect(resultOf(ctx, "a1")).toMatchObject({ ok: true, value: { url: "https://example.com/", removedFrames: ["manager"] } });
    expect(ctx.chrome.foreignFrameIds.get(20)).toBeUndefined();
    expect(ctx.chrome.debuggerCalls).toEqual(["attach 20", "attach 20"]);
    await command(ctx, "s1", "cdpSend", { tabId: 20, sessionId: null, method: "Page.enable", params: {} });
    expect(resultOf(ctx, "s1").ok).toBe(true);
  });

  test("a frame that comes back once is removed again and the ids are unique", async () => {
    const ctx = await welcomed();
    openTab(ctx, 20);
    ctx.chrome.foreignFrameIds.set(20, ["manager", "other"]);
    ctx.chrome.frameComesBack.set(20, 1);
    await command(ctx, "a1", "cdpAttach", { tabId: 20 });
    await ctx.clock.advance(100);
    expect(resultOf(ctx, "a1")).toMatchObject({ ok: true, value: { removedFrames: ["manager", "other"] } });
    expect(ctx.chrome.removedFrameCalls).toBe(2);
  });

  test("a frame that always comes back ends refused with the ids after 5 rounds", async () => {
    const ctx = await welcomed();
    openTab(ctx, 20);
    ctx.chrome.foreignFrameIds.set(20, ["manager"]);
    ctx.chrome.frameComesBack.set(20, Infinity);
    await command(ctx, "a1", "cdpAttach", { tabId: 20 });
    await ctx.clock.advance(1_000);
    expect(resultOf(ctx, "a1")).toEqual({
      type: "result",
      commandId: "a1",
      ok: false,
      error: { kind: "refused", message: REFUSAL, extensionIds: ["manager"] },
    });
    expect(ctx.chrome.removedFrameCalls).toBe(5);
    expect(ctx.chrome.debugged.has(20)).toBe(false);
    await command(ctx, "s1", "cdpSend", { tabId: 20, sessionId: null, method: "Page.enable", params: {} });
    expect(resultOf(ctx, "s1")).toMatchObject({ ok: false, error: { kind: "cdp" } });
  });

  test("a frame put back while Chrome checks is found after the attach: detached again, never left half attached", async () => {
    const ctx = await welcomed();
    openTab(ctx, 20);
    ctx.chrome.foreignFrameIds.set(20, ["manager"]);
    ctx.chrome.frameComesBack.set(20, Infinity);
    ctx.chrome.acceptDespiteFrames.set(20, Infinity);
    await command(ctx, "a1", "cdpAttach", { tabId: 20 });
    await ctx.clock.advance(1_000);
    expect(resultOf(ctx, "a1")).toMatchObject({
      ok: false,
      error: { kind: "refused", message: REFUSAL, extensionIds: ["manager"] },
    });
    expect(ctx.chrome.debugged.has(20)).toBe(false);
    expect(ctx.chrome.removedFrameCalls).toBe(5);
  });

  test("a frame put back once while Chrome checks: the second round attaches cleanly", async () => {
    const ctx = await welcomed();
    openTab(ctx, 20);
    ctx.chrome.foreignFrameIds.set(20, ["manager"]);
    ctx.chrome.frameComesBack.set(20, 1);
    ctx.chrome.acceptDespiteFrames.set(20, 1);
    await command(ctx, "a1", "cdpAttach", { tabId: 20 });
    await ctx.clock.advance(300);
    expect(resultOf(ctx, "a1")).toMatchObject({ ok: true, value: { removedFrames: ["manager"] } });
    expect(ctx.chrome.debugged.has(20)).toBe(true);
  });

  test("the first attach accepted while a frame is still loading: found, detached, stripped, attached again", async () => {
    const ctx = await welcomed();
    openTab(ctx, 20);
    ctx.chrome.foreignFrameIds.set(20, ["manager"]);
    ctx.chrome.acceptDespiteFrames.set(20, 1);
    await command(ctx, "a1", "cdpAttach", { tabId: 20 });
    expect(resultOf(ctx, "a1")).toMatchObject({ ok: true, value: { removedFrames: ["manager"] } });
    expect(ctx.chrome.debuggerCalls).toEqual(["attach 20", "detach 20", "attach 20"]);
    expect(ctx.chrome.debugged.has(20)).toBe(true);
  });

  test("a detach while attach is still checking (target_closed, tab open) is another round, and sends no frame", async () => {
    const ctx = await welcomed();
    openTab(ctx, 20);
    ctx.chrome.foreignFrameIds.set(20, ["manager"]);
    ctx.chrome.acceptDespiteFrames.set(20, 1);
    ctx.chrome.beforeLook = async () => ctx.chrome.emitDebuggerDetach(20, "target_closed");
    await command(ctx, "a1", "cdpAttach", { tabId: 20 });
    expect(resultOf(ctx, "a1")).toMatchObject({ ok: true, value: { removedFrames: ["manager"] } });
    expect(ctx.chrome.debugged.has(20)).toBe(true);
    expect(ctx.socket().of("cdpDetached")).toEqual([]);
  });

  test("a detach while attach is still checking: the reader's cancel is refused and not attached again", async () => {
    const ctx = await welcomed();
    openTab(ctx, 20);
    ctx.chrome.beforeLook = async () => ctx.chrome.emitDebuggerDetach(20, "canceled_by_user");
    await command(ctx, "a1", "cdpAttach", { tabId: 20 });
    expect(resultOf(ctx, "a1")).toMatchObject({ ok: false, error: { kind: "refused" } });
    expect(ctx.chrome.debuggerCalls).toEqual(["attach 20"]);
    expect(ctx.socket().of("cdpDetached")).toEqual([]);
  });

  test("a detach while attach is still checking, and the tab gone, is a tab error", async () => {
    const ctx = await welcomed();
    openTab(ctx, 20);
    ctx.chrome.beforeLook = async () => {
      ctx.chrome.tabs = [];
      ctx.chrome.emitDebuggerDetach(20, "target_closed");
    };
    await command(ctx, "a1", "cdpAttach", { tabId: 20 });
    expect(resultOf(ctx, "a1")).toMatchObject({ ok: false, error: { kind: "tab" } });
    expect(ctx.socket().of("cdpDetached")).toEqual([]);
  });

  test("a look that hangs after the attach sees no frame, after a second", async () => {
    const ctx = await welcomed();
    openTab(ctx, 20);
    ctx.chrome.hangScripts.add(20);
    await command(ctx, "a1", "cdpAttach", { tabId: 20 });
    expect(ctx.socket().of("result").some((each) => each.commandId === "a1")).toBe(false);
    await ctx.clock.advance(1_000);
    expect(resultOf(ctx, "a1")).toMatchObject({ ok: true, value: { removedFrames: [] } });
  });

  test("a removal that hangs ends refused with Chrome's text, after a second", async () => {
    const ctx = await welcomed();
    openTab(ctx, 20);
    ctx.chrome.foreignFrameIds.set(20, ["manager"]);
    ctx.chrome.hangScripts.add(20);
    await command(ctx, "a1", "cdpAttach", { tabId: 20 });
    await ctx.clock.advance(1_000);
    expect(resultOf(ctx, "a1")).toEqual({
      type: "result",
      commandId: "a1",
      ok: false,
      error: { kind: "refused", message: REFUSAL },
    });
  });

  test("a detach lookup that hangs reports Chrome's reason after a second, and never blocks a later attach", async () => {
    const ctx = await welcomed();
    await attached(ctx, 20);
    ctx.chrome.hangScripts.add(20);
    ctx.chrome.emitDebuggerDetach(20, "target_closed");
    await settle();
    expect(ctx.socket().of("cdpDetached")).toEqual([]);
    await ctx.clock.advance(1_000);
    expect(ctx.socket().of("cdpDetached")).toEqual([{ type: "cdpDetached", tabId: 20, reason: "target_closed" }]);
    await command(ctx, "a2", "cdpAttach", { tabId: 20 });
    await ctx.clock.advance(1_000);
    expect(resultOf(ctx, "a2").ok).toBe(true);
  });

  test("a tab without a frame is never altered, and an attached one answers []", async () => {
    const ctx = await welcomed();
    await attached(ctx, 21);
    expect(resultOf(ctx, "attach-21")).toMatchObject({ value: { removedFrames: [] } });
    await command(ctx, "again", "cdpAttach", { tabId: 21 });
    expect(resultOf(ctx, "again")).toMatchObject({ ok: true, value: { removedFrames: [] } });
    expect(ctx.chrome.removedFrameCalls).toBe(0);
  });

  test("a different refusal removes nothing", async () => {
    const ctx = await welcomed();
    openTab(ctx, 23);
    ctx.chrome.heldByOthers.add(23);
    ctx.chrome.removedFrameCalls = 0;
    await command(ctx, "a2", "cdpAttach", { tabId: 23 });
    expect(resultOf(ctx, "a2")).toMatchObject({ ok: false, error: { kind: "refused" } });
    expect(resultOf(ctx, "a2").ok === false && resultOf(ctx, "a2")).not.toHaveProperty("error.extensionIds");
    expect(ctx.chrome.removedFrameCalls).toBe(0);
  });

  test("a tab of another extension's own page, or where no script can run, is refused with Chrome's text", async () => {
    const ctx = await welcomed();
    openTab(ctx, 24, "chrome-extension://other/page.html");
    ctx.chrome.scriptsBlocked.add(24);
    await command(ctx, "a1", "cdpAttach", { tabId: 24 });
    expect(resultOf(ctx, "a1")).toEqual({
      type: "result",
      commandId: "a1",
      ok: false,
      error: { kind: "refused", message: REFUSAL },
    });
  });

  test("a frame added while attached: extension_frame, and a send afterwards is a cdp error", async () => {
    const ctx = await welcomed();
    await attached(ctx, 25);
    ctx.chrome.foreignFrameIds.set(25, ["manager"]);
    ctx.chrome.emitDebuggerDetach(25, "target_closed");
    await command(ctx, "s1", "cdpSend", { tabId: 25, sessionId: null, method: "Page.enable", params: {} });
    expect(resultOf(ctx, "s1")).toMatchObject({ ok: false, error: { kind: "cdp" } });
    expect(ctx.socket().of("cdpDetached")).toEqual([{ type: "cdpDetached", tabId: 25, reason: "extension_frame" }]);
    // Looking removes nothing.
    expect(ctx.chrome.foreignFrameIds.get(25)).toEqual(["manager"]);
    await command(ctx, "a2", "cdpAttach", { tabId: 25 });
    expect(resultOf(ctx, "a2")).toMatchObject({ ok: true, value: { removedFrames: ["manager"] } });
  });

  test("target_closed with the tab open and no frame stays Chrome's reason", async () => {
    const ctx = await welcomed();
    await attached(ctx, 26);
    ctx.chrome.emitDebuggerDetach(26, "target_closed");
    await settle();
    expect(ctx.socket().of("cdpDetached")).toEqual([{ type: "cdpDetached", tabId: 26, reason: "target_closed" }]);
  });

  test("target_closed with the tab really closed, or the lookup failing, is target_closed", async () => {
    const ctx = await welcomed();
    await attached(ctx, 27);
    await attached(ctx, 28);
    ctx.chrome.foreignFrameIds.set(27, ["manager"]);
    ctx.chrome.tabs = ctx.chrome.tabs.filter((tab) => tab.id !== 27);
    ctx.chrome.scriptsBlocked.add(28);
    ctx.chrome.emitDebuggerDetach(27, "target_closed");
    ctx.chrome.emitDebuggerDetach(28, "target_closed");
    await settle();
    expect(ctx.socket().of("cdpDetached")).toEqual([
      { type: "cdpDetached", tabId: 27, reason: "target_closed" },
      { type: "cdpDetached", tabId: 28, reason: "target_closed" },
    ]);
  });

  test("other reasons go out synchronously", async () => {
    const ctx = await welcomed();
    await attached(ctx, 29);
    ctx.chrome.emitDebuggerDetach(29, "canceled_by_user");
    expect(ctx.socket().of("cdpDetached")).toEqual([{ type: "cdpDetached", tabId: 29, reason: "canceled_by_user" }]);
  });

  test("an attach waits for the detach report of its tab: cdpDetached lands before the attach it precedes", async () => {
    const ctx = await welcomed();
    await attached(ctx, 30);
    let release: () => void = () => undefined;
    ctx.chrome.gateTabsGet = () => new Promise<void>((resolve) => (release = resolve));
    ctx.chrome.emitDebuggerDetach(30, "target_closed");
    await command(ctx, "a2", "cdpAttach", { tabId: 30 });
    expect(ctx.socket().of("cdpDetached")).toEqual([]);
    expect(ctx.socket().of("result").map((each) => each.commandId)).toEqual(["attach-30"]);
    expect(ctx.chrome.debuggerCalls).toEqual(["attach 30"]);
    release();
    await settle();
    const order = ctx.socket().sent.filter((frame) => frame.type === "cdpDetached" || frame.type === "result");
    expect(order.map((frame) => (frame.type === "result" ? frame.commandId : frame.type))).toEqual([
      "attach-30",
      "cdpDetached",
      "a2",
    ]);
    expect(resultOf(ctx, "a2").ok).toBe(true);
  });

  test("the socket closing while an attach strips frames leaves the tab detached and the command interrupted", async () => {
    const ctx = await welcomed();
    openTab(ctx, 31);
    ctx.chrome.foreignFrameIds.set(31, ["manager"]);
    let release: () => void = () => undefined;
    ctx.chrome.gateRemoveFrames = () => new Promise<void>((resolve) => (release = resolve));
    await command(ctx, "a1", "cdpAttach", { tabId: 31 });
    ctx.socket().drop();
    await settle();
    release();
    await settle();
    expect(ctx.chrome.debugged.has(31)).toBe(false);
    expect(ctx.chrome.debuggerCalls).toEqual(["attach 31"]);
    // The answer was saved: the next welcome delivers it.
    await ctx.clock.advance(FIRST_RETRY_MS);
    ctx.socket().accept();
    ctx.socket().receive({ type: "welcome", deviceId: PAIRING.deviceId, name: "Chrome 141" });
    await settle();
    expect(resultOf(ctx, "a1")).toMatchObject({ ok: false, error: { kind: "interrupted" } });
    await command(ctx, "s1", "cdpSend", { tabId: 31, sessionId: null, method: "Page.enable", params: {} });
    expect(resultOf(ctx, "s1")).toMatchObject({ ok: false, error: { kind: "cdp" } });
  });

  test("the socket closing after the stripped frames, before Chrome's attach returns, detaches the tab too", async () => {
    const ctx = await welcomed();
    openTab(ctx, 32);
    ctx.chrome.foreignFrameIds.set(32, ["manager"]);
    let drop = false;
    const realRemove = ctx.chrome.removeForeignFrames.bind(ctx.chrome);
    ctx.chrome.removeForeignFrames = async (tabId) => {
      const ids = await realRemove(tabId);
      drop = true;
      return ids;
    };
    const realAttach = ctx.chrome.debuggerAttach.bind(ctx.chrome);
    ctx.chrome.debuggerAttach = async (tabId) => {
      await realAttach(tabId);
      if (drop) ctx.socket().drop();
    };
    await command(ctx, "a1", "cdpAttach", { tabId: 32 });
    await settle();
    expect(ctx.chrome.debugged.has(32)).toBe(false);
    expect(ctx.chrome.debuggerCalls.at(-1)).toBe("detach 32");
    await ctx.clock.advance(FIRST_RETRY_MS);
    ctx.socket().accept();
    ctx.socket().receive({ type: "welcome", deviceId: PAIRING.deviceId, name: "Chrome 141" });
    await settle();
    expect(resultOf(ctx, "a1")).toMatchObject({ ok: false, error: { kind: "interrupted" } });
  });

  test("a socket that closes while an attach waits for its detach report: Chrome is never asked to attach", async () => {
    const ctx = await welcomed();
    await attached(ctx, 33);
    let release: () => void = () => undefined;
    ctx.chrome.gateTabsGet = () => new Promise<void>((resolve) => (release = resolve));
    ctx.chrome.emitDebuggerDetach(33, "target_closed");
    await command(ctx, "a2", "cdpAttach", { tabId: 33 });
    ctx.socket().drop();
    await settle();
    release();
    await settle();
    expect(ctx.chrome.debuggerCalls).toEqual(["attach 33"]);
    expect(ctx.chrome.debugged.has(33)).toBe(false);
    await ctx.clock.advance(FIRST_RETRY_MS);
    ctx.socket().accept();
    ctx.socket().receive({ type: "welcome", deviceId: PAIRING.deviceId, name: "Chrome 141" });
    await settle();
    expect(resultOf(ctx, "a2")).toMatchObject({ ok: false, error: { kind: "interrupted" } });
  });
});
