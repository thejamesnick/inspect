// "What happened" trail for one error group in the panel: the user action that started it and what
// followed. Pure; reads only values the mirror has already redacted.

import type { Breadcrumb, ErrorGroup } from "@inspect/core";
import type { MirrorSession } from "./mirror.js";
import type { StepView } from "./ui-types.js";

const MAX_STEPS = 4;

/** Path of a same-site URL, or the whole URL when it points elsewhere. */
export function shortUrl(url: string, pageUrl: string): string {
  try {
    const u = new URL(url, pageUrl);
    return u.origin === new URL(pageUrl).origin ? `${u.pathname}${u.search}` : `${u.origin}${u.pathname}`;
  } catch {
    return url;
  }
}

export function errorSteps(st: MirrorSession, group: ErrorGroup): StepView[] {
  const event = st.eventsById.get(group.occurrenceEventIds.at(-1) ?? "") ?? st.eventsById.get(group.sampleEventIds.at(-1) ?? "");
  if (!event) return [];
  const trail = event.breadcrumbIds
    .map((id) => st.breadcrumbById.get(id))
    .filter((b): b is Breadcrumb => !!b)
    .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  // Start at the last thing the user did; earlier activity is noise for this error.
  let start = trail.findLastIndex((b) => b.type === "click" || b.type === "submit");
  if (start < 0) start = trail.findLastIndex((b) => b.type === "navigation" || b.type === "route");
  const related = group.relatedGroupIds.map((id) => st.groups.get(id)?.request).filter((r) => !!r);

  const steps = trail.slice(Math.max(start, 0)).map((b): StepView => {
    switch (b.type) {
      case "click":
        return { label: "You clicked", text: b.label || b.selector, code: !b.label };
      case "submit":
        return { label: "You submitted", text: b.selector, code: true };
      case "navigation":
        return { label: "Page opened", text: shortUrl(b.url, event.pageUrl), code: true };
      case "route":
        return { label: "Page changed", text: shortUrl(b.to, event.pageUrl), code: true };
      case "request": {
        const path = `${b.method} ${shortUrl(b.url, event.pageUrl)}`;
        const failed = related.find((r) => r!.method === b.method && shortUrl(r!.url, event.pageUrl) === shortUrl(b.url, event.pageUrl));
        const status = b.status ?? failed?.status;
        if (failed || (status !== undefined && status >= 400)) return { label: "Request failed", text: status ? `${path} returned ${status}` : path, code: true };
        return { label: "Request sent", text: path, code: true };
      }
    }
  });
  if (steps.length <= MAX_STEPS) return steps;
  return [steps[0]!, ...steps.slice(-(MAX_STEPS - 1))];
}
