<script setup lang="ts">
import { computed } from 'vue';
import { Check, ChevronDown, CircleAlert, LoaderCircle, Minus } from 'lucide-vue-next';
import AgentAcceptance from './AgentAcceptance.vue';
import AgentTimeline from './AgentTimeline.vue';
import { activityCommands } from './agent-command';
import type { AgentEvent, AgentRole, AgentState, AgentToolCall, Conversation } from './api';

const props = defineProps<{ events: AgentEvent[]; state: Conversation['state']; elapsedMs?: number; tools?: AgentToolCall[]; runStartedAt?: number; artifactBase?: string; expanded?: boolean }>();
const emit = defineEmits<{ loadTrace: [] }>();
const execution = computed(() => props.events.filter(
  (event): event is Extract<AgentEvent, { kind: 'activity' }> => event.kind === 'activity'
).filter(event => event.execution).at(-1)?.execution);
const planStates = { pending: '待执行', in_progress: '进行中', completed: '已完成', blocked: '受阻' };
const activities = computed(() => props.events.filter(event => event.kind === 'activity' || event.kind === 'progress' || event.kind === 'commentary'));
const standaloneActivities = computed(() => activities.value.filter(event => !event.taskId));
const commands = computed(() => activityCommands(props.events, props.tools ?? [], props.runStartedAt, props.artifactBase));

function formatElapsed(ms: number) {
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return (hours ? `${hours} 小时 ` : '') + (hours || minutes ? `${minutes} 分 ` : '') + `${seconds % 60} 秒`;
}
const roles: Record<AgentRole, string> = {
  central: '中央 Agent', frontend: '前端 Agent', backend: '后端 Agent', browser: '浏览器验收',
  direct: '单 Agent', analyze: '分析任务', read_project: '项目调查', edit_project: '项目修改'
};
const states: Record<AgentState | 'stopped' | 'skipped', string> = {
  waiting: '待执行', running: '进行中', done: '已完成', failed: '失败', stopped: '已停止', skipped: '未执行'
};
const actions: Record<string, string> = { inspect: '检查页面', click: '点击', fill: '填写', select: '选择下拉选项', press: '按键', scroll: '滚动', scroll_until: '滚动直到目标出现', assert_text: '检查可见文本', assert_count: '检查可见元素数量', assert_layout: '测量布局' };
const acceptanceEvents = computed(() => props.events.filter(event => event.kind === 'acceptance'));
const acceptance = computed(() => acceptanceEvents.value.at(-1));
const standaloneAcceptance = computed(() => acceptanceEvents.value.filter(event => !event.taskId).at(-1));
const jobs = computed(() => {
  const active = new Map<string, { key: string; title: string; state: AgentState; task?: string; detail?: string; dependsOn?: string[] }>();
  for (const event of props.events) {
    if (event.kind === 'acceptance' || event.kind === 'activity' || event.kind === 'progress' || event.kind === 'commentary' || (event.kind === 'check' && event.diagnostic)) continue;
    const key = event.kind === 'check' ? event.role : event.taskId ? 'task:' + event.taskId : event.role;
    const previous = active.get(key);
    const title = (event.kind === 'check' ? undefined : event.title) ?? previous?.title ?? roles[event.role];
    if (event.kind === 'assign') active.set(key, {
      key, title, state: 'waiting', task: event.task, dependsOn: event.dependsOn
    });
    else active.set(key, {
      ...previous, key, title, state: event.state, detail: event.kind === 'status' ? event.detail : undefined
    });
  }
  return [...active.values()].map((job) => ({
    ...job,
    activity: activities.value.filter(event => event.taskId && 'task:' + event.taskId === job.key),
    acceptance: acceptanceEvents.value.filter(event => event.taskId && 'task:' + event.taskId === job.key),
    dependencyTitles: job.dependsOn?.map((id) => active.get('task:' + id)?.title ?? id).join('、'),
    state: props.state !== 'running' && job.state === 'waiting' ? 'skipped' as const
      : props.state !== 'running' && job.state === 'running' ? 'stopped' as const : job.state
  }));
});
const tasks = computed(() => jobs.value.filter((job) => job.task !== undefined));
const phases = computed(() => jobs.value.filter((job) => job.task === undefined));
const completed = computed(() => tasks.value.filter((task) => task.state === 'done').length);
const checkpoints = computed(() => props.events.filter(
  (event): event is Extract<AgentEvent, { kind: 'check' | 'assign' }> =>
    event.kind === 'check' || (event.kind === 'assign' && event.round > 0)
));
</script>

<template>
  <section v-if="execution && (!expanded || execution.steps.length)" class="agent-execution" aria-label="执行模式与任务">
    <p>模式：<strong>{{ execution.mode === 'hybrid' ? 'Hybrid 混合模式' : 'Direct 直接执行' }}</strong><span v-if="execution.steps.length" class="agent-tally">已完成 {{ execution.completed }} / {{ execution.steps.length }}</span></p>
    <ol v-if="execution.steps.length" aria-label="计划任务">
      <template v-if="execution.stepDetails">
        <li v-for="(step, index) in execution.stepDetails" :key="step.id" :aria-current="step.status === 'in_progress' && state === 'running' ? 'step' : undefined">
          <del v-if="step.status === 'completed'">{{ execution.steps[index] }}</del>
          <template v-else>{{ execution.steps[index] }}</template>
          <span class="agent-tally">{{ step.status === 'in_progress' && state !== 'running' ? '未完成' : planStates[step.status] }}</span>
          <div>{{ step.condition }}</div>
          <div v-if="step.result">{{ step.result }}</div>
        </li>
      </template>
      <template v-else>
        <li v-for="(step, index) in execution.steps" :key="index" :aria-current="index === execution.completed && state === 'running' ? 'step' : undefined">
          <del v-if="index < execution.completed">{{ step }}</del>
          <template v-else>{{ step }}</template>
          <span class="agent-tally">{{ index < execution.completed ? '已完成' : index === execution.completed ? (state === 'running' ? '进行中' : '未完成') : '待执行' }}</span>
        </li>
      </template>
    </ol>
  </section>
  <details class="agent-progress" :open="expanded">
    <summary>
      <span v-if="expanded && elapsedMs !== undefined">{{ state === 'running' ? '已用时' : '用时' }} {{ formatElapsed(elapsedMs) }}</span>
      <span v-else>{{ tasks.length ? '任务清单' : 'Agent 进度' }}</span>
      <span v-if="!expanded && elapsedMs !== undefined" class="agent-tally">{{ state === 'running' ? '已用时' : '总用时' }} {{ formatElapsed(elapsedMs) }}</span>
      <span v-if="tasks.length" class="agent-tally">已完成 {{ completed }} / {{ tasks.length }}</span>
      <span v-if="acceptance?.items.length" class="agent-tally">主验收 {{ acceptance.items.filter(item => item.kind === 'primary' && item.status === 'passed').length }} / {{ acceptance.items.filter(item => item.kind === 'primary').length }}</span>
      <ChevronDown class="agent-progress-chevron" :size="14" aria-hidden="true" />
    </summary>
    <div class="agent-progress-body">
      <AgentTimeline v-if="standaloneActivities.length" :events="standaloneActivities" :commands="commands" :running="state === 'running'" @load-trace="emit('loadTrace')" />
      <p v-else-if="!jobs.length && !standaloneAcceptance && !checkpoints.length" class="meta">
        {{ state === 'running' ? '正在等待执行步骤…' : '暂无执行步骤。' }}
      </p>
      <ul v-if="phases.length" class="agent-jobs" aria-label="流程状态">
        <li v-for="job in phases" :key="job.key">
          <div class="agent-job-title">
            <strong>{{ job.title }}</strong>
            <span class="agent-state" :data-state="job.state">{{ states[job.state] }}</span>
          </div>
          <p v-if="job.detail && job.state !== 'stopped'" class="agent-detail">{{ job.detail }}</p>
        </li>
      </ul>
      <ul v-if="tasks.length" class="agent-jobs agent-task-list" aria-label="任务清单">
        <li v-for="job in tasks" :key="job.key" class="agent-task">
          <span class="agent-task-mark" :data-state="job.state" aria-hidden="true">
            <Check v-if="job.state === 'done'" :size="14" :stroke-width="2.5" />
            <LoaderCircle v-else-if="job.state === 'running'" class="spin" :size="15" />
            <CircleAlert v-else-if="job.state === 'failed'" :size="15" />
            <Minus v-else-if="job.state === 'stopped'" :size="13" />
          </span>
          <div class="agent-task-copy">
            <div class="agent-job-title">
              <strong>{{ job.title }}</strong>
              <span class="agent-state" :data-state="job.state">{{ states[job.state] }}</span>
            </div>
            <p v-if="job.task">{{ job.task }}</p>
            <p v-if="job.dependencyTitles" class="agent-detail">依赖 {{ job.dependencyTitles }}</p>
            <p v-if="job.detail && job.state !== 'stopped'" class="agent-detail">{{ job.detail }}</p>
            <div v-if="job.activity.length || job.acceptance.length" class="agent-task-log">
              <AgentTimeline v-if="job.activity.length" :events="job.activity" :commands="commands" :running="state === 'running'" @load-trace="emit('loadTrace')" />
              <AgentAcceptance v-for="(event, index) in job.acceptance" :key="index" :items="event.items" />
            </div>
          </div>
        </li>
      </ul>
      <AgentAcceptance v-if="standaloneAcceptance" :items="standaloneAcceptance.items" />
      <ol v-if="checkpoints.length" class="agent-checkpoints" aria-label="验收与修复记录">
        <li v-for="(event, index) in checkpoints" :key="index">
          <template v-if="event.kind === 'assign'">
            <strong v-if="event.role === 'analyze' || event.role === 'read_project'">第 {{ event.round }} 轮追加 · {{ event.title }}</strong>
            <strong v-else>第 {{ event.round }} 轮修复 · 派给{{ event.title ?? roles[event.role] }}</strong>
            <p>{{ event.task }}</p>
          </template>
          <template v-else>
            <strong :class="{ 'danger-text': event.state === 'failed' }">
              {{ event.diagnostic ? '浏览器诊断探查' : event.round ? '第 ' + event.round + ' 轮复测' : '浏览器用例' }}{{ event.state === 'failed' ? '失败' : '通过' }}
            </strong>
            <p v-if="event.step">第 {{ event.step }} 步 · {{ actions[event.action ?? ''] ?? '操作' }} <code v-if="event.selector">{{ event.selector }}</code><template v-if="event.expected"> · 预期看到「{{ event.expected }}」</template></p>
            <p v-if="event.detail && event.state === 'failed'">{{ event.detail }}</p>
          </template>
        </li>
      </ol>
      <slot />
    </div>
  </details>
</template>

<style scoped>
.agent-progress > summary {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 3px 6px;
  border-radius: 6px;
  list-style: none;
  color: var(--muted);
}
.agent-progress > summary::-webkit-details-marker { display: none; }
.agent-progress > summary:hover { color: var(--ink); background: var(--hover); }
.agent-progress-chevron { flex: none; transform: rotate(-90deg); }
.agent-progress[open] .agent-progress-chevron { transform: none; }
@media (prefers-reduced-motion: no-preference) {
  .agent-progress-chevron { transition: transform .15s ease; }
}
.agent-execution { margin: 8px 0; font-size: .85rem; }
.agent-execution p { margin: 0 0 6px; }
.agent-execution ol { margin: 0; padding-left: 22px; }
.agent-execution li { padding: 3px 0; overflow-wrap: anywhere; }
.agent-execution del { color: var(--muted); }
.agent-execution li[aria-current="step"] { font-weight: 600; }
</style>
