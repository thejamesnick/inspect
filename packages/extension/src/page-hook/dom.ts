// Selectors and labels for click/submit breadcrumbs. Never reads input values.

import { scrubKnownSecrets } from "@inspect/core";

function cssEscape(s: string): string {
  try {
    return CSS.escape(s);
  } catch {
    return s.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  }
}

export function selectorFor(el: Element): string {
  try {
    if (el.id) return `${el.tagName.toLowerCase()}#${cssEscape(el.id)}`.slice(0, 120);
    const parts: string[] = [];
    let cur: Element | null = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 5) {
      let part = cur.tagName.toLowerCase();
      const cls = (cur.getAttribute("class") || "")
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2);
      if (cls.length) part += "." + cls.map(cssEscape).join(".");
      const parent: Element | null = cur.parentElement;
      if (parent) {
        const sibs = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
        if (sibs.length > 1) part += `:nth-of-type(${sibs.indexOf(cur) + 1})`;
      }
      parts.unshift(part);
      if (cur.id) {
        parts[0] = `${cur.tagName.toLowerCase()}#${cssEscape(cur.id)}`;
        break;
      }
      cur = parent;
      depth++;
    }
    return parts.join(" > ").slice(0, 120);
  } catch {
    return el.tagName.toLowerCase();
  }
}

export function labelFor(el: Element): string | undefined {
  try {
    const tag = el.tagName.toLowerCase();
    if (tag === "input") {
      // Never read input values; only an explicit aria-label or field name.
      const aria = el.getAttribute("aria-label");
      return aria ? scrubKnownSecrets(aria).slice(0, 80) : undefined;
    }
    if (tag !== "button" && tag !== "a" && tag !== "summary" && tag !== "label") return undefined;
    const text = (el.textContent || "").replace(/\s+/g, " ").trim();
    return text ? scrubKnownSecrets(text).slice(0, 80) : undefined;
  } catch {
    return undefined;
  }
}
