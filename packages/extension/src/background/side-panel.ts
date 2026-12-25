// Side panel defaults (D-029). The toolbar icon opens the popup; the sidebar is opt-in from there.

export function initSidePanel(): void {
  // Off everywhere until the user opens it on a tab, so it never follows them to another tab.
  void chrome.sidePanel.setOptions({ enabled: false }).catch(() => {});
  // Chrome remembers this setting, so it is written explicitly rather than left out.
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
}
