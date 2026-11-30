<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import AgentProgress from './AgentProgress.vue';
import AgentQuestionCard from './AgentQuestionCard.vue';
import { api, message, type AgentTrace, type Conversation } from './api';

const props = defineProps<{ projectId: string; item: Conversation }>();
const opened = ref(false);
const trace = ref<AgentTrace>();
const error = ref('');
const loading = ref(false);
const toolFilter = ref('');
let reloadQueued = false;
const now = ref(Date.now());
let observedAt = now.value;
let timer: ReturnType<typeof setInterval> | undefined;
let lastFetch = 0;
let alive = true;
const elapsed = computed(() => {
  const base = props.item.agent_elapsed_ms;
  return base == null ? props.item.state === 'running' ? Math.max(0, now.value - props.item.created) : undefined
    : base + (props.item.state === 'running' ? Math.max(0, now.value - observedAt) : 0);
});
const states = { running: '进行中', complete: '已完成', failed: '失败', stopped: '已停止', interrupted: '已中断' };
const filteredTools = computed(() => {
  const query = toolFilter.value.trim().toLowerCase();
  return (trace.value?.tools ?? []).map((call, index) => ({ ...call, order: index + 1 })).filter(call =>
    !query || [call.name, states[call.state], call.arguments, call.result, call.error].some(value => value?.toLowerCase().includes(query)));
});
function pretty(value: string | null) {
  if (!value) return '';
  try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; }
}
async function load() {
  if (loading.value) { reloadQueued = true; return; }
  loading.value = true;
  try {
    const value = await api<AgentTrace>(`projects/${props.projectId}/messages/${props.item.id}/trace`);
    if (alive) { trace.value = value; error.value = ''; }
  } catch (cause) {
    if (alive) error.value = message(cause);
  } finally {
    loading.value = false; lastFetch = Date.now();
    if (reloadQueued && alive && opened.value) { reloadQueued = false; void load(); }
  }
}
function toggle(event: Event) {
  if (event.target !== event.currentTarget) return;
  opened.value = (event.currentTarget as HTMLDetailsElement).open;
  if (opened.value) void load();
}
watch(() => [props.item.state, props.item.agent_elapsed_ms], () => {
  observedAt = Date.now(); now.value = observedAt;
  clearInterval(timer);
  if (props.item.state === 'running') timer = setInterval(() => {
    now.value = Date.now();
    if (opened.value && now.value - lastFetch >= 1000) void load();
  }, 500);
  if (opened.value) void load();
}, { immediate: true });
async function download() {
  await load();
  if (!trace.value || error.value) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(trace.value, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url; link.download = `agent-${props.item.id}.json`; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
onBeforeUnmount(() => { alive = false; clearInterval(timer); });
</script>

<template>
  <AgentProgress :events="item.agent_events ?? []" :state="item.state" :elapsed-ms="elapsed" @toggle="toggle">
    <div v-if="opened" class="agent-run-records">
      <div class="agent-record-header"><strong>运行记录</strong><button type="button" class="quiet" :disabled="loading" @click="download">导出记录</button></div>
      <p v-if="error" class="danger-text" role="alert">{{ error }} <button type="button" class="link" @click="load">重试</button></p>
      <p v-else-if="!trace" class="meta">正在加载记录…</p>
      <template v-if="trace">
        <details class="agent-reasoning"><summary>模型思考</summary>
          <pre v-if="trace.reasoning">{{ trace.reasoning }}</pre>
          <p v-else class="meta">{{ item.state === 'running' ? '等待模型返回思考内容…' : '模型未返回思考内容。' }}</p>
        </details>
        <input v-if="trace.tools.length" v-model="toolFilter" type="search" aria-label="筛选工具记录" placeholder="筛选工具名称、参数或结果…">
        <details v-for="call in filteredTools" :key="call.id" class="agent-tool-record">
          <summary><span>{{ call.order }}. {{ call.name }}<template v-if="call.agent"> · 子 Agent：{{ call.agent }}</template> · {{ states[call.state] }}</span><span class="agent-tally">{{ call.elapsedMs == null ? '计时中' : (call.elapsedMs / 1000).toFixed(2) + ' 秒' }}</span></summary>
          <p class="meta">{{ new Date(call.startedAt).toLocaleString('zh-CN') }}</p>
          <strong>输入参数</strong><pre>{{ pretty(call.arguments) }}</pre>
          <template v-if="call.error"><strong class="danger-text">错误</strong><pre>{{ call.error }}</pre></template>
          <template v-if="call.result"><strong>工具结果</strong><pre>{{ pretty(call.result) }}</pre></template>
        </details>
        <p v-if="!trace.tools.length" class="meta">本轮没有工具调用记录。</p>
        <p v-else-if="!filteredTools.length" class="meta">没有匹配的工具记录。</p>
        <details v-if="trace.context?.failure"><summary>执行错误</summary><pre>{{ JSON.stringify(trace.context.failure, null, 2) }}</pre></details>
      </template>
    </div>
  </AgentProgress>
  <AgentQuestionCard v-if="item.agent_question" :key="item.agent_question.id"
    :project-id="projectId" :message-id="item.id" :question="item.agent_question" />
</template>

<style scoped>
.agent-run-records { display: grid; gap: 8px; border-top: 1px solid var(--line); padding-top: 8px; min-width: 0; }
.agent-record-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.agent-tool-record, .agent-reasoning { min-width: 0; }
.agent-tool-record summary { white-space: normal; overflow-wrap: anywhere; }
.agent-run-records pre { max-height: 260px; max-width: 100%; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--surface); padding: 8px; border-radius: 6px; font: inherit; font-size: .78rem; }
</style>
