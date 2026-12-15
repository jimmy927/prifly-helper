import { afterEach, beforeEach, expect, test } from "bun:test";
import { foreignFramesInPage } from "../src/frames";

/** Just enough DOM: elements with children, and `chrome.dom` that throws for a non-HTMLElement like the real one. */
class FakeHTMLElement {
  removed = false;
  shadow: FakeRoot | null = null;
  constructor(readonly tagName: string, readonly src = "") {}
  /** Lowercase in XHTML documents' `tagName`, always in `localName`. */
  get localName(): string {
    return this.tagName.toLowerCase();
  }
  remove(): void {
    this.removed = true;
  }
}
class FakeSvgElement {
  removed = false;
  constructor(readonly tagName: string) {}
  get localName(): string {
    return this.tagName.toLowerCase();
  }
  remove(): void {
    this.removed = true;
  }
}
type FakeRoot = { querySelectorAll: () => (FakeHTMLElement | FakeSvgElement)[] };
const root = (...children: (FakeHTMLElement | FakeSvgElement)[]): FakeRoot => ({
  querySelectorAll: () => children.filter((child) => !child.removed),
});

const g = globalThis as Record<string, unknown>;
let saved: Record<string, unknown> = {};
beforeEach(() => {
  saved = { HTMLElement: g.HTMLElement, document: g.document, chrome: g.chrome };
  g.HTMLElement = FakeHTMLElement;
  g.chrome = {
    dom: {
      openOrClosedShadowRoot(element: unknown) {
        if (!(element instanceof FakeHTMLElement)) throw new Error("not an HTMLElement");
        return element.shadow;
      },
    },
  };
});
afterEach(() => Object.assign(g, saved));

test("an svg element does not stop the search, and only another extension's iframe is removed", () => {
  const own = new FakeHTMLElement("IFRAME", "chrome-extension://me/popup.html");
  const foreign = new FakeHTMLElement("IFRAME", "chrome-extension://them/f.html");
  const web = new FakeHTMLElement("IFRAME", "https://example.com/");
  const host = new FakeHTMLElement("DIV");
  const inShadow = new FakeHTMLElement("IFRAME", "chrome-extension://shadowed/f.html");
  host.shadow = root(inShadow);
  g.document = root(new FakeSvgElement("svg"), own, foreign, web, host);
  expect(foreignFramesInPage("me", false)).toEqual(["them", "shadowed"]);
  expect([own.removed, foreign.removed, web.removed, inShadow.removed]).toEqual([false, false, false, false]);
  expect(foreignFramesInPage("me", true)).toEqual(["them", "shadowed"]);
  expect([own.removed, foreign.removed, web.removed, inShadow.removed]).toEqual([false, true, false, true]);
});
