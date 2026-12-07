<script setup lang="ts">
import { computed } from 'vue';
import AgentCommand from './AgentCommand.vue';
import AgentStep from './AgentStep.vue';
import type { CommandLog } from './agent-command';
import type { AgentEvent } from './api';

type Entry = Extract<AgentEvent, { kind: 'activity' | 'progress' | 'commentary' }>;
type Row =
  | { kind: 'tool'; key: number; log: CommandLog }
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
      timeline.push({ kind: 'tool', key, log: log.state === 'running' && !props.running ? { ...log, state: 'interrupted' } : log });
      return;
    }
    if (event.kind === 'activity' && (event.execution || ['直接执行', '建站任务计划'].includes(event.detail))) return;
    timeline.push({ key, kind: 'activity', title: event.detail, details: event.details ?? event.decision });
  });
  return timeline;
});
</script>

<template>
  <ol v-if="rows.length" class="agent-timeline" aria-label="执行过程">
    <li v-for="row in rows" :key="row.key">
      <p v-if="row.kind === 'commentary'" class="agent-commentary"><template v-for="(part, index) in row.parts" :key="index"><code v-if="index % 2">{{ part }}</code><template v-else>{{ part }}</template></template></p>
      <AgentCommand v-else-if="row.kind === 'tool'" :log="row.log" @open="emit('loadTrace')" />
      <AgentStep v-else :title="row.title" :details="row.details" />
    </li>
  </ol>
</template>

<style scoped>
.agent-timeline {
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
</style>
