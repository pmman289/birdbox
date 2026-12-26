<script setup lang="ts">
import type { SourcePolicyTask } from "@birdbox/contracts/api";
import { managementLabels } from "./source-policy-plans";
import { updatedTime } from "./source-policy-tasks";

defineProps<{ task: SourcePolicyTask }>();
const operation = { create: "新增映射", update: "更新映射", delete: "删除映射" };
const action = { apply: "应用规则", cleanup: "清理规则" };
</script>

<template>
  <div class="source-task-identity">
    <h3>{{ task.resourceLabel }} · {{ task.nodeName }}</h3>
    <p>{{ operation[task.operation] }} · {{ managementLabels[task.management] }} · {{ action[task.action] }}</p>
    <strong>原目标 <bdi>{{ task.targetLabel }}</bdi></strong>
    <small>映射 {{ task.resourceId }} · 节点 {{ task.nodeId }} · 任务版本 {{ task.taskRevision }}</small>
    <small>任务编号 <code>{{ task.id }}</code></small>
    <small>更新于 <time :datetime="task.updatedAt">{{ updatedTime(task) }}</time></small>
  </div>
</template>
<style scoped>
strong { display: block; margin: 4px 0; }
small { display: block; line-height: 1.6; }
</style>
