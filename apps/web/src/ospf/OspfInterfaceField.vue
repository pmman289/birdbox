<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef } from "vue";

const value = defineModel<string>({ required: true });
const props = defineProps<{ nodeName: string; choices: string[]; disabled?: boolean }>();
const emit = defineEmits<{ source: [value: "discovered" | "manual"] }>();
const typing = ref(false);
const input = useTemplateRef<HTMLInputElement>("input");
const label = computed(() => `${props.nodeName} 接口`);
// Retain an existing value even if it isn't advertised on this node anymore.
const options = computed(() => value.value && !props.choices.includes(value.value)
  ? [value.value, ...props.choices] : props.choices);

function select(event: Event): void {
  const field = event.currentTarget as HTMLSelectElement;
  if (field.selectedOptions[0]?.hasAttribute("data-manual")) {
    typing.value = true;
    void nextTick(() => {
      input.value?.focus();
      input.value?.select();
    });
    return;
  }
  const next = field.value;
  value.value = next;
  emit("source", props.choices.includes(next) ? "discovered" : "manual");
}
</script>

<template>
  <select
    v-if="choices.length && !typing"
    :value="value"
    :aria-label="label"
    :disabled="disabled"
    @change="select"
  >
    <option value="">请选择 {{ label }}</option>
    <option v-for="item in options" :key="item" :value="item">{{ item }}</option>
    <option data-manual value=" ">手动填写接口名…</option>
  </select>
  <input
    v-else
    ref="input"
    v-model.trim="value"
    :aria-label="label"
    :disabled="disabled"
    :placeholder="`手动填写 ${label}名`"
    @focus="typing = true"
    @blur="typing = false"
    @input="emit('source', 'manual')"
  />
</template>
