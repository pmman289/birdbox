<script setup lang="ts">
import { computed, ref, useId, watch } from "vue";

import type { BgpOptions, BgpSessionType } from "@birdbox/contracts/inventory";

import NullableNumberInput from "../shared/NullableNumberInput.vue";
import OptionalTextInput from "../shared/OptionalTextInput.vue";

const model = defineModel<BgpOptions>({ required: true });
const headingId = useId();
const props = withDefaults(defineProps<{ sessionType?: BgpSessionType }>(), {
  sessionType: "ebgp",
});
const multihop = computed(() => model.value.connectionMode === "multihop");
const customBfd = computed(() => model.value.bfd === "custom");
const md5 = computed(() => model.value.authentication === "md5");
const ao = computed(() => model.value.authentication === "ao");
const capabilities = computed(() => model.value.capabilities !== "off");

watch(multihop, (enabled) => {
  if (!enabled) return;
  model.value.interface = null;
  model.value.onlink = false;
  if (model.value.checkLink === "on") model.value.checkLink = "default";
});

watch(
  () => model.value.authentication,
  (mode) => {
    if (mode !== "md5") model.value.password = null;
    if (mode !== "ao") model.value.aoKeys = "";
  },
);

watch(
  [capabilities, () => model.value.routeRefresh],
  ([enabled, routeRefresh]) => {
    if (!enabled || routeRefresh === "off")
      model.value.requireRouteRefresh = false;
  },
);

watch(
  [
    capabilities,
    () => model.value.routeRefresh,
    () => model.value.enhancedRouteRefresh,
  ],
  ([enabled, routeRefresh, enhanced]) => {
    if (!enabled || routeRefresh === "off" || enhanced === "off")
      model.value.requireEnhancedRouteRefresh = false;
  },
);

watch(
  [capabilities, () => model.value.gracefulRestart],
  ([enabled, graceful]) => {
    if (!enabled || graceful === "off")
      model.value.requireGracefulRestart = false;
  },
);

watch(
  [
    capabilities,
    () => model.value.gracefulRestart,
    () => model.value.longLivedGracefulRestart,
  ],
  ([enabled, graceful, longLived]) => {
    if (!enabled || graceful === "off" || longLived === "off")
      model.value.requireLongLivedGracefulRestart = false;
  },
);

watch([capabilities, () => model.value.enableAs4], ([enabled, as4]) => {
  if (!enabled || as4 === "off") model.value.requireAs4 = false;
});

watch(
  [capabilities, () => model.value.extendedMessages],
  ([enabled, extended]) => {
    if (!enabled || !extended) model.value.requireExtendedMessages = false;
  },
);

watch(
  [capabilities, () => model.value.advertiseHostname],
  ([enabled, hostname]) => {
    if (!enabled || !hostname) model.value.requireHostname = false;
  },
);

watch([capabilities, () => model.value.localRole], ([enabled, role]) => {
  if (!enabled || !role) model.value.requireRoles = false;
});

const allowLocalAsInput = ref<HTMLInputElement | null>(null);
const allowLocalAsText = ref("");
watch(model, value => {
  allowLocalAsText.value = String(value.allowLocalAs ?? "");
  allowLocalAsInput.value?.setCustomValidity("");
}, { immediate: true });

function updateAllowLocalAs(event: Event): void {
  const control = event.currentTarget as HTMLInputElement;
  allowLocalAsText.value = control.value;
  const input = control.value.trim().toLowerCase();
  const valid = !input || input === "all" || (/^\d+$/.test(input) && Number(input) >= 1 && Number(input) <= 255);
  control.setCustomValidity(valid ? "" : "请输入 1 到 255 的整数或 all");
  if (!valid) return;
  if (!input) model.value.allowLocalAs = null;
  else if (input === "all") model.value.allowLocalAs = "all";
  else {
    const parsed = Number(input);
    model.value.allowLocalAs = Number.isSafeInteger(parsed) ? parsed : null;
  }
}
</script>

<template>
  <section class="session-options" :aria-labelledby="headingId">
    <div class="option-heading">
      <span>{{ props.sessionType === "ibgp" ? "iBGP" : "eBGP" }}</span>
      <h3 :id="headingId">常用会话参数</h3>
    </div>
    <div class="option-grid bgp-transport-options">
      <div class="field">
        <label :for="headingId + '-connectionMode'">连接方式</label><select :id="headingId + '-connectionMode'" v-model="model.connectionMode">
          <option value="direct">Direct</option>
          <option value="multihop">Multihop</option>
        </select>
      </div>
      <div class="field">
        <label :for="headingId + '-multihopTtl'">Multihop TTL</label>
        <input :id="headingId + '-multihopTtl'"
          v-model.number="model.multihopTtl"
          type="number"
          min="1"
          max="255"
          :disabled="!multihop"
          :required="multihop"
        />
      </div>
      <div class="field">
        <label :for="headingId + '-bfd'">BFD</label><select :id="headingId + '-bfd'" v-model="model.bfd">
          <option value="off">关闭</option>
          <option value="on">启用</option>
          <option value="graceful">Graceful</option>
          <option value="custom">Custom</option>
        </select>
      </div>
    </div>
    <div class="option-grid">
      <div class="field">
        <label :for="headingId + '-holdTime'">Hold Time</label>
        <NullableNumberInput :id="headingId + '-holdTime'"
          v-model="model.holdTime"
          min="0"
          max="65535"
          placeholder="默认 240"
        />
      </div>
      <div class="field">
        <label :for="headingId + '-keepaliveTime'">Keepalive</label>
        <NullableNumberInput :id="headingId + '-keepaliveTime'"
          v-model="model.keepaliveTime"
          min="1"
          max="65535"
          placeholder="自动"
        />
      </div>
      <label class="compact-toggle"
        ><span>Passive</span><input v-model="model.passive" type="checkbox" /><i
          aria-hidden="true"
        ></i
      ></label>
      <label class="compact-toggle"
        ><span>TTL Security</span
        ><input v-model="model.ttlSecurity" type="checkbox" /><i
          aria-hidden="true"
        ></i
      ></label>
    </div>
  </section>

  <details class="advanced-settings">
    <summary><span>高级配置</span><small>BIRD 2.19.1</small></summary>
    <div class="advanced-content">
      <section class="advanced-group">
        <h3>连接与套接字</h3>
        <div class="option-grid">
          <div class="field full-width">
            <label :for="headingId + '-description'">Description</label><OptionalTextInput :id="headingId + '-description'" v-model="model.description" maxlength="200" />
          </div>
          <div class="field">
            <label :for="headingId + '-routerId'">Router ID</label><OptionalTextInput :id="headingId + '-routerId'" v-model="model.routerId" />
          </div>
          <div class="field">
            <label :for="headingId + '-vrf'">VRF</label>
            <OptionalTextInput :id="headingId + '-vrf'"
              v-model="model.vrf"
              maxlength="80"
              placeholder="default 或 VRF 名称"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-interface'">Interface</label>
            <OptionalTextInput :id="headingId + '-interface'"
              v-model="model.interface"
              maxlength="80"
              :disabled="multihop"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-authentication'">TCP Authentication</label><select :id="headingId + '-authentication'" v-model="model.authentication">
              <option value="none">无认证</option>
              <option value="md5">TCP MD5</option>
              <option value="ao">TCP-AO</option>
            </select>
          </div>
          <div v-if="md5" class="field">
            <label :for="headingId + '-password'">TCP MD5 Password</label>
            <OptionalTextInput :id="headingId + '-password'"
              v-model="model.password"
              type="password"
              maxlength="80"
              autocomplete="new-password"
              required
            />
          </div>
          <div class="field">
            <label :for="headingId + '-setkey'">Setkey</label><select :id="headingId + '-setkey'" v-model="model.setkey" :disabled="!md5">
              <option value="default">默认</option>
              <option value="on">启用</option>
              <option value="off">关闭</option>
            </select>
          </div>
          <div v-if="ao" class="field full-width">
            <label :for="headingId + '-aoKeys'">TCP-AO Keys</label>
            <textarea :id="headingId + '-aoKeys'"
              v-model="model.aoKeys"
              class="compact-code-editor"
              spellcheck="false"
              required
              placeholder='key {&#10;  id 1;&#10;  secret "shared-secret";&#10;  algorithm hmac sha256;&#10;  preferred;&#10; };'
            ></textarea>
          </div>
          <div v-if="customBfd" class="field full-width">
            <label :for="headingId + '-bfdOptions'">BFD Session Options</label>
            <textarea :id="headingId + '-bfdOptions'"
              v-model="model.bfdOptions"
              class="compact-code-editor"
              spellcheck="false"
              required
              placeholder="interval 100 ms;&#10;multiplier 3;"
            ></textarea>
          </div>
          <div class="field">
            <label :for="headingId + '-checkLink'">Check Link</label><select :id="headingId + '-checkLink'" v-model="model.checkLink">
              <option value="default">自动</option>
              <option value="on" :disabled="multihop">启用</option>
              <option value="off">关闭</option>
            </select>
          </div>
          <label class="compact-toggle"
            ><span>Strict Bind</span
            ><input v-model="model.strictBind" type="checkbox" /><i
              aria-hidden="true"
            ></i
          ></label>
          <label class="compact-toggle"
            ><span>Free Bind</span
            ><input v-model="model.freeBind" type="checkbox" /><i
              aria-hidden="true"
            ></i
          ></label>
          <label class="compact-toggle"
            ><span>Onlink</span
            ><input
              v-model="model.onlink"
              type="checkbox"
              :disabled="multihop" /><i aria-hidden="true"></i
          ></label>
        </div>
      </section>

      <section v-if="props.sessionType === 'ebgp'" class="advanced-group">
        <h3>eBGP 属性与角色</h3>
        <div class="option-grid">
          <div class="field">
            <label :for="headingId + '-localRole'">Local Role</label><select :id="headingId + '-localRole'" v-model="model.localRole">
              <option value="">未设置</option>
              <option value="provider">provider</option>
              <option value="rs_server">rs_server</option>
              <option value="rs_client">rs_client</option>
              <option value="customer">customer</option>
              <option value="peer">peer</option>
            </select>
          </div>
          <div class="field">
            <label :for="headingId + '-allowLocalAs'">Allow Local AS</label>
            <input :id="headingId + '-allowLocalAs'"
              ref="allowLocalAsInput"
              :value="allowLocalAsText"
              placeholder="次数或 all"
              @input="updateAllowLocalAs"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-allowAsSets'">AS_SET</label><select :id="headingId + '-allowAsSets'" v-model="model.allowAsSets">
              <option value="default">默认</option>
              <option value="on">允许</option>
              <option value="off">拒绝</option>
            </select>
          </div>
          <div class="field">
            <label :for="headingId + '-confederation'">Confederation ASN</label>
            <NullableNumberInput :id="headingId + '-confederation'"
              v-model="model.confederation"
              min="1"
              max="4294967295"
            />
          </div>
          <label class="compact-toggle"
            ><span>Route Server Client</span
            ><input v-model="model.rsClient" type="checkbox" /><i
              aria-hidden="true"
            ></i
          ></label>
          <label class="compact-toggle"
            ><span>Confederation Member</span
            ><input v-model="model.confederationMember" type="checkbox" /><i
              aria-hidden="true"
            ></i
          ></label>
          <label class="compact-toggle"
            ><span>允许 Local Pref</span
            ><input v-model="model.allowLocalPref" type="checkbox" /><i
              aria-hidden="true"
            ></i
          ></label>
          <label class="compact-toggle"
            ><span>允许 MED</span
            ><input v-model="model.allowMed" type="checkbox" /><i
              aria-hidden="true"
            ></i
          ></label>
          <label class="compact-toggle"
            ><span>Enforce First AS</span
            ><input v-model="model.enforceFirstAs" type="checkbox" /><i
              aria-hidden="true"
            ></i
          ></label>
          <label class="compact-toggle"
            ><span>Require Roles</span
            ><input
              v-model="model.requireRoles"
              type="checkbox"
              :disabled="!capabilities || !model.localRole" /><i
              aria-hidden="true"
            ></i
          ></label>
        </div>
      </section>

      <section class="advanced-group">
        <h3>能力与重启</h3>
        <div class="option-grid">
          <div class="field">
            <label :for="headingId + '-routeRefresh'">Route Refresh</label><select :id="headingId + '-routeRefresh'" v-model="model.routeRefresh">
              <option value="default">默认</option>
              <option value="on">启用</option>
              <option value="off">关闭</option>
            </select>
          </div>
          <div class="field">
            <label :for="headingId + '-enhancedRouteRefresh'">Enhanced Refresh</label><select :id="headingId + '-enhancedRouteRefresh'" v-model="model.enhancedRouteRefresh">
              <option value="default">默认</option>
              <option value="on">启用</option>
              <option value="off">关闭</option>
            </select>
          </div>
          <div class="field">
            <label :for="headingId + '-gracefulRestart'">Graceful Restart</label><select :id="headingId + '-gracefulRestart'" v-model="model.gracefulRestart">
              <option value="default">默认</option>
              <option value="aware">Aware</option>
              <option value="on">启用</option>
              <option value="off">关闭</option>
            </select>
          </div>
          <div class="field">
            <label :for="headingId + '-gracefulRestartTime'">Restart Time</label>
            <NullableNumberInput :id="headingId + '-gracefulRestartTime'"
              v-model="model.gracefulRestartTime"
              min="0"
              max="4095"
              placeholder="默认 120"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-minGracefulRestartTime'">Min Restart Time</label>
            <NullableNumberInput :id="headingId + '-minGracefulRestartTime'"
              v-model="model.minGracefulRestartTime"
              min="0"
              max="4095"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-maxGracefulRestartTime'">Max Restart Time</label>
            <NullableNumberInput :id="headingId + '-maxGracefulRestartTime'"
              v-model="model.maxGracefulRestartTime"
              min="0"
              max="4095"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-longLivedGracefulRestart'">Long-lived GR</label><select :id="headingId + '-longLivedGracefulRestart'" v-model="model.longLivedGracefulRestart">
              <option value="default">默认</option>
              <option value="aware">Aware</option>
              <option value="on">启用</option>
              <option value="off">关闭</option>
            </select>
          </div>
          <div class="field">
            <label :for="headingId + '-longLivedStaleTime'">LLGR Stale Time</label>
            <NullableNumberInput :id="headingId + '-longLivedStaleTime'"
              v-model="model.longLivedStaleTime"
              min="0"
              max="16777215"
              placeholder="默认 3600"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-minLongLivedStaleTime'">Min LLGR Stale</label>
            <NullableNumberInput :id="headingId + '-minLongLivedStaleTime'"
              v-model="model.minLongLivedStaleTime"
              min="0"
              max="16777215"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-maxLongLivedStaleTime'">Max LLGR Stale</label>
            <NullableNumberInput :id="headingId + '-maxLongLivedStaleTime'"
              v-model="model.maxLongLivedStaleTime"
              min="0"
              max="16777215"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-interpretCommunities'">Well-known Community</label><select :id="headingId + '-interpretCommunities'" v-model="model.interpretCommunities">
              <option value="default">默认</option>
              <option value="on">处理</option>
              <option value="off">忽略</option>
            </select>
          </div>
          <div class="field">
            <label :for="headingId + '-enableAs4'">AS4</label><select :id="headingId + '-enableAs4'" v-model="model.enableAs4">
              <option value="default">默认</option>
              <option value="on">启用</option>
              <option value="off">关闭</option>
            </select>
          </div>
          <div class="field">
            <label :for="headingId + '-capabilities'">Capabilities</label><select :id="headingId + '-capabilities'" v-model="model.capabilities">
              <option value="default">默认</option>
              <option value="on">启用</option>
              <option value="off">关闭</option>
            </select>
          </div>
          <div class="field">
            <label :for="headingId + '-disableAfterCease'">Disable After Cease</label><select :id="headingId + '-disableAfterCease'" v-model="model.disableAfterCease">
              <option value="default">默认关闭</option>
              <option value="on">启用</option>
              <option value="off">显式关闭</option>
            </select>
          </div>
          <label class="compact-toggle"
            ><span>Extended Messages</span
            ><input v-model="model.extendedMessages" type="checkbox" /><i
              aria-hidden="true"
            ></i
          ></label>
          <label class="compact-toggle"
            ><span>Advertise Hostname</span
            ><input v-model="model.advertiseHostname" type="checkbox" /><i
              aria-hidden="true"
            ></i
          ></label>
          <label class="compact-toggle"
            ><span>Disable After Error</span
            ><input v-model="model.disableAfterError" type="checkbox" /><i
              aria-hidden="true"
            ></i
          ></label>
          <label class="compact-toggle"
            ><span>Require Route Refresh</span
            ><input
              v-model="model.requireRouteRefresh"
              type="checkbox"
              :disabled="!capabilities || model.routeRefresh === 'off'" /><i
              aria-hidden="true"
            ></i
          ></label>
          <label class="compact-toggle"
            ><span>Require Enhanced Refresh</span
            ><input
              v-model="model.requireEnhancedRouteRefresh"
              type="checkbox"
              :disabled="
                !capabilities ||
                model.routeRefresh === 'off' ||
                model.enhancedRouteRefresh === 'off'
              " /><i aria-hidden="true"></i
          ></label>
          <label class="compact-toggle"
            ><span>Require GR</span
            ><input
              v-model="model.requireGracefulRestart"
              type="checkbox"
              :disabled="!capabilities || model.gracefulRestart === 'off'" /><i
              aria-hidden="true"
            ></i
          ></label>
          <label class="compact-toggle"
            ><span>Require LLGR</span
            ><input
              v-model="model.requireLongLivedGracefulRestart"
              type="checkbox"
              :disabled="
                !capabilities ||
                model.gracefulRestart === 'off' ||
                model.longLivedGracefulRestart === 'off'
              " /><i aria-hidden="true"></i
          ></label>
          <label class="compact-toggle"
            ><span>Require AS4</span
            ><input
              v-model="model.requireAs4"
              type="checkbox"
              :disabled="!capabilities || model.enableAs4 === 'off'" /><i
              aria-hidden="true"
            ></i
          ></label>
          <label class="compact-toggle"
            ><span>Require Extended Messages</span
            ><input
              v-model="model.requireExtendedMessages"
              type="checkbox"
              :disabled="!capabilities || !model.extendedMessages" /><i
              aria-hidden="true"
            ></i
          ></label>
          <label class="compact-toggle"
            ><span>Require Hostname</span
            ><input
              v-model="model.requireHostname"
              type="checkbox"
              :disabled="!capabilities || !model.advertiseHostname" /><i
              aria-hidden="true"
            ></i
          ></label>
        </div>
      </section>

      <section class="advanced-group">
        <h3>计时器与选路</h3>
        <div class="option-grid">
          <div class="field">
            <label :for="headingId + '-minHoldTime'">Min Hold</label>
            <NullableNumberInput :id="headingId + '-minHoldTime'"
              v-model="model.minHoldTime"
              min="0"
              max="65535"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-startupHoldTime'">Startup Hold</label>
            <NullableNumberInput :id="headingId + '-startupHoldTime'"
              v-model="model.startupHoldTime"
              min="0"
              max="65535"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-minKeepaliveTime'">Min Keepalive</label>
            <NullableNumberInput :id="headingId + '-minKeepaliveTime'"
              v-model="model.minKeepaliveTime"
              min="0"
              max="65535"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-sendHoldTime'">Send Hold Time</label>
            <NullableNumberInput :id="headingId + '-sendHoldTime'"
              v-model="model.sendHoldTime"
              min="0"
              max="65535"
              placeholder="默认 2 × Hold"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-connectDelayTime'">Connect Delay</label>
            <NullableNumberInput :id="headingId + '-connectDelayTime'"
              v-model="model.connectDelayTime"
              min="0"
              max="86400"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-connectRetryTime'">Connect Retry</label>
            <NullableNumberInput :id="headingId + '-connectRetryTime'"
              v-model="model.connectRetryTime"
              min="1"
              max="86400"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-errorForgetTime'">Error Forget</label>
            <NullableNumberInput :id="headingId + '-errorForgetTime'"
              v-model="model.errorForgetTime"
              min="1"
              max="86400"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-errorWaitMin'">Error Wait Min</label>
            <NullableNumberInput :id="headingId + '-errorWaitMin'"
              v-model="model.errorWaitMin"
              min="1"
              max="86400"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-errorWaitMax'">Error Wait Max</label>
            <NullableNumberInput :id="headingId + '-errorWaitMax'"
              v-model="model.errorWaitMax"
              min="1"
              max="86400"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-pathMetric'">Path Metric</label><select :id="headingId + '-pathMetric'" v-model="model.pathMetric">
              <option value="default">默认</option>
              <option value="on">启用</option>
              <option value="off">关闭</option>
            </select>
          </div>
          <div class="field">
            <label :for="headingId + '-igpMetric'">IGP Metric</label><select :id="headingId + '-igpMetric'" v-model="model.igpMetric">
              <option value="default">默认</option>
              <option value="on">启用</option>
              <option value="off">关闭</option>
            </select>
          </div>
          <div class="field">
            <label :for="headingId + '-defaultMed'">Default MED</label>
            <NullableNumberInput :id="headingId + '-defaultMed'"
              v-model="model.defaultMed"
              min="0"
              max="4294967295"
            />
          </div>
          <div class="field">
            <label :for="headingId + '-defaultLocalPref'">Default Local Pref</label>
            <NullableNumberInput :id="headingId + '-defaultLocalPref'"
              v-model="model.defaultLocalPref"
              min="0"
              max="4294967295"
            />
          </div>
          <label class="compact-toggle"
            ><span>MED Metric</span
            ><input v-model="model.medMetric" type="checkbox" /><i
              aria-hidden="true"
            ></i
          ></label>
          <label class="compact-toggle"
            ><span>Deterministic MED</span
            ><input v-model="model.deterministicMed" type="checkbox" /><i
              aria-hidden="true"
            ></i
          ></label>
          <label class="compact-toggle"
            ><span>Prefer Older</span
            ><input v-model="model.preferOlder" type="checkbox" /><i
              aria-hidden="true"
            ></i
          ></label>
        </div>
      </section>

      <section class="advanced-group raw-options">
        <h3>额外 BIRD 指令</h3>
        <div class="field full-width">
          <label :for="headingId + '-raw'">Protocol Block</label>
          <textarea :id="headingId + '-raw'"
            v-model="model.raw"
            class="compact-code-editor"
            spellcheck="false"
            placeholder="disable after cease on;"
          ></textarea>
        </div>
      </section>
    </div>
  </details>
</template>
