<script setup lang="ts">
import { ChevronRight } from 'lucide-vue-next';
import AgentArtifacts from './AgentArtifacts.vue';
import type { CommandLog } from './agent-command';

defineProps<{ log: CommandLog; elapsed?: string }>();

const states = { running: '运行中', complete: '已完成', failed: '失败', stopped: '已停止', interrupted: '已中断' };
</script>

<template>
  <details class="agent-command" :data-state="log.state">
    <summary>
      <ChevronRight class="agent-command-chevron" :size="14" aria-hidden="true" />
      <code class="agent-command-title" :title="log.title">{{ log.title }}</code>
      <span v-if="log.state" class="agent-command-status" :data-state="log.state">{{ states[log.state] }}</span>
      <span v-if="elapsed" class="agent-command-time">{{ elapsed }}</span>
    </summary>
    <div class="agent-command-body">
      <div v-if="log.command" class="agent-command-result">
        <div class="agent-command-meta">Shell 命令</div>
        <pre aria-label="Shell 命令"><code>{{ log.command }}</code></pre>
      </div>
      <div v-if="log.parameters" class="agent-command-result">
        <div class="agent-command-meta">{{ log.parametersLabel }}</div>
        <pre :aria-label="log.parametersLabel"><code>{{ log.parameters }}</code></pre>
      </div>
      <div v-if="log.output || log.error || log.exitCode !== undefined" class="agent-command-result">
        <div class="agent-command-meta">
          <span v-if="log.output">{{ log.outputLabel }}</span>
          <span v-if="log.exitCode !== undefined">退出码 {{ log.exitCode }}</span>
          <span v-if="log.truncated">输出已截断</span>
        </div>
        <AgentArtifacts v-if="log.artifacts?.length" :artifacts="log.artifacts" />
        <pre v-if="log.output" :aria-label="log.outputLabel"><code>{{ log.output }}</code></pre>
        <pre v-if="log.error" class="agent-command-error" aria-label="执行错误"><code>{{ log.error }}</code></pre>
      </div>
    </div>
  </details>
</template>

<style scoped>
.agent-command {
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  color: var(--ink);
}
.agent-command[data-state="running"] {
  border-color: color-mix(in srgb, var(--accent) 32%, var(--line));
  background: color-mix(in srgb, var(--accent) 5%, var(--surface));
  box-shadow: inset 2px 0 0 var(--accent);
}
.agent-command[data-state="failed"] {
  border-color: color-mix(in srgb, var(--danger) 30%, var(--line));
  background: color-mix(in srgb, var(--danger) 5%, var(--surface));
  box-shadow: inset 2px 0 0 var(--danger);
}
.agent-command > summary {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  min-height: 34px;
  padding: 5px 8px;
  list-style: none;
  border-radius: 8px;
}
.agent-command > summary::-webkit-details-marker { display: none; }
.agent-command > summary:hover { background: var(--hover); }
.agent-command[data-state="failed"] > summary:hover { background: color-mix(in srgb, var(--danger) 8%, var(--surface)); }
.agent-command[data-state="running"] > summary:hover { background: color-mix(in srgb, var(--accent) 8%, var(--surface)); }
.agent-command > summary:focus-visible { outline: 2px solid #7460c9; outline-offset: -2px; }
.agent-command-chevron { flex: none; color: var(--muted); }
.agent-command[open] .agent-command-chevron { transform: rotate(90deg); }
@media (prefers-reduced-motion: no-preference) {
  .agent-command-chevron { transition: transform .15s ease; }
}
.agent-command-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--ink);
  white-space: nowrap;
  text-overflow: ellipsis;
  font: .78rem/1.45 var(--mono);
}
.agent-command-status, .agent-command-time, .agent-command-meta {
  color: var(--muted);
  font-size: .72rem;
  font-weight: 400;
  font-variant-numeric: tabular-nums;
}
.agent-command-status, .agent-command-time { flex: none; white-space: nowrap; }
.agent-command-status[data-state="complete"] { color: var(--green); }
.agent-command-status[data-state="failed"] { color: var(--danger); }
.agent-command-status[data-state="running"] { color: var(--accent); }
.agent-command-body,
.agent-command-result,
.agent-command pre { min-width: 0; }
.agent-command-body { display: grid; gap: 8px; padding: 0 8px 8px; }
.agent-command pre {
  max-height: 230px;
  margin: 0;
  padding: 8px 10px;
  overflow: auto;
  border: 1px solid var(--line);
  border-radius: 6px;
  color: var(--ink);
  background: var(--canvas);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font: .78rem/1.55 var(--mono);
  tab-size: 4;
}
.agent-command pre.agent-command-error {
  color: var(--danger);
  border-color: color-mix(in srgb, var(--danger) 22%, var(--line));
  background: color-mix(in srgb, var(--danger) 6%, var(--canvas));
}
.agent-command-result { display: grid; gap: 6px; }
.agent-command-meta { display: flex; gap: 10px; }
.agent-command-meta:empty { display: none; }
</style>
