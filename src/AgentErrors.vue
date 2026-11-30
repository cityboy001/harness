<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { api, message, type AgentErrorRun, type AgentTrace } from './api';

const runs = ref<AgentErrorRun[]>([]);
const selected = ref<AgentErrorRun>();
const trace = ref<AgentTrace>();
const next = ref<string | null>(null);
const onlyFailures = ref(true);
const loading = ref(false);
const loadingTrace = ref(false);
const listError = ref('');
const traceError = ref('');
const dismissing = ref(false);
const dismissedIds = new Set<string>();
let traceRequest = 0;
let timer: ReturnType<typeof setInterval>;
let alive = true;
let showingOlderRuns = false;
const states = { running: '进行中', complete: '已完成', failed: '失败', stopped: '已停止', interrupted: '已中断' };
const calls = computed(() => (trace.value?.tools ?? []).map((call, index) => ({ ...call, order: index + 1 }))
  .filter(call => !onlyFailures.value || call.failed));
const chatLink = computed(() => {
  if (!selected.value) return './';
  const params = new URLSearchParams({ project: selected.value.projectId });
  if (selected.value.chatId) params.set('chat', selected.value.chatId);
  return '?' + params;
});

function formatDate(value: number) {
  return new Date(value).toLocaleString('zh-CN');
}

function pretty(value: string) {
  try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; }
}

async function loadRuns(append = false) {
  if (loading.value || (append && !next.value)) return;
  loading.value = true;
  listError.value = '';
  try {
    const result = await api<{ runs: AgentErrorRun[]; next: string | null }>(
      'agent-errors' + (append ? '?before=' + encodeURIComponent(next.value!) : '')
    );
    if (!alive) return;
    const visible = result.runs.filter(run => !dismissedIds.has(run.id));
    runs.value = append ? [...runs.value, ...visible] : visible;
    next.value = result.next;
    showingOlderRuns = append;
  } catch (error) {
    if (alive) listError.value = message(error);
  } finally {
    loading.value = false;
  }
}

async function openRun(run: AgentErrorRun) {
  selected.value = run;
  trace.value = undefined;
  traceError.value = '';
  loadingTrace.value = true;
  const request = ++traceRequest;
  try {
    const data = await api<AgentTrace>(`projects/${run.projectId}/messages/${run.id}/trace`);
    if (alive && request === traceRequest) trace.value = data;
  } catch (error) {
    if (alive && request === traceRequest) traceError.value = message(error);
  } finally {
    if (request === traceRequest) loadingTrace.value = false;
  }
}

async function dismissRun(run: AgentErrorRun) {
  if (dismissing.value) return;
  dismissing.value = true;
  listError.value = '';
  try {
    await api(`agent-errors/${encodeURIComponent(run.id)}`, 'DELETE');
    if (!alive) return;
    dismissedIds.add(run.id);
    runs.value = runs.value.filter(item => item.id !== run.id);
    if (selected.value?.id === run.id) {
      traceRequest++;
      selected.value = undefined;
      trace.value = undefined;
      loadingTrace.value = false;
    }
    if (!showingOlderRuns) void loadRuns();
  } catch (error) {
    if (alive) listError.value = message(error);
  } finally {
    dismissing.value = false;
  }
}

function download() {
  if (!trace.value || !selected.value) return;
  const body = JSON.stringify({ run: selected.value, ...trace.value }, null, 2);
  const url = URL.createObjectURL(new Blob([body], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `agent-errors-${selected.value.id}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

onMounted(() => {
  void loadRuns();
  timer = setInterval(() => {
    if (!document.hidden && !showingOlderRuns) void loadRuns();
  }, 8000);
});
onUnmounted(() => {
  alive = false;
  clearInterval(timer);
});
</script>

<template>
  <main class="errors-page">
    <header class="errors-header">
      <div>
        <h1>Agent 调用错误</h1>
        <p>汇总已结束且有工具失败的对话。重试成功后，原始失败记录仍可查看。</p>
      </div>
      <button type="button" :disabled="loading" @click="loadRuns()">刷新</button>
    </header>
    <p v-if="listError" class="danger-text" role="alert">{{ listError }}</p>
    <p v-if="loading && !runs.length" role="status">正在加载错误记录…</p>
    <p v-else-if="!runs.length && !listError" class="empty-errors">暂无工具失败记录。</p>
    <div v-if="runs.length || selected" class="errors-layout">
      <section class="run-list" aria-label="含工具失败的对话轮次">
        <button v-for="run in runs" :key="run.id" type="button" class="run-button"
          :aria-pressed="selected?.id === run.id" @click="openRun(run)">
          <strong>{{ run.prompt || '无文字请求' }}</strong>
          <span>{{ run.projectName }} · {{ run.chatTitle || '默认对话' }}</span>
          <span>{{ formatDate(run.created) }} · <span class="danger-text">{{ run.failureCount }} 次工具失败</span></span>
        </button>
        <button v-if="next" type="button" :disabled="loading" @click="loadRuns(true)">加载更早的记录</button>
      </section>
      <section class="run-detail" aria-label="对话与工具详情">
        <p v-if="!selected" class="meta">从列表选择一轮，查看对话和工具调用。</p>
        <template v-else>
          <div class="detail-header">
            <div>
              <h2>{{ selected.projectName }} · {{ selected.chatTitle || '默认对话' }}</h2>
              <p class="meta">{{ selected.modelName }} · {{ states[selected.state] }} · {{ formatDate(selected.created) }}</p>
            </div>
            <a :href="chatLink">打开原对话</a>
            <button v-if="trace" type="button" @click="download">导出完整 JSON</button>
            <button type="button" :disabled="dismissing" title="从错误列表移除，保留原对话和工具日志"
              @click="dismissRun(selected)">标为已处理</button>
          </div>
          <p v-if="loadingTrace" role="status">正在加载完整记录…</p>
          <p v-if="traceError" role="alert" class="danger-text">{{ traceError }} <button type="button" @click="openRun(selected)">重试</button></p>
          <template v-if="trace">
            <h3>用户请求</h3>
            <p class="conversation-text">{{ trace.message.prompt }}</p>
            <h3>Agent 回复</h3>
            <p class="conversation-text">{{ trace.message.response ?? '本轮没有回复。' }}</p>
            <div class="detail-header">
              <h3>工具调用 <span class="meta">共 {{ trace.tools.length }} 次</span></h3>
              <label><input v-model="onlyFailures" type="checkbox"> 仅显示失败</label>
            </div>
            <details v-for="call in calls" :key="call.id" :open="call.failed" class="error-call">
              <summary><strong>{{ call.order }}. {{ call.name }}</strong>
                <span v-if="call.agent"> · 子 Agent：{{ call.agent }}</span>
                <span :class="{ 'danger-text': call.failed }"> · {{ call.failed && call.state === 'complete' ? '结果失败' : states[call.state] }}</span>
              </summary>
              <p class="meta">{{ formatDate(call.startedAt) }}<span v-if="call.elapsedMs != null"> · {{ call.elapsedMs }} ms</span></p>
              <strong>输入参数</strong><pre>{{ pretty(call.arguments) }}</pre>
              <template v-if="call.error"><strong>错误</strong><pre>{{ call.error }}</pre></template>
              <template v-if="call.result"><strong>工具结果</strong><pre>{{ pretty(call.result) }}</pre></template>
            </details>
            <details v-if="trace.reasoning"><summary>模型思考</summary><pre>{{ trace.reasoning }}</pre></details>
            <details v-if="trace.context"><summary>运行上下文</summary><pre>{{ JSON.stringify(trace.context, null, 2) }}</pre></details>
          </template>
        </template>
      </section>
    </div>
  </main>
</template>

<style scoped>
.errors-page { width: min(1240px, 100%); margin: 0 auto; padding: clamp(16px, 3vw, 36px); }
.errors-header, .detail-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
.errors-header { margin-bottom: 20px; }
h1, h2, h3, .detail-header p { margin: 0; }
.errors-header p { margin: 6px 0 0; color: var(--muted); }
.errors-layout { display: grid; grid-template-columns: minmax(240px, .85fr) minmax(0, 2fr); gap: 18px; align-items: start; }
.run-list, .run-detail { display: grid; gap: 10px; min-width: 0; background: var(--surface); border: 1px solid var(--line); border-radius: 10px; padding: 14px; }
.run-button { display: grid; gap: 4px; text-align: left; min-width: 0; white-space: normal; }
.run-button > span { font-size: .83rem; color: var(--muted); }
.run-button[aria-pressed=true] { border-color: var(--accent); background: var(--canvas); }
.run-detail { align-content: start; overflow-wrap: anywhere; }
.run-detail a { text-decoration: underline; }
.detail-header label { display: inline-flex; gap: 5px; align-items: center; }
.detail-header input { width: auto; }
.conversation-text { white-space: pre-wrap; margin: 0 0 8px; }
.error-call { border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; min-width: 0; }
summary { cursor: pointer; }
pre { margin: 6px 0 12px; padding: 8px; border-radius: 6px; background: var(--canvas); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 440px; overflow: auto; }
.empty-errors { padding: 22px; border: 1px solid var(--line); border-radius: 8px; }
@media (max-width: 760px) { .errors-layout { grid-template-columns: minmax(0, 1fr); } .run-list { max-height: 40vh; overflow: auto; } }
</style>
