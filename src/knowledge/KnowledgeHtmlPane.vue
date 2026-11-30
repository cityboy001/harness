<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Download, FileText, LoaderCircle, RefreshCw } from 'lucide-vue-next';
import { api, message, type KnowledgeDocumentSelection, type KnowledgeNodeDetail } from '../api';
import TextSelectionAction from '../TextSelectionAction.vue';
import { reportSelectionPosition } from '../selection-position';

const props = defineProps<{ projectId: string; node: KnowledgeNodeDetail; agentBusy?: boolean }>();
const emit = defineEmits<{ 'ask-selection': [selection: KnowledgeDocumentSelection]; reindex: [node: KnowledgeNodeDetail] }>();
const path = computed(() => 'projects/' + props.projectId + '/knowledge/items/' + props.node.id);
const downloadUrl = computed(() => new URL('./api/' + path.value + '/raw?download=1&v=' + props.node.updated, location.href).href);
const preview = ref<HTMLElement>();
const html = ref('');
const loading = ref(false);
const error = ref('');

watch([path, () => props.node.updated], async ([target], _, onCleanup) => {
  let current = true;
  onCleanup(() => { current = false; });
  loading.value = true;
  error.value = '';
  try {
    const result = await api<{ html: string }>(target + '/html-preview');
    if (current) html.value = result.html;
  } catch (cause) {
    if (current) { html.value = ''; error.value = message(cause); }
  } finally {
    if (current) loading.value = false;
  }
}, { immediate: true });

function reference(text: string, range: Range) {
  const position = preview.value && reportSelectionPosition(preview.value, range);
  if (position) emit('ask-selection', { text, from: 0, to: text.length, startBlock: position.start, endBlock: position.end });
}
</script>

<template>
  <div class="kb-doc-editor">
    <div class="kb-preview-toolbar">
      <div class="kb-preview-meta"><FileText :size="16" /><strong>{{ node.name }}</strong></div>
      <div class="kb-preview-controls">
        <button type="button" class="quiet" :disabled="agentBusy || node.state === 'indexing'" @click="emit('reindex', node)">
          <RefreshCw :size="14" /> 重新索引
        </button>
        <a :href="downloadUrl" class="kb-download-link" download><Download :size="14" /> 下载 HTML</a>
      </div>
    </div>
    <p v-if="node.error && !error" class="kb-preview-alert" role="alert">{{ node.error }}</p>
    <div class="report-stage kb-html-report-stage">
      <p v-if="error" class="error notice" role="alert">无法预览此报告。{{ error }}</p>
      <p v-else-if="loading && !html" class="loading" role="status"><LoaderCircle :size="17" class="spin" /> 正在加载报告…</p>
      <div v-if="html" class="report-paper">
        <article ref="preview" class="report-content" v-html="html"></article>
      </div>
    </div>
    <TextSelectionAction :root="preview" :disabled="agentBusy || loading" @reference="reference" />
  </div>
</template>

<style scoped>
.kb-html-report-stage { flex: 1; min-height: 0; overflow: auto; }
</style>
