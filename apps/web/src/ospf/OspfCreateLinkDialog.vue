<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import { ref, useTemplateRef, watch } from "vue";
import FormHeader from "../shared/FormHeader.vue";
import UiIcon from "../shared/UiIcon.vue";
import type { ConnectionStep } from "../topology/use-connection-selection";
import OspfInterfaceField from "./OspfInterfaceField.vue";
import { validateLinkDraft, type LinkDraft } from "./link-draft";

interface Endpoint { id: string; name: string }
const props = defineProps<{
  from?: Endpoint;
  to?: Endpoint;
  step: ConnectionStep;
  interfacesForNode: (id: string) => string[];
  discoveryHint: (id: string) => string;
  busy: boolean;
}>();
const emit = defineEmits<{ cancel: []; change: [endpoint: "a" | "b"]; create: [draft: LinkDraft] }>();
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const localInterface = ref("");
const remoteInterface = ref("");
const area = ref("0.0.0.0");
const error = ref("");

// A user can reselect endpoint B without losing the interface on A.
watch(() => props.from?.id, () => { localInterface.value = ""; });
watch(() => props.to?.id, () => { remoteInterface.value = ""; });
watch(() => props.step, step => {
  if (step !== "config") dialog.value?.close();
  if (step === "idle") area.value = "0.0.0.0";
  error.value = "";
});

function open() {
  if (props.step === "config") showDialog(dialog.value);
}

function cancel() {
  closeDialog(dialog.value, () => emit("cancel"));
}

function addLink() {
  if (props.busy || !props.from || !props.to) return;
  const draft = {
    from: props.from.id, to: props.to.id, localInterface: localInterface.value,
    remoteInterface: remoteInterface.value, area: area.value,
  };
  error.value = validateLinkDraft(draft);
  if (!error.value) closeDialog(dialog.value, () => emit("create", draft));
}
defineExpose({ open });
</script>

<template>
  <dialog ref="dialog" class="form-dialog ospf-add-link" aria-labelledby="ospfCreateLinkTitle" @cancel.prevent="cancel">
    <form v-if="from && to" @submit.prevent="addLink">
      <FormHeader title-id="ospfCreateLinkTitle" title="添加 OSPF 链路" icon="link" close-label="关闭添加链路" @close="cancel">
        确认两端接口。创建后会在当前草稿中启用两个端点。
      </FormHeader>
      <div class="form-body">
        <div class="dialog-grid ospf-add-link-grid">
          <div class="field">
            <button class="link-endpoint" type="button" title="重新选择端点 A" @click="closeDialog(dialog, () => emit('change', 'a'))">
              <b>A</b><span>{{ from.name }}</span><UiIcon name="edit" :size="14" />
            </button>
            <label for="newLinkInterfaceA">本端接口</label>
            <OspfInterfaceField id="newLinkInterfaceA" :key="from.id" v-model="localInterface"
              :node-name="from.name" :choices="interfacesForNode(from.id)" />
            <small class="field-hint" role="status">{{ discoveryHint(from.id) }}</small>
          </div>
          <div class="field">
            <button class="link-endpoint" type="button" title="重新选择端点 B" @click="closeDialog(dialog, () => emit('change', 'b'))">
              <b>B</b><span>{{ to.name }}</span><UiIcon name="edit" :size="14" />
            </button>
            <label for="newLinkInterfaceB">对端接口</label>
            <OspfInterfaceField id="newLinkInterfaceB" :key="to.id" v-model="remoteInterface"
              :node-name="to.name" :choices="interfacesForNode(to.id)" />
            <small class="field-hint" role="status">{{ discoveryHint(to.id) }}</small>
          </div>
          <div class="field full-width">
            <label for="newLinkArea">Area</label>
            <input id="newLinkArea" v-model="area" placeholder="0.0.0.0" />
          </div>
        </div>
        <p v-if="error" class="ospf-form-error" role="alert">{{ error }}</p>
      </div>
      <div class="dialog-actions form-footer ospf-add-link-actions">
        <button class="secondary-button" type="button" @click="cancel">取消</button>
        <button class="primary-button" type="submit" :disabled="busy">创建链路</button>
      </div>
    </form>
  </dialog>
</template>
