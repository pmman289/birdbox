<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import { ref } from "vue";
import { motionPreference, setReducedMotion } from "../shared/motion";
import AccountSessions from "../account-sessions/AccountSessions.vue";
import FormHeader from "../shared/FormHeader.vue";
import { api, ApiError } from "../shared/api-client";
import { dispatchToast } from "../shared/events";

defineProps<{ confirmLogout: () => boolean }>();
const accountDialog = ref<HTMLDialogElement | null>(null);
const passwordForm = ref<HTMLFormElement | null>(null);
const currentPassword = ref("");
const newPassword = ref("");
const newPasswordConfirmation = ref("");
const passwordError = ref("");
const passwordPending = ref(false);
const body = ref<HTMLElement>();

function clearPasswordForm(): void {
  currentPassword.value = "";
  newPassword.value = "";
  newPasswordConfirmation.value = "";
  passwordError.value = "";
}

function openAccountSettings(): void {
  clearPasswordForm();
  showDialog(accountDialog.value);
  if (body.value) body.value.scrollTop = 0;
  window.dispatchEvent(new CustomEvent("birdbox:account-sessions-open"));
}

function closeAccountSettings(): void {
  if (passwordPending.value) return;
  closeDialog(accountDialog.value, clearPasswordForm);
}

async function changePassword(): Promise<void> {
  const form = passwordForm.value;
  if (passwordPending.value || !form || !form.reportValidity()) return;
  if (newPassword.value !== newPasswordConfirmation.value) {
    passwordError.value = "两次输入的新密码不一致";
    document.querySelector<HTMLInputElement>("#newPasswordConfirmation")?.focus();
    return;
  }
  passwordPending.value = true;
  passwordError.value = "";
  try {
    await api("/api/auth/password", {
      method: "POST",
      body: JSON.stringify({
        currentPassword: currentPassword.value,
        password: newPassword.value,
        confirmation: newPasswordConfirmation.value,
      }),
    });
    closeDialog(accountDialog.value, clearPasswordForm);
    dispatchToast("管理密码已更新，其他登录会话已注销", "success");
  } catch (error) {
    if (error instanceof ApiError && error.unknownOutcome) {
      clearPasswordForm();
      passwordError.value = "无法确认密码是否已更新。请先核对登录状态，若需要重新登录，请先尝试新密码。";
    } else passwordError.value = error instanceof Error ? error.message : "管理密码更新失败";
  } finally {
    passwordPending.value = false;
  }
}

defineExpose({ open: openAccountSettings });
</script>

<template>
  <dialog id="passwordDialog" ref="accountDialog" class="editor-dialog form-dialog account-settings-dialog" aria-labelledby="passwordDialogTitle" @cancel.prevent="closeAccountSettings">
    <form id="passwordForm" ref="passwordForm" :aria-busy="passwordPending" @submit.prevent="changePassword">
      <FormHeader title-id="passwordDialogTitle" title="账户设置" icon="user" :busy="passwordPending" close-label="返回控制台" @close="closeAccountSettings">
        管理显示偏好、登录会话与访问密码
      </FormHeader>
      <div ref="body" class="form-body">
        <label class="appearance-pref toggle-row">
          <span><strong>减少动态效果</strong><small>仅限此浏览器，关闭时跟随系统。</small></span>
          <input id="reduceMotion" type="checkbox" role="switch" :checked="motionPreference"
            @change="setReducedMotion(($event.target as HTMLInputElement).checked)">
          <i aria-hidden="true"></i>
        </label>
        <div id="accountSessionsApp"><AccountSessions :confirm-logout="confirmLogout" /></div>
        <section class="password-settings-section" aria-labelledby="changePasswordTitle">
          <h3 id="changePasswordTitle">修改管理密码</h3>
          <div class="dialog-grid account-password-fields">
            <div class="field full-width"><label for="currentPassword">当前密码</label><input id="currentPassword" v-model="currentPassword" type="password" maxlength="128" autocomplete="current-password" required></div>
            <div class="field"><label for="newPassword">新密码</label><input id="newPassword" placeholder="至少 10 个字符" v-model="newPassword" type="password" minlength="10" maxlength="128" autocomplete="new-password" required></div>
            <div class="field"><label for="newPasswordConfirmation">确认新密码</label><input id="newPasswordConfirmation" v-model="newPasswordConfirmation" type="password" minlength="10" maxlength="128" autocomplete="new-password" required></div>
            <p v-if="passwordError" id="passwordError" class="auth-error full-width" role="alert">{{ passwordError }}</p>
          </div>
        </section>
      </div>
      <div class="dialog-actions form-footer"><button class="secondary-button" type="button" data-close="passwordDialog" :disabled="passwordPending" @click="closeAccountSettings">关闭</button><button id="savePasswordButton" class="primary-button" type="submit" :disabled="passwordPending">{{ passwordPending ? "正在更新密码" : "更新密码" }}</button></div>
    </form>
  </dialog>
</template>


<style scoped>
.appearance-pref { margin: 0 0 20px; padding: 14px 16px; gap: 12px; border-radius: 10px; }
.appearance-pref strong, .appearance-pref small { display: block; }
.appearance-pref strong { font-size: 14px; }
.appearance-pref small { font-size: 12px; margin-top: 3px; color: var(--muted); font-weight: 400; }
</style>
