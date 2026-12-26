<script setup lang="ts">
import { ref } from "vue";

const props = defineProps<{ nodeId: string; disabled: boolean }>();
const emit = defineEmits<{ reset: [] }>();
const typed = ref("");
const disclosure = ref<HTMLDetailsElement | null>(null);

function reset(): void {
  if (props.disabled || typed.value !== props.nodeId) return;
  typed.value = "";
  if (disclosure.value) disclosure.value.open = false;
  emit("reset");
}
</script>

<template>
  <details ref="disclosure" class="credential-reset" @toggle="!disclosure?.open && (typed = '')">
    <summary>重置 Agent 凭据</summary>
    <p class="dialog-note" id="credentialResetImpact">
      仅在凭据泄露或需要撤销所有旧凭据时使用。确认后会立即断开原 Agent，使旧链接失效。执行新脚本前，控制器无法管理此节点。
    </p>
    <div class="field">
      <label for="credentialResetConfirmation">输入节点 ID <code>{{ nodeId }}</code> 确认</label>
      <input id="credentialResetConfirmation" v-model="typed" aria-describedby="credentialResetImpact"
        autocomplete="off" spellcheck="false" :disabled="disabled" @input.stop @keydown.enter.prevent>
    </div>
    <button id="resetAgentCredentialButton" class="secondary-button" type="button" :disabled="disabled || typed !== nodeId" @click="reset">
      撤销旧凭据并生成脚本
    </button>
  </details>
</template>

<style scoped>
.credential-reset { margin-top: 12px; }
.credential-reset summary { width: fit-content; color: var(--red); cursor: pointer; font-size: 13px; }
.credential-reset .field { margin: 12px 0; max-width: 380px; }
.credential-reset code { overflow-wrap: anywhere; }
.credential-reset button { color: var(--red); }
</style>
