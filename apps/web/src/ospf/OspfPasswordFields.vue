<script setup lang="ts">
import type { OspfPasswordOptions } from "@birdbox/contracts/inventory";

const password = defineModel<string | null>();
defineProps<{ options: OspfPasswordOptions; virtual?: boolean }>();
</script>

<template>
  <div class="ospf-advanced-grid ospf-password-fields">
    <label class="field area-wide">
      认证密码
      <input v-model="password" type="password" autocomplete="new-password" />
    </label>
    <label class="field">
      认证 Key ID
      <input v-model.number="options.id" type="number" inputmode="numeric" min="0" />
    </label>
    <label class="field">
      认证算法
      <select v-model="options.algorithm">
        <option :value="undefined">默认算法</option>
        <option value="keyed-md5">Keyed MD5</option>
        <option v-if="!virtual" value="keyed-sha1">Keyed SHA1</option>
        <option v-if="!virtual" value="hmac-sha1">HMAC SHA1</option>
        <option value="hmac-sha256">HMAC SHA256</option>
        <option v-if="!virtual" value="hmac-sha384">HMAC SHA384</option>
        <option value="hmac-sha512">HMAC SHA512</option>
      </select>
    </label>
    <details class="ospf-password-timing area-wide">
      <summary>认证密钥生效时间</summary>
      <div class="ospf-advanced-grid">
        <label class="field">Generate From<input v-model="options.generateFrom" placeholder="YYYY-MM-DD HH:mm:ss" /></label>
        <label class="field">Generate To<input v-model="options.generateTo" placeholder="YYYY-MM-DD HH:mm:ss" /></label>
        <label class="field">Accept From<input v-model="options.acceptFrom" placeholder="YYYY-MM-DD HH:mm:ss" /></label>
        <label class="field">Accept To<input v-model="options.acceptTo" placeholder="YYYY-MM-DD HH:mm:ss" /></label>
      </div>
    </details>
  </div>
</template>
