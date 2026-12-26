import { motionKey, reducedMotion, syncReducedMotion } from "../shared/motion";
import { onBeforeUnmount, onMounted, ref } from "vue";

type Theme = "light" | "dark";
const key = "birdbox-theme";

function storedTheme(): Theme | null {
  try {
    const value = window.localStorage.getItem(key);
    return value === "dark" || value === "light" ? value : null;
  } catch {
    return null;
  }
}

export function useTheme() {
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  const system = (): Theme => media.matches ? "dark" : "light";
  const theme = ref(storedTheme() ?? system());
  let memoryOnly = false;

  function apply(next: Theme): void {
    theme.value = next;
    document.documentElement.dataset.theme = next;
    document.documentElement.style.colorScheme = next;
  }

  function changeTheme(): void {
    apply(theme.value === "dark" ? "light" : "dark");
    try {
      window.localStorage.setItem(key, theme.value);
      memoryOnly = false;
    } catch {
      // Respect the in-memory selection even without persistent storage.
      memoryOnly = true;
    }
  }

  function toggleTheme(): void {
    if (!document.startViewTransition || reducedMotion() || document.hidden) return changeTheme();
    // Do not queue visual effects or delay the state change on rapid clicks.
    const transition = document.startViewTransition(changeTheme);
    void transition.ready.catch(() => { /* Superseded by another transition. */ });
  }

  function sync(): void {
    if (!memoryOnly) apply(storedTheme() ?? system());
  }
  function storage(event: StorageEvent): void {
    if (!event.key || event.key === key) sync();
    if (!event.key || event.key === motionKey) {
      syncReducedMotion(event.newValue === "reduce");
    }
  }

  onMounted(() => {
    apply(theme.value);
    media.addEventListener("change", sync);
    window.addEventListener("storage", storage);
  });
  onBeforeUnmount(() => {
    media.removeEventListener("change", sync);
    window.removeEventListener("storage", storage);
  });
  return { theme, toggleTheme };
}
