<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from "vue";
import { birdControls, configurationControls, serviceControls, shutdownControls, supportsBirdService, type BirdControl, type BirdQueryResult } from "@birdbox/contracts/bird-operations";
import { useLatestRead } from "../shared/use-latest-read";
import UiIcon from "../shared/UiIcon.vue";
import { queryBird, type BirdTarget, type ControlRequest } from "./bird-client";
import { useBirdQuery } from "./use-query";
import BirdOutput from "./BirdOutput.vue";
import BirdError from "./BirdError.vue";

const props = defineProps<{
  target: BirdTarget; active: boolean; blocked: boolean; config: BirdQueryResult | null;
  configError: string; pending: boolean; busy: boolean; generation: number;
}>();
const emit = defineEmits<{ control: [request: ControlRequest]; refresh: []; config: [] }>();
const { data, error, loading, reset, refresh } = useLatestRead(signal => queryBird(props.target, "service-status", {}, signal));
const supported = computed(() => supportsBirdService(props.target.node));
const properties = computed<Record<string, string>>(() => Object.fromEntries(
  data.value?.output.split("\n").flatMap(line => {
    const match = /^([A-Za-z]+)=(.*)$/.exec(line);
    return match ? [[match[1], match[2]]] : [];
  }) ?? [],
));
const check = ref<"disk-check" | "config-check">("disk-check");
const syntax = useBirdQuery(() => props.target, () => [check.value, {}]);
const limit = ref("100");
const live = ref(false);
const logs = useLatestRead(signal => queryBird(props.target, "logs", { lines: limit.value }, signal));
const timeout = ref("120");
const timed = ref(true);
const canLoad = computed(() => !props.pending && !props.configError && /Daemon is up and running/i.test(props.config?.output ?? ""));
const valid = computed(() => !timed.value || (/^[1-9]\d{1,3}$/.test(timeout.value) && +timeout.value >= 30 && +timeout.value <= 3600));

function disabled(op: BirdControl) {
  if (props.blocked) return true;
  if (props.pending && !props.configError && (op === "service-stop" || op === "service-restart" || op === "down" || op === "graceful-restart")) return true;
  if (op.startsWith("service-")) return loading.value || !data.value || !!error.value;
  if (props.busy || props.configError || !props.config) return true;
  if (op === "configure-confirm") return !props.pending;
  if (op === "configure" || op === "configure-soft") return !canLoad.value || !valid.value;
  return false;
}

function control(op: BirdControl) {
  if (disabled(op)) return;
  const timer = timed.value && (op === "configure" || op === "configure-soft");
  emit("control", { op, args: timer ? { timeout: timeout.value } : {} });
}

let timer: number | undefined;
watch([() => props.active, () => props.target.revision, () => props.generation], ([active], old) => {
  if (old && old[1] !== props.target.revision) { reset(); logs.reset(); syntax.clear(); }
  if (active && supported.value) {
    void refresh();
    if (logs.data.value || live.value) void logs.refresh();
  }
}, { immediate: true });
watch(limit, () => { logs.reset(); if (supported.value) void logs.refresh(); });
watch([() => props.active, live, logs.loading, () => props.blocked], () => {
  window.clearInterval(timer);
  if (live.value && supported.value && props.active && !props.blocked && !logs.loading.value) {
    timer = window.setInterval(() => {
      if (!document.hidden && !document.querySelector("dialog[open]")) void logs.refresh();
    }, 10_000);
  }
});
onBeforeUnmount(() => window.clearInterval(timer));
</script>

<template>
  <div class="bo-service">
    <section class="bo-box">
      <template v-if="supported">
        <div class="bo-heading">
          <h3>系统服务</h3>
          <button class="bo-link" type="button" :disabled="loading" @click="refresh"><UiIcon name="refresh" :size="15" />刷新服务</button>
        </div>
        <BirdError :message="error" :retry="refresh" :busy="loading" />
        <p v-if="loading && !data" class="bo-note" role="status">正在读取服务管理器…</p>
        <dl v-if="data && !error" class="bo-facts">
          <div><dt>{{ properties.Manager }}</dt><dd>{{ properties.Unit }}</dd></div>
          <div><dt>进程状态</dt><dd>{{ properties.ActiveState }} {{ properties.MainPID && properties.MainPID !== '0' ? '· ' + properties.MainPID : '' }}</dd></div>
          <div><dt>开机启动</dt><dd>{{ properties.UnitFileState || '未报告' }}</dd></div>
        </dl>
        <div class="bo-actions">
          <button v-for="op in serviceControls" :key="op" class="secondary-button" type="button" :disabled="disabled(op)" @click="control(op)">
            {{ birdControls[op][0] }}
          </button>
        </div>
        <div v-if="!error && (properties.ActiveState === 'inactive' || properties.ActiveState === 'failed')" class="bo-notice bo-caution">
          <div>服务已停止。先做离线语法检查。如果受管文件已损坏，可以按已发布配置修复，再手动启动。
            <button type="button" class="bo-link" @click="emit('config')">前往离线修复<UiIcon name="next" :size="14" /></button>
          </div>
        </div>
        <details v-if="data" class="bo-details"><summary>服务状态详情</summary><BirdOutput :result="data" :stale="!!error" compact /></details>
      </template>
      <template v-else>
        <h3>实例维护</h3>
        <div class="bo-notice">
          <div v-if="target.node.deploymentMode === 'legacy'">
            整文件实例未绑定系统服务，无法从这里读取系统日志或控制开机启动。服务已停止时，可在「受管配置」预检重新同步，部署会尝试启动本实例。
          </div>
          <div v-else>此 SSH 节点使用自定义路径。系统服务控制、日志和离线修复需要在 Agent 上绑定对应的 BIRD 服务。</div>
        </div>
      </template>
      <h4>配置检查</h4>
      <div class="bo-actions">
        <button type="button" class="secondary-button" :disabled="syntax.loading.value" @click="check = 'disk-check'; syntax.run()">离线语法检查</button>
        <button type="button" class="secondary-button" :disabled="syntax.loading.value" @click="check = 'config-check'; syntax.run()">在线校验</button>
        <button type="button" class="bo-link" @click="emit('config')">核对受管文件<UiIcon name="next" :size="14" /></button>
      </div>
      <p class="bo-note">离线检查直接校验磁盘文件，BIRD 停机时也可用。<template v-if="supported">启动或重启服务前会自动检查。</template></p>
      <p v-if="syntax.loading.value" role="status">正在检查…</p>
      <BirdError :message="syntax.error.value" />
      <BirdOutput v-if="syntax.result.value" :result="syntax.result.value" compact />
    </section>

    <section class="bo-box">
      <div class="bo-heading">
        <h3>运行配置</h3>
        <button type="button" class="bo-link" :disabled="busy" @click="emit('refresh')"><UiIcon name="refresh" :size="15" />刷新配置状态</button>
      </div>
      <BirdError :message="configError" :retry="() => emit('refresh')" :busy="busy" />
      <pre v-if="config && !configError" class="bo-command">{{ config.output }}</pre>
      <p class="bo-note">重载会使用节点当前的磁盘文件。撤销只恢复 BIRD 进程中的上次运行配置。</p>
      <div class="bo-actions">
        <label class="bo-check"><input v-model="timed" type="checkbox">启用定时撤销</label>
        <label v-if="timed" class="bo-seconds"><input v-model="timeout" type="text" inputmode="numeric" maxlength="4" aria-label="自动撤销秒数">秒</label>
        <span v-if="timed" class="bo-note">30 – 3,600 秒</span>
      </div>
      <p v-if="timed" class="bo-note">核验协议和关键路由后，请在限时内确认重载。超时将自动撤销。</p>
      <p v-else class="bo-notice bo-caution">本次重载不会自动撤销。</p>
      <div class="bo-control-group bo-actions">
        <button v-for="op in configurationControls" :key="op" type="button" :disabled="disabled(op)"
          :class="op === 'configure-confirm' && pending ? 'primary-button' : 'secondary-button'" @click="control(op)">
          {{ birdControls[op][0] }}
        </button>
      </div>
      <details class="bo-details">
        <summary>直接关闭 BIRD 进程</summary>
        <p class="bo-note"><template v-if="supported">需要保持停机时，请优先选择「停止服务」。</template>以下操作仅请求进程退出，不会更改系统服务设置。</p>
        <div v-for="op in shutdownControls" :key="op" class="bo-stack">
          <p class="bo-note">{{ birdControls[op][2] }}</p>
          <div><button type="button" class="danger-button" :disabled="disabled(op)" @click="control(op)">{{ birdControls[op][0] }}</button></div>
        </div>
      </details>
    </section>

    <section v-if="supported" class="bo-box bo-log">
      <div class="bo-heading">
        <h3>服务日志</h3>
        <div class="bo-actions">
          <select v-model="limit" aria-label="日志行数">
            <option v-for="value in ['50', '100', '250', '500']" :key="value" :value="value">最近 {{ value }} 行</option>
          </select>
          <label class="bo-check"><input v-model="live" type="checkbox" @change="live && !logs.loading.value && logs.refresh()">每 10 秒刷新</label>
          <button type="button" class="secondary-button" :disabled="logs.loading.value" @click="logs.refresh">
            <UiIcon name="refresh" :size="15" />{{ logs.loading.value ? "正在读取…" : "读取日志" }}
          </button>
        </div>
      </div>
      <BirdError :message="logs.error.value" :retry="logs.refresh" :busy="logs.loading.value" />
      <BirdOutput v-if="logs.data.value" :result="logs.data.value" :stale="!!logs.error.value" />
      <p v-else-if="!logs.error.value" class="bo-note">按需读取当前 BIRD 服务的近期系统日志，支持按关键字筛选和下载。</p>
    </section>
  </div>
</template>
