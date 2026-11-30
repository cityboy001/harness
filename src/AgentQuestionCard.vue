<script setup lang="ts">
import { computed, ref } from 'vue';
import { CircleAlert, MessageCircleQuestion } from 'lucide-vue-next';
import { api, message, type AgentQuestion } from './api';

const props = defineProps<{ projectId: string; messageId: string; question: AgentQuestion }>();
const picked = ref<string[]>([]);
const other = ref('');
const busy = ref(false);
const submitted = ref(false);
const error = ref('');
const isOther = computed(() => picked.value.includes('other'));
const ready = computed(() => picked.value.length > 0 && (!isOther.value || Boolean(other.value.trim())));
const inputType = computed(() => props.question.mode === 'single' ? 'radio' : 'checkbox');

function toggle(id: string, event: Event) {
  const { checked } = event.target as HTMLInputElement;
  if (props.question.mode === 'single') {
    picked.value = checked ? [id] : [];
  } else if (checked) {
    picked.value = [...picked.value, id];
  } else {
    picked.value = picked.value.filter(value => value !== id);
  }
}

async function answer(selected: string[], custom?: string) {
  if (busy.value || submitted.value) return;
  busy.value = true;
  error.value = '';
  try {
    await api(`projects/${props.projectId}/messages/${props.messageId}/questions/${props.question.id}`, 'POST', {
      selected, ...(custom && { other: custom })
    });
    submitted.value = true;
  } catch (cause) {
    error.value = message(cause);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="agent-question-card" role="group" :aria-label="question.question">
    <template v-if="question.kind === 'certificate'">
      <strong class="question-heading"><CircleAlert :size="16" /> {{ question.question }}</strong>
      <p class="question-link">{{ question.url }}</p>
      <p class="meta">{{ question.detail }} 继续后，仅这一次读取会跳过证书验证。</p>
      <div class="question-actions">
        <button v-for="option in question.options" :key="option.id" type="button"
          :class="{ primary: option.id === 'continue' }" :disabled="busy || submitted" @click="answer([option.id])">
          {{ option.label }}
        </button>
      </div>
    </template>

    <form v-else @submit.prevent="answer(picked.filter(id => id !== 'other'), isOther ? other.trim() : undefined)">
      <fieldset :disabled="busy || submitted">
        <legend class="question-heading"><MessageCircleQuestion :size="16" /> {{ question.question }}</legend>
        <p v-if="question.mode === 'multiple'" class="meta">可选择多项</p>
        <label v-for="option in question.options" :key="option.id" class="question-option">
          <input :type="inputType" :name="question.id" :checked="picked.includes(option.id)" @change="toggle(option.id, $event)">
          <span>{{ option.label }}<small v-if="option.description" class="meta">{{ option.description }}</small></span>
        </label>
        <label v-if="question.allowOther" class="question-option">
          <input :type="inputType" :name="question.id" :checked="isOther" @change="toggle('other', $event)">
          <span>其他</span>
        </label>
        <textarea v-if="isOther" v-model="other" aria-label="其他答案" placeholder="填写其他答案" rows="2" maxlength="2000" />
      </fieldset>
      <div class="question-actions">
        <button class="primary" type="submit" :disabled="!ready || busy || submitted">提交答案</button>
      </div>
    </form>

    <p v-if="submitted" class="meta" role="status">已提交，Agent 正在继续。</p>
    <p v-if="error" class="danger-text" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.agent-question-card { display: grid; gap: 8px; padding: 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); min-width: 0; }
.agent-question-card p { margin: 0; }
.agent-question-card form, .agent-question-card fieldset { display: grid; min-width: 0; gap: 8px; }
.agent-question-card fieldset { border: 0; padding: 0; margin: 0; }
.question-heading { display: flex; gap: 6px; align-items: center; font-weight: 650; overflow-wrap: anywhere; }
.question-heading svg { flex-shrink: 0; }
.question-link { overflow-wrap: anywhere; user-select: text; }
.question-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.question-option { display: flex; gap: 8px; align-items: flex-start; padding: 7px 8px; border: 1px solid var(--line); border-radius: 7px; }
.question-option input { margin: 3px 0 0; }
.question-option span, .question-option small { min-width: 0; overflow-wrap: anywhere; }
.question-option small { display: block; font-weight: 400; }
.agent-question-card textarea { resize: vertical; width: 100%; }
</style>
