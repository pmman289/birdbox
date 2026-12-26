<script setup lang="ts">
import { nextTick, useTemplateRef } from "vue";
import type { OspfVirtualLink } from "@birdbox/contracts/inventory";
import OspfPasswordFields from "./OspfPasswordFields.vue";

const links = defineModel<OspfVirtualLink[]>({ required: true });
const emit = defineEmits<{ add: [] }>();
const panel = useTemplateRef<HTMLDivElement>("panel");

async function add(): Promise<void> {
  emit("add");
  await nextTick();
  panel.value?.querySelector<HTMLInputElement>(".ospf-virtual-link-row:last-child input")?.select();
}

function keyOptions(item: OspfVirtualLink) {
  return item.passwordOptions ??= {};
}
</script>

<template>
  <div ref="panel" class="ospf-virtual-links">
    <div class="ospf-subheading">
      <h4>Virtual Link</h4>
      <button class="secondary-button compact-button" type="button" aria-label="添加 Virtual Link" @click="add">＋ 添加</button>
    </div>
    <section v-for="(item, index) in links" :key="index" class="ospf-virtual-link-row">
      <div class="ospf-subheading">
        <strong>虚链路 {{ index + 1 }}</strong>
        <button class="text-danger-button" type="button" :aria-label="'删除虚链路 ' + (index + 1)" @click="links.splice(index, 1)">删除</button>
      </div>
      <div class="ospf-advanced-grid">
        <label class="field">对端 Router ID<input v-model="item.id" placeholder="对端 Router ID" /></label>
        <label class="field">传输 Area<input v-model="item.area" placeholder="传输 Area" /></label>
        <label class="field">Hello<input v-model.number="item.hello" type="number" inputmode="numeric" min="1" /></label>
        <label class="field">Dead<input v-model.number="item.dead" type="number" inputmode="numeric" min="1" /></label>
        <label class="field">Retransmit<input v-model.number="item.retransmit" type="number" inputmode="numeric" min="1" /></label>
        <label class="field">Wait<input v-model.number="item.wait" type="number" inputmode="numeric" min="1" /></label>
        <label class="field">Instance ID<input v-model.number="item.instanceId" type="number" inputmode="numeric" min="0" max="255" /></label>
        <label class="field">
          认证方式
          <select v-model="item.authentication">
            <option value="none">无认证</option>
            <option value="simple">Simple</option>
            <option value="cryptographic">Cryptographic</option>
          </select>
        </label>
      </div>
      <OspfPasswordFields v-if="item.authentication && item.authentication !== 'none'"
        v-model="item.password" :options="keyOptions(item)" virtual />
    </section>
  </div>
</template>
