<script setup lang="ts">
import { computed, ref } from 'vue';
import { Check, ChevronDown, CircleAlert, Copy, FileDiff, LoaderCircle, TerminalSquare, Wrench } from 'lucide-vue-next';
import AgentArtifacts from './AgentArtifacts.vue';
import type { CommandLog } from './agent-command';

const props = defineProps<{ log: CommandLog; elapsed?: string }>();
const emit = defineEmits<{ open: [] }>();
function onToggle(event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open) emit('open');
}
const labels = { running: '运行中', complete: '成功', failed: '失败', stopped: '已停止', interrupted: '已中断' };
const preview = computed(() => {
  const script = props.log.command?.trim();
  if (!script) return props.log.title;
  const [firstLine] = script.split(/\r?\n/, 1);
  return firstLine + (script.includes('\n') ? ' …' : '');
});
const patchLines = computed(() => props.log.patch?.split(/\r?\n/).map(line => ({ text: line,
  kind: line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : line.startsWith('@@') ? 'hunk'
    : line.startsWith('***') ? 'header' : 'context',
})) ?? []);
const copyStatus = ref('');
async function copyPatch() {
  if (!props.log.patch) return;
  try {
    await navigator.clipboard.writeText(props.log.patch);
    copyStatus.value = '已复制';
  } catch {
    copyStatus.value = '复制失败';
  }
}

</script>

<template>
  <details class="agent-command" :data-state="log.state" @toggle.self="onToggle">
    <summary>
      <TerminalSquare v-if="log.command" :size="15" aria-hidden="true" />
      <FileDiff v-else-if="log.patch" :size="15" aria-hidden="true" />
      <Wrench v-else :size="14" aria-hidden="true" />
      <code v-if="log.command" class="agent-command-title" :title="preview">{{ preview }}</code>
      <span v-else class="agent-command-title" :title="preview">{{ preview }}</span>
      <span v-if="log.state && log.state !== 'complete'" class="agent-command-status">
        <LoaderCircle v-if="log.state === 'running'" :size="13" class="spin" aria-hidden="true" />
        <CircleAlert v-else-if="log.state === 'failed'" :size="13" aria-hidden="true" />
        {{ labels[log.state] }}
      </span>
      <ChevronDown class="agent-command-chevron" :size="14" aria-hidden="true" />
    </summary>
    <div class="agent-command-body">
      <template v-if="log.command">
        <div class="agent-command-label">Shell</div>
        <pre class="agent-command-script" aria-label="Shell 脚本"><code>{{ log.command }}</code></pre>
      </template>
      <section v-else-if="log.patch" class="agent-diff" aria-label="补丁差异">
        <header class="agent-diff-header">
          <span><FileDiff :size="14" aria-hidden="true" /> Diff</span>
          <button type="button" class="quiet agent-diff-copy" aria-label="复制补丁" @click="copyPatch">
            <Check v-if="copyStatus === '已复制'" :size="14" aria-hidden="true" />
            <Copy v-else :size="14" aria-hidden="true" />
            <span role="status">{{ copyStatus || '复制' }}</span>
          </button>
        </header>
        <pre class="agent-diff-code" aria-label="补丁源码" tabindex="0"><code><span v-for="(line, index) in patchLines" :key="index" :data-kind="line.kind">{{ line.text }}</span></code></pre>
      </section>
      <template v-else>
        <div v-if="log.tool && log.tool !== preview" class="agent-command-label">{{ log.tool }}</div>
        <div v-if="log.parameters" class="agent-command-section">
          <div class="agent-command-label">{{ log.parametersLabel }}</div>
          <pre :aria-label="log.parametersLabel"><code>{{ log.parameters }}</code></pre>
        </div>
      </template>
      <div v-if="log.output || log.error || log.artifacts?.length" class="agent-command-section">
        <div v-if="!log.command && log.output" class="agent-command-label">{{ log.outputLabel }}</div>
        <pre v-if="log.output" :aria-label="log.outputLabel"><code>{{ log.output }}</code></pre>
        <pre v-if="log.error" class="agent-command-error" aria-label="执行错误"><code>{{ log.error }}</code></pre>
        <AgentArtifacts v-if="log.artifacts?.length" :artifacts="log.artifacts" />
      </div>
      <footer v-if="log.state || elapsed || log.exitCode !== undefined || log.truncated">
        <span v-if="log.truncated">输出已截断</span>
        <span v-if="log.exitCode !== undefined && log.exitCode !== 0">退出码 {{ log.exitCode }}</span>
        <span v-if="elapsed">{{ elapsed }}</span>
        <span v-if="log.state" class="agent-command-status">
          <Check v-if="log.state === 'complete'" :size="13" aria-hidden="true" />{{ labels[log.state] }}
        </span>
      </footer>
    </div>
  </details>
</template>

<style scoped>
.agent-command { min-width: 0; max-width: 100%; color: var(--muted); }
.agent-command > summary {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  min-height: 30px;
  padding: 4px 6px;
  list-style: none;
  border-radius: 6px;
  font-size: .8125rem;
}
.agent-command > summary::-webkit-details-marker { display: none; }
.agent-command > summary:hover { color: var(--ink); background: var(--hover); }
.agent-command[open] > summary { color: var(--ink); }
.agent-command[data-state="failed"] > summary,
.agent-command[data-state="failed"] > summary:hover {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 7%, var(--surface));
}
.agent-command svg { flex: none; }
.agent-command-chevron { color: var(--muted); }
.agent-command[open] .agent-command-chevron { transform: rotate(180deg); }
@media (prefers-reduced-motion: no-preference) {
  .agent-command-chevron { transition: transform .15s ease; }
}
.agent-command-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
code.agent-command-title { font: .75rem/1.5 var(--mono); }
.agent-command-body {
  display: grid;
  gap: 8px;
  min-width: 0;
  margin: 3px 0 7px 6px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--hover);
  color: var(--ink);
}
.agent-command[data-state="failed"] .agent-command-body {
  border-color: color-mix(in srgb, var(--danger) 30%, var(--line));
}
.agent-command-section { display: grid; gap: 4px; min-width: 0; }
.agent-command-label, .agent-command footer, .agent-command-status { color: var(--muted); font-size: .72rem; font-variant-numeric: tabular-nums; }
.agent-command footer { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 4px 10px; }
.agent-command-status { display: inline-flex; align-items: center; gap: 4px; flex: none; }
.agent-command[data-state="failed"] .agent-command-status, .agent-command .agent-command-error { color: var(--danger); }
.agent-command[data-state="running"] .agent-command-status { color: var(--accent); }
.agent-command[data-state="complete"] .agent-command-status { color: var(--green); }
.agent-command pre {
  min-width: 0;
  max-height: 250px;
  margin: 0;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  tab-size: 4;
  font: .75rem/1.65 var(--mono);
}
.agent-command pre code { font: inherit; }
.agent-command-script { padding-bottom: 8px; border-bottom: 1px solid var(--control-line); }
.agent-diff { min-width: 0; border: 1px solid var(--control-line); border-radius: 8px; background: var(--surface); }
.agent-diff-header { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 5px 9px; border-bottom: 1px solid var(--line); font-size: .75rem; font-weight: 600; }
.agent-diff-header span, .agent-diff-copy { display: inline-flex; align-items: center; gap: 5px; }
.agent-diff-copy { padding: 3px 5px; font-size: .72rem; }
.agent-command .agent-diff-code { max-height: 360px; padding: 6px 0; white-space: pre; overflow-wrap: normal; }
.agent-diff-code code { display: block; min-width: max-content; }
.agent-diff-code code span { display: block; min-height: 1.65em; padding: 0 10px; }
.agent-diff-code [data-kind="added"] { color: var(--green); background: color-mix(in srgb, var(--green) 8%, var(--surface)); }
.agent-diff-code [data-kind="removed"] { color: var(--danger); background: color-mix(in srgb, var(--danger) 7%, var(--surface)); }
.agent-diff-code [data-kind="hunk"] { color: #805200; background: var(--hover); }
.agent-diff-code [data-kind="header"] { font-weight: 650; }
</style>
