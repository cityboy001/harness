<script setup lang="ts">
import { ChevronRight } from 'lucide-vue-next';
import AgentCommand from './AgentCommand.vue';
import type { CommandLog } from './agent-command';

defineProps<{ title: string; details?: string; elapsed?: string; command?: CommandLog }>();
</script>

<template>
  <AgentCommand v-if="command" :log="command" :elapsed="elapsed" />
  <details v-else-if="details" class="agent-step">
    <summary>
      <ChevronRight class="agent-step-chevron" :size="14" aria-hidden="true" />
      <span class="agent-step-title">{{ title }}</span>
      <span v-if="elapsed" class="agent-tally">{{ elapsed }}</span>
    </summary>
    <p>{{ details }}</p>
  </details>
  <div v-else class="agent-step-plain">
    <span class="agent-step-title">{{ title }}</span>
    <span v-if="elapsed" class="agent-tally">{{ elapsed }}</span>
  </div>
</template>

<style scoped>
.agent-step, .agent-step-plain {
  min-width: 0;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  color: var(--ink);
}
.agent-step > summary, .agent-step-plain {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  min-height: 34px;
  padding: 5px 8px;
}
.agent-step > summary { list-style: none; border-radius: 8px; }
.agent-step > summary::-webkit-details-marker { display: none; }
.agent-step > summary:hover { background: var(--hover); }
.agent-step > summary:focus-visible { outline: 2px solid #7460c9; outline-offset: -2px; }
.agent-step-plain::before { content: ""; width: 14px; flex: none; }
.agent-step-chevron { flex: none; color: var(--muted); }
.agent-step[open] .agent-step-chevron { transform: rotate(90deg); }
@media (prefers-reduced-motion: no-preference) {
  .agent-step-chevron { transition: transform .15s ease; }
}
.agent-step-title {
  flex: 1;
  min-width: 0;
  font-weight: 550;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.agent-step .agent-tally, .agent-step-plain .agent-tally { margin-left: auto; flex: none; }
.agent-step p {
  margin: 0 8px 8px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--canvas);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: .78rem;
  line-height: 1.55;
}
</style>
