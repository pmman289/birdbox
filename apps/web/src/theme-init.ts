(() => {
  const root = document.documentElement;
  let stored: string | null = null;
  try {
    root.dataset.motion = localStorage.getItem("birdbox-reduce-motion") === "reduce" ? "reduce" : "system";
    stored = localStorage.getItem("birdbox-theme");
  } catch {
    // Storage may be blocked. Apply the system theme before the first paint.
    root.dataset.motion = "system";
  }
  const systemDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches;
  const theme = stored === "dark" || stored === "light" ? stored : systemDark ? "dark" : "light";
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
})();
