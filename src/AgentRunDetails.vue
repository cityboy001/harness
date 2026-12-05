<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import AgentProgress from './AgentProgress.vue';
import AgentCommand from './AgentCommand.vue';
import AgentArtifacts from './AgentArtifacts.vue';
import { isCommandTool, toolArtifacts, toolCommand } from './agent-command';
import AgentQuestionCard from './AgentQuestionCard.vue';
import { api, message, type AgentTrace, type Conversation } from './api';

const props = defineProps<{ projectId: string; item: Conversation; webTimeline?: boolean }>();
const recordsOpened = ref(false);
const traceRequested = ref(false);
const trace = ref<AgentTrace>();
const error = ref('');
const loading = ref(false);
const toolFilter = ref('');
const now = ref(Date.now());
let observedAt = now.value;
let timer: ReturnType<typeof setInterval> | undefined;
let stream: EventSource | undefined;
let alive = true;
const tracePath = computed(() => `projects/${props.projectId}/messages/${props.item.id}/trace`);
const artifactBase = computed(() => new URL(`./api/projects/${props.projectId}/messages/${props.item.id}/artifacts/`, location.href).href);
const usage = computed(() => trace.value?.context?.webAgentUsage);
const wholeNumber = new Intl.NumberFormat('zh-CN');
const formatCount = (value: number | undefined) => value === undefined ? '—' : wholeNumber.format(value);
const elapsed = computed(() => {
  const base = props.item.agent_elapsed_ms;
  return base == null ? props.item.state === 'running' ? Math.max(0, now.value - props.item.created) : undefined
    : base + (props.item.state === 'running' ? Math.max(0, now.value - observedAt) : 0);
});
const states = { running: '进行中', complete: '已完成', failed: '失败', stopped: '已停止', interrupted: '已中断' };
const filteredTools = computed(() => {
  const query = toolFilter.value.trim().toLowerCase();
  return (trace.value?.tools ?? []).map((call, index) => ({ ...call, order: index + 1,
    state: call.failed && call.state === 'complete' ? 'failed' as const : call.state })).filter(call =>
    !query || [call.name, states[call.state], call.arguments, call.result, call.error].some(value => value?.toLowerCase().includes(query)))
    .map(call => ({ ...call, command: isCommandTool(call.name) ? toolCommand(call, artifactBase.value) : undefined,
      artifacts: call.name === 'get_workspace_artifacts' ? toolArtifacts(call.result, artifactBase.value) : [] }));
});
function pretty(value: string | null) {
  if (!value) return '';
  try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; }
}
async function load() {
  const path = tracePath.value;
  loading.value = true;
  try {
    const value = await api<AgentTrace>(path);
    if (alive && path === tracePath.value) {
      if (!stream || value.message.state !== 'running') trace.value = value;
      error.value = '';
      return value;
    }
  } catch (cause) {
    if (alive && path === tracePath.value) error.value = message(cause);
  } finally {
    if (path === tracePath.value) loading.value = false;
  }
}
function closeStream() {
  stream?.close();
  stream = undefined;
}
function connect() {
  closeStream();
  error.value = '';
  if (props.item.state !== 'running') {
    void load();
    return;
  }
  const source = new EventSource(new URL('./api/' + tracePath.value + '/events', location.href));
  stream = source;
  const receive = (event: MessageEvent<string>) => {
    if (stream !== source) return;
    const value: AgentTrace = JSON.parse(event.data);
    trace.value = value;
    error.value = '';
    if (value.message.state !== 'running') closeStream();
  };
  source.addEventListener('snapshot', receive);
  source.addEventListener('update', receive);
  source.addEventListener('unavailable', (event: MessageEvent<string>) => {
    if (stream !== source) return;
    closeStream();
    error.value = JSON.parse(event.data).error;
  });
  source.onerror = () => {
    if (stream !== source) return;
    if (source.readyState === EventSource.CLOSED) {
      closeStream();
      error.value = '无法连接运行记录，请重试。';
    } else {
      error.value = '运行记录连接已断开，正在自动重连。';
    }
  };
}
function toggle(event: Event) {
  recordsOpened.value = (event.currentTarget as HTMLDetailsElement).open;
  if (recordsOpened.value) traceRequested.value = true;
}
watch([traceRequested, tracePath, () => props.item.state === 'running'], ([requested, path], [, previousPath]) => {
  if (path !== previousPath) {
    trace.value = undefined;
    loading.value = false;
  }
  if (requested) connect();
  else closeStream();
});
watch(() => [props.item.state, props.item.agent_elapsed_ms], () => {
  observedAt = Date.now(); now.value = observedAt;
  clearInterval(timer);
  if (props.item.state === 'running') timer = setInterval(() => {
    now.value = Date.now();
  }, 500);
}, { immediate: true });
async function download() {
  const value = await load();
  if (!value) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url; link.download = `agent-${props.item.id}.json`; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
onBeforeUnmount(() => { alive = false; clearInterval(timer); closeStream(); });
</script>

<template>
  <AgentProgress :events="item.agent_events ?? []" :state="item.state" :elapsed-ms="elapsed" :tools="trace?.tools"
    :run-started-at="trace?.message.agent_started_at ?? trace?.message.created" :artifact-base="artifactBase"
    :expanded="webTimeline" @load-trace="traceRequested = true">
    <p v-if="error && !recordsOpened" class="danger-text" role="alert">{{ error }} <button type="button" class="link" @click="connect">重试</button></p>
    <details class="agent-run-records" @toggle.self="toggle">
      <summary>运行记录</summary>
      <div v-if="recordsOpened" class="agent-record-body">
        <div class="agent-record-header"><button type="button" class="quiet" :disabled="loading" @click="download">导出记录</button></div>
        <p v-if="error" class="danger-text" role="alert">{{ error }} <button type="button" class="link" @click="connect">重试</button></p>
        <p v-else-if="!trace" class="meta">正在加载记录…</p>
        <template v-if="trace">
          <details v-if="usage">
            <summary>用量统计</summary>
            <dl class="agent-usage">
              <dt>模型轮数</dt><dd>{{ formatCount(usage.modelTurns) }}</dd>
              <dt>输入 / 输出 token</dt><dd>{{ formatCount(usage.inputTokens) }} / {{ formatCount(usage.outputTokens) }}</dd>
              <dt>有 token 记录的轮数</dt><dd>{{ formatCount(usage.modelTurnsWithUsage ?? 0) }} / {{ formatCount(usage.modelTurns) }}</dd>
              <dt>工具调用</dt><dd>{{ formatCount(usage.toolCalls ?? 0) }} 次，返回 {{ formatCount(usage.toolOutputBytes ?? 0) }} 字节</dd>
              <dt>省略的历史内容</dt><dd>{{ formatCount(usage.historyBytesOmitted ?? 0) }} 字节</dd>
              <dt>批量工具返回的源码</dt><dd>{{ formatCount(usage.sourceLines ?? 0) }} 行，重复 {{ formatCount(usage.repeatedSourceLines ?? 0) }} 行</dd>
              <template v-if="usage.avoidedSourceLines">
                <dt>省略的重复源码</dt><dd>{{ formatCount(usage.avoidedSourceLines) }} 行</dd>
              </template>
              <template v-if="usage.redundantReadsSkipped">
                <dt>跳过的重复源码读取</dt><dd>{{ formatCount(usage.redundantReadsSkipped) }} 次</dd>
              </template>
              <template v-if="usage.redundantBackendChecksSkipped">
                <dt>跳过的同版本回归</dt><dd>{{ formatCount(usage.redundantBackendChecksSkipped) }} 次</dd>
              </template>
              <template v-if="usage.browserChecks !== undefined">
                <dt>浏览器验收</dt><dd>{{ formatCount(usage.browserChecks) }} 次，失败后重试 {{ formatCount(usage.browserRetries ?? 0) }} 次</dd>
              </template>
            </dl>
          </details>
          <details v-if="!webTimeline" class="agent-reasoning"><summary>模型思考</summary>
            <pre v-if="trace.reasoning">{{ trace.reasoning }}</pre>
            <p v-else class="meta">{{ item.state === 'running' ? '等待模型返回思考内容…' : '模型未返回思考内容。' }}</p>
          </details>
          <input v-if="trace.tools.length" v-model="toolFilter" type="search" aria-label="筛选工具记录" placeholder="筛选工具名称、参数或结果…">
          <template v-for="call in filteredTools" :key="call.id">
            <AgentCommand v-if="call.command" :log="call.command"
              :elapsed="call.elapsedMs == null ? undefined : (call.elapsedMs / 1000).toFixed(2) + ' 秒'" />
            <details v-else class="agent-tool-record" :data-state="call.state">
              <summary><span>{{ call.order }}. {{ call.name }}<template v-if="call.agent"> · 子 Agent：{{ call.agent }}</template> · {{ states[call.state] }}</span><span class="agent-tally">{{ call.elapsedMs == null ? '计时中' : (call.elapsedMs / 1000).toFixed(2) + ' 秒' }}</span></summary>
              <p class="meta">{{ new Date(call.startedAt).toLocaleString('zh-CN') }}</p>
              <strong>输入参数</strong><pre>{{ pretty(call.arguments) }}</pre>
              <template v-if="call.error"><strong class="danger-text">错误</strong><pre>{{ call.error }}</pre></template>
              <template v-if="call.result"><strong>工具结果</strong><pre>{{ pretty(call.result) }}</pre></template>
              <AgentArtifacts v-if="call.artifacts.length" :artifacts="call.artifacts" />
            </details>
          </template>
          <p v-if="!trace.tools.length" class="meta">本轮没有工具调用记录。</p>
          <p v-else-if="!filteredTools.length" class="meta">没有匹配的工具记录。</p>
          <details v-if="trace.context?.failure"><summary>执行错误</summary><pre>{{ JSON.stringify(trace.context.failure, null, 2) }}</pre></details>
        </template>
      </div>
    </details>
  </AgentProgress>
  <AgentQuestionCard v-if="item.agent_question" :key="item.agent_question.id"
    :project-id="projectId" :message-id="item.id" :question="item.agent_question" />
</template>

<style scoped>
.agent-run-records { min-width: 0; color: var(--muted); }
.agent-run-records > summary { width: fit-content; padding: 3px 6px; }
.agent-record-body { display: grid; gap: 8px; min-width: 0; margin-top: 4px; padding: 8px; border: 1px solid var(--line); border-radius: 8px; }
.agent-record-header { display: flex; justify-content: flex-end; }
.agent-tool-record, .agent-reasoning { min-width: 0; }
.agent-tool-record summary { white-space: normal; overflow-wrap: anywhere; }
.agent-tool-record[data-state="failed"] > summary {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 7%, var(--surface));
  border-radius: 6px;
}
.agent-usage { display: grid; grid-template-columns: minmax(0, max-content) minmax(0, 1fr); column-gap: 12px; row-gap: 4px; font-size: .8rem; }
.agent-usage dd { margin: 0; overflow-wrap: anywhere; }
.agent-run-records pre { max-height: 260px; max-width: 100%; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--surface); padding: 8px; border-radius: 6px; font: inherit; font-size: .78rem; }
</style>
