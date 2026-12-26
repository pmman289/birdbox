<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";

import type { AuthMutationResponse, AuthStatusResponse } from "@birdbox/contracts/auth";

import { api } from "../shared/api-client";
import ThemeToggle from "../shared/ThemeToggle.vue";
import UiIcon from "../shared/UiIcon.vue";
import FlightMap from "./FlightMap.vue";

defineProps<{ theme: "light" | "dark" }>();
const emit = defineEmits<{ toggleTheme: [] }>();
const visible = ref(false);
const checking = ref(true);
const reveal = ref(false);
const capsLock = ref(false);
const confirmationInput = ref<HTMLInputElement | null>(null);
const setupMode = ref(false);
const password = ref("");
const confirmation = ref("");
const setupToken = ref("");
const setupTokenRequired = ref(false);
const errorMessage = ref("");
const pending = ref(false);
const passwordInput = ref<HTMLInputElement | null>(null);
const appVersion = __BIRDBOX_VERSION__;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "无法连接 Birdbox";
}

function focusPassword(): void {
  void nextTick(() => passwordInput.value?.focus());
}

function resetFields(): void {
  password.value = "";
  confirmation.value = "";
  setupToken.value = "";
  reveal.value = false;
  capsLock.value = false;
}

function readCapsLock(event: KeyboardEvent): void {
  capsLock.value = event.getModifierState("CapsLock");
}

function showAuthentication(status: Pick<AuthStatusResponse, "configured" | "setupTokenRequired">): void {
  setupMode.value = status.configured === false;
  checking.value = false;
  visible.value = true;
  resetFields();
  setupTokenRequired.value = status.setupTokenRequired === true;
  errorMessage.value = "";
  focusPassword();
}

function dispatchAuthenticated(): void {
  resetFields();
  visible.value = false;
  window.dispatchEvent(new CustomEvent("birdbox:authenticated"));
}

async function initialize(): Promise<void> {
  try {
    const status = await api<AuthStatusResponse>("/api/auth/status");
    if (status.authenticated) dispatchAuthenticated();
    else showAuthentication(status);
  } catch (error) {
    showAuthentication({ configured: true, setupTokenRequired: false });
    errorMessage.value = errorText(error);
  } finally {
    checking.value = false;
  }
}

async function submit(): Promise<void> {
  if (pending.value) return;
  if (password.value.length < 10 || password.value.length > 128) {
    errorMessage.value = "密码长度应为 10 到 128 个字符";
    focusPassword();
    return;
  }
  if (setupMode.value && password.value !== confirmation.value) {
    errorMessage.value = "两次输入的密码不一致";
    confirmationInput.value?.focus();
    return;
  }
  reveal.value = false;
  pending.value = true;
  errorMessage.value = "";
  try {
    await api<AuthMutationResponse>(setupMode.value ? "/api/auth/setup" : "/api/auth/login", {
      method: "POST",
      body: JSON.stringify({
        password: password.value,
        confirmation: setupMode.value ? confirmation.value : undefined,
        setupToken: setupMode.value ? setupToken.value : undefined,
      }),
    });
    dispatchAuthenticated();
  } catch (error) {
    errorMessage.value = errorText(error);
    focusPassword();
  } finally {
    pending.value = false;
  }
}

function handleAuthShow(event: CustomEvent<{ configured: boolean }>): void {
  showAuthentication(event.detail);
}

function handleAppReady(): void {
  visible.value = false;
}

onMounted(() => {
  window.addEventListener("birdbox:auth-show", handleAuthShow);
  window.addEventListener("birdbox:app-ready", handleAppReady);
  void initialize();
});

onBeforeUnmount(() => {
  window.removeEventListener("birdbox:auth-show", handleAuthShow);
  window.removeEventListener("birdbox:app-ready", handleAppReady);
});
</script>

<template>
  <div v-if="checking" class="connecting" role="status">
    <img :src="'/birdbox.svg'" alt="" width="44" height="44">
    <span>正在连接 Birdbox…</span>
  </div>
  <section v-else id="authView" class="auth-view" aria-labelledby="authTitle" :hidden="!visible">
    <header class="auth-top">
      <div class="brand-block">
        <img :src="'/birdbox.svg'" alt="" width="38" height="38">
        <strong>Birdbox</strong>
        <span>BIRD 2 控制台</span>
      </div>
      <ThemeToggle :theme="theme" @toggle="emit('toggleTheme')" />
    </header>
    <div class="auth-content">
      <FlightMap />
      <div class="auth-panel">
        <div class="auth-heading">
          <h1 id="authTitle">{{ setupMode ? "设置管理密码" : "登录 Birdbox" }}</h1>
          <p id="authHint">{{ setupMode ? "首次使用，请为管理员设置 10 到 128 位密码。" : "使用管理员密码进入 BIRD 2 控制台。" }}</p>
        </div>
        <form id="authForm" :aria-busy="pending" @submit.prevent="submit">
          <div class="field">
            <label for="authUsername">账户</label>
            <div class="auth-control">
              <UiIcon name="user" />
              <input id="authUsername" value="admin" name="username" autocomplete="username" readonly>
            </div>
          </div>
          <div class="field">
            <label for="authPassword">密码</label>
            <div class="auth-control">
              <UiIcon name="lock" />
              <input id="authPassword" ref="passwordInput" v-model="password" name="password"
                :type="reveal ? 'text' : 'password'" minlength="10" maxlength="128"
                :placeholder="setupMode ? '至少 10 个字符' : '请输入管理密码'"
                :autocomplete="setupMode ? 'new-password' : 'current-password'"
                aria-describedby="authHint authError" required
                @keydown="readCapsLock" @keyup="readCapsLock" @blur="capsLock = false">
              <button class="reveal-password" type="button" :aria-label="reveal ? '隐藏密码' : '显示密码'"
                :title="reveal ? '隐藏密码' : '显示密码'" @click="reveal = !reveal">
                <UiIcon :name="reveal ? 'eyeOff' : 'eye'" />
              </button>
            </div>
            <span v-if="capsLock" class="caps-lock" role="status">已开启大写锁定</span>
          </div>
          <div id="authConfirmationField" class="field" :hidden="!setupMode">
            <label for="authConfirmation">确认密码</label>
            <div class="auth-control">
              <UiIcon name="lock" />
              <input id="authConfirmation" ref="confirmationInput" v-model="confirmation" type="password"
                minlength="10" maxlength="128" placeholder="再次输入管理密码" autocomplete="new-password"
                :required="setupMode" aria-describedby="authError">
            </div>
          </div>
          <div v-if="setupMode && setupTokenRequired" class="field">
            <label for="authSetupToken">初始化令牌</label>
            <div class="auth-control">
              <UiIcon name="shield" />
              <input id="authSetupToken" v-model="setupToken" type="password" autocomplete="off" required>
            </div>
          </div>
          <p id="authError" class="auth-error" role="alert" :hidden="!errorMessage">{{ errorMessage }}</p>
          <button id="authSubmitButton" class="primary-button auth-submit" type="submit" :disabled="pending">
            {{ pending ? (setupMode ? "正在设置" : "正在登录") : (setupMode ? "设置并进入" : "登录") }}
            <UiIcon :name="pending ? 'refresh' : 'forward'" />
          </button>
        </form>
      </div>
    </div>
    <footer class="auth-version">Birdbox <span>v{{ appVersion }}</span></footer>
  </section>
</template>

<style src="./auth.css"></style>
