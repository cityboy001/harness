<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { BookOpen, X } from 'lucide-vue-next';
import { api, message, type KnowledgeNode, type Project } from '../api';

const props = defineProps<{ projectId: string; messageId: string }>();
const emit = defineEmits<{ close: []; saved: [notice: string] }>();
const libraries = ref<Project[]>([]);
const knowledgeId = ref('');
const parentId = ref('');
type Folder = Pick<KnowledgeNode, 'id' | 'name' | 'parent_id'>;
const folders = ref<Folder[]>([]);
const loading = ref(true);
const saving = ref(false);
const error = ref('');
const folderOptions = computed(() => {
  const byId = new Map(folders.value.map(folder => [folder.id, folder]));
  return folders.value.map(folder => {
    const names = [folder.name];
    for (let parent = folder.parent_id; parent;) {
      const ancestor = byId.get(parent);
      if (!ancestor) break;
      names.unshift(ancestor.name);
      parent = ancestor.parent_id;
    }
    return { id: folder.id, name: names.join(' / ') };
  }).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
});

async function loadLibraries() {
  try {
    libraries.value = (await api<Project[]>('projects')).filter(project => project.kind === 'knowledge');
    knowledgeId.value = libraries.value.find(project => project.defaultKnowledge)?.id ?? libraries.value[0]?.id ?? '';
  } catch (cause) {
    error.value = message(cause);
  } finally {
    if (!knowledgeId.value) loading.value = false;
  }
}
watch(knowledgeId, async (id, _, onCleanup) => {
  let current = true;
  onCleanup(() => { current = false; });
  parentId.value = '';
  folders.value = [];
  error.value = '';
  loading.value = true;
  try {
    const result = await api<Folder[]>('projects/' + id + '/knowledge/folders');
    if (current) folders.value = result;
  } catch (cause) {
    if (current) error.value = message(cause);
  } finally {
    if (current) loading.value = false;
  }
});

async function save() {
  if (!knowledgeId.value || loading.value || saving.value) return;
  saving.value = true;
  error.value = '';
  try {
    const file = await api<KnowledgeNode>('projects/' + props.projectId + '/generated-files/' + props.messageId + '/copy', 'POST', {
      knowledgeId: knowledgeId.value,
      parentId: parentId.value || null
    });
    emit('saved', file.state === 'failed' ? '文件已复制到知识库。可在知识库查看处理错误。' : '文件已复制到知识库。');
  } catch (cause) {
    error.value = message(cause);
  } finally {
    saving.value = false;
  }
}

function close() {
  if (!saving.value) emit('close');
}

void loadLibraries();
</script>

<template>
  <Teleport to="body">
    <div class="modal-overlay" @click.self="close" @keydown.esc.stop="close">
      <form class="dialog" role="dialog" aria-modal="true" aria-label="加入个人知识库" @submit.prevent="save">
        <div class="dialog-heading">
          <h2>加入个人知识库</h2>
          <button type="button" class="icon" aria-label="关闭" :disabled="saving" @click="close"><X :size="16" /></button>
        </div>
        <label>知识库
          <select v-model="knowledgeId" :disabled="saving || !libraries.length" autofocus>
            <option v-for="library in libraries" :key="library.id" :value="library.id">{{ library.name }}</option>
          </select>
        </label>
        <label>存放目录
          <select v-model="parentId" :disabled="loading || saving">
            <option value="">根目录</option>
            <option v-for="folder in folderOptions" :key="folder.id" :value="folder.id">{{ folder.name }}</option>
          </select>
        </label>
        <p v-if="loading" role="status" class="meta">正在加载知识库目录…</p>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <div class="dialog-actions">
          <button type="button" :disabled="saving" @click="close">取消</button>
          <button type="submit" class="primary" :disabled="loading || saving || !knowledgeId">
            <BookOpen :size="15" /> {{ saving ? '正在复制…' : '复制到此目录' }}
          </button>
        </div>
      </form>
    </div>
  </Teleport>
</template>
