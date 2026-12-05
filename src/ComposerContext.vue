<script setup lang="ts">
import { computed } from 'vue';
import type { Conversation, Model } from './api';

const props = defineProps<{ model?: Model | null; history: Conversation[] }>();
const inputTokens = computed(() => props.history.filter(item =>
  item.model_id === props.model?.id && item.context_usage?.model === props.model?.model
).at(-1)?.context_usage?.inputTokens);
const capacity = computed(() => props.model?.contextWindow);
const percent = computed(() => inputTokens.value === undefined || !capacity.value
  ? undefined : Math.min(100, 100 * inputTokens.value / capacity.value));
const tokens = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const percentage = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });
</script>

<template>
  <div v-if="model?.available && model.source !== 'demo'" class="composer-context">
    <span v-if="percent !== undefined" class="context-ring" aria-hidden="true"
      :style="{ '--context-fill': percent + '%' }"></span>
    <span>上下文窗口</span>
    <template v-if="inputTokens !== undefined">
      <span v-if="capacity">已用 {{ tokens.format(inputTokens) }} / {{ tokens.format(capacity) }} token</span>
      <span v-else>已用 {{ tokens.format(inputTokens) }} token · 容量未知</span>
      <span v-if="percent !== undefined">已用 {{ percentage.format(percent / 100) }} · 剩余 {{ percentage.format(1 - percent / 100) }}</span>
      <span class="context-caption">最近一次请求的输入</span>
    </template>
    <span v-else-if="capacity">容量 {{ tokens.format(capacity) }} token · 暂无用量</span>
    <span v-else>暂无用量</span>
  </div>
</template>

<style scoped>
.composer-context {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px 8px;
  padding: 4px 3px 0;
  color: #526079;
  font-size: .75rem;
  line-height: 1.4;
  font-variant-numeric: tabular-nums;
}
.context-ring {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: radial-gradient(circle, white 48%, transparent 51%),
    conic-gradient(#6355a4 var(--context-fill), #e0e4ed 0);
}
.context-caption { margin-inline-start: auto; }
</style>
