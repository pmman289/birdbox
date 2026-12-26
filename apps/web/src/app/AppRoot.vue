<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import type { AuthStatusResponse } from "@birdbox/contracts/auth";
import AuthView from "../auth/AuthView.vue";
import { invalidateApiSession } from "../shared/api-client";
import { useTheme } from "./use-theme";
import DeferredView from "./DeferredView.vue";

const loadConsole = () => import("./ConsoleShell.vue");
const { theme, toggleTheme } = useTheme();
const authenticated = ref(false);

function login(): void {
  if (authenticated.value) return;
  authenticated.value = true;
  document.body.classList.remove("auth-active");
  window.dispatchEvent(new CustomEvent("birdbox:app-ready"));
}

function leave(status: Pick<AuthStatusResponse, "configured" | "setupTokenRequired"> = { configured: true }): void {
  if (!authenticated.value) return;
  invalidateApiSession();
  authenticated.value = false;
  document.body.classList.add("auth-active");
  window.dispatchEvent(new CustomEvent("birdbox:auth-show", {
    detail: { ...status, authenticated: false, username: "admin" },
  }));
}

function expired(): void { leave(); }

onMounted(() => {
  window.addEventListener("birdbox:authenticated", login);
  window.addEventListener("birdbox:auth-required", expired);
});
onBeforeUnmount(() => {
  invalidateApiSession();
  window.removeEventListener("birdbox:authenticated", login);
  window.removeEventListener("birdbox:auth-required", expired);
});
</script>

<template>
  <AuthView :theme="theme" @toggle-theme="toggleTheme" />
  <DeferredView v-if="authenticated" v-slot="{ view }" label="控制台" :load="loadConsole">
    <component :is="view" :theme="theme" @toggle-theme="toggleTheme" @leave="leave" />
  </DeferredView>
</template>
