<script setup lang="ts">
import { computed } from 'vue';
import { ChevronDown, CircleAlert, TerminalSquare } from 'lucide-vue-next';
import AgentCommand from './AgentCommand.vue';
import AgentStep from './AgentStep.vue';
import type { CommandLog } from './agent-command';
import type { AgentEvent } from './api';

type Entry = Extract<AgentEvent, { kind: 'activity' | 'progress' | 'commentary' }>;
type ToolRow = { key: number; log: CommandLog };
type Row =
  | { kind: 'tools'; key: number; tools: ToolRow[]; failedCount: number }
  | { kind: 'commentary'; key: number; parts: string[] }
  | { kind: 'activity'; key: number; title: string; details?: string };

const props = defineProps<{ events: Entry[]; commands: Map<AgentEvent, CommandLog>; running: boolean }>();
const emit = defineEmits<{ loadTrace: [] }>();
const legacyToolCount = /^上一阶段执行了 \d+ 次工具调用(?:，其中 \d+ 次未成功)?。正在继续处理任务。$/;
const rows = computed(() => {
  const timeline: Row[] = [];
  props.events.forEach((event, key) => {
    if (event.kind === 'commentary') {
      if (legacyToolCount.test(event.detail)) return;
      timeline.push({ kind: 'commentary', key, parts: event.detail.split(/`([^`\n]+)`/g) });
      return;
    }
    const log = props.commands.get(event);
    if (log) {
      const item = { key, log: log.state === 'running' && !props.running ? { ...log, state: 'interrupted' as const } : log };
      const failedCount = Number(log.state === 'failed');
      const last = timeline.at(-1);
      if (last?.kind === 'tools') {
        last.tools.push(item);
        last.failedCount += failedCount;
      } else timeline.push({ key, kind: 'tools', tools: [item], failedCount });
      return;
    }
    if (event.kind === 'activity' && (event.execution || ['直接执行', '建站任务计划'].includes(event.detail))) return;
    timeline.push({ key, kind: 'activity', title: event.detail, details: event.details ?? event.decision });
  });
  return timeline;
});

function expand(event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open) emit('loadTrace');
}
</script>

<template>
  <ol v-if="rows.length" class="agent-timeline" aria-label="执行过程">
    <li v-for="row in rows" :key="row.key">
      <p v-if="row.kind === 'commentary'" class="agent-commentary"><template v-for="(part, index) in row.parts" :key="index"><code v-if="index % 2">{{ part }}</code><template v-else>{{ part }}</template></template></p>
      <details v-else-if="row.kind === 'tools'" class="agent-tool-group" :class="{ 'has-failure': row.failedCount > 0 }" @toggle.self="expand">
        <summary>
          <CircleAlert v-if="row.failedCount" :size="15" aria-hidden="true" />
          <TerminalSquare v-else :size="15" aria-hidden="true" />
          <span>调用了 {{ row.tools.length }} 个工具</span>
          <span v-if="row.failedCount" class="agent-group-failure">{{ row.failedCount }} 次失败</span>
          <ChevronDown class="agent-group-chevron" :size="14" aria-hidden="true" />
        </summary>
        <ul>
          <li v-for="tool in row.tools" :key="tool.key">
            <AgentCommand :log="tool.log" />
          </li>
        </ul>
      </details>
      <AgentStep v-else :title="row.title" :details="row.details" />
    </li>
  </ol>
</template>

<style scoped>
.agent-timeline, .agent-tool-group > ul {
  display: grid;
  gap: 2px;
  min-width: 0;
  padding: 0;
  margin: 0;
  list-style: none;
}
.agent-timeline li { min-width: 0; }
.agent-timeline .agent-commentary {
  margin: 4px 0;
  font-size: .875rem;
  line-height: 1.75;
  color: var(--ink);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.agent-commentary code {
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--hover);
  font: .86em var(--mono);
}
.agent-tool-group { min-width: 0; color: var(--muted); }
.agent-tool-group > summary {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  max-width: 100%;
  gap: 7px;
  padding: 4px 6px;
  border-radius: 6px;
  list-style: none;
  font-size: .8125rem;
}
.agent-tool-group > summary::-webkit-details-marker { display: none; }
.agent-tool-group > summary:hover { color: var(--ink); background: var(--hover); }
.agent-tool-group.has-failure > summary,
.agent-tool-group.has-failure > summary:hover {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 7%, var(--surface));
}
.agent-group-failure { font-size: .75rem; font-weight: 600; white-space: nowrap; }
.agent-tool-group > summary svg { flex: none; }
.agent-tool-group[open] .agent-group-chevron { transform: rotate(180deg); }
@media (prefers-reduced-motion: no-preference) {
  .agent-group-chevron { transition: transform .15s ease; }
}
.agent-tool-group > ul {
  margin: 0 0 5px 13px;
  padding-left: 10px;
  border-left: 1px solid var(--line);
}
</style>
