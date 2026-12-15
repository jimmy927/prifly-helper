/**
 * What `chrome.scripting.executeScript` runs inside a page (isolated world, every frame) to find
 * and remove another extension's iframes. Chrome refuses `chrome.debugger.attach` on a tab that
 * holds one, and a password manager's popup beside a login field is the usual case.
 *
 * The function is serialised and sent to the page, so it must stay self-contained: no imports, no
 * names from this file's scope, nothing a build step would turn into a helper call.
 */

/** The text of Chrome's refusal this module exists for. */
export const FOREIGN_FRAME_REFUSAL = "chrome-extension:// URL of different extension";

/**
 * Every iframe of this document (open and closed shadow roots, nested ones too) whose `src` is a
 * `chrome-extension://<id>` URL with an id other than `ownId`: their ids, one per iframe. With
 * `remove` the iframe element is taken out of the page, nothing else.
 */
export function foreignFramesInPage(ownId: string, remove: boolean): string[] {
  const found: string[] = [];
  const walk = (root: ParentNode): void => {
    for (const element of Array.from(root.querySelectorAll("*"))) {
      if (element.localName === "iframe") {
        let id = "";
        try {
          const url = new URL((element as HTMLIFrameElement).src);
          if (url.protocol === "chrome-extension:") id = url.host;
        } catch {
          // No src, or one that is no URL: not an extension's frame.
        }
        if (id !== "" && id !== ownId) {
          found.push(id);
          if (remove) element.remove();
          continue;
        }
      }
      // The API throws for anything that is not an HTMLElement (svg, math).
      if (!(element instanceof HTMLElement)) continue;
      const shadow = chrome.dom.openOrClosedShadowRoot(element);
      if (shadow !== null && shadow !== undefined) walk(shadow);
    }
  };
  walk(document);
  return found;
}
