<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { Ellipsis, Pencil, Plus, Trash2, X } from 'lucide-vue-next';
import { api, message, type ChatChange, type ProjectChat } from './api';

const props = withDefaults(defineProps<{
  projectId: string; chats: ProjectChat[]; selectedChat: string;
  creatingChat?: boolean; blocked?: boolean; defaultLabel?: string; selectLabel?: string;
  hasGeneratedFiles?: boolean;
  documentName?: string;
  activeGeneration?: { chat_id: string | null } | null;
}>(), { defaultLabel: '默认对话', selectLabel: '切换对话' });
const emit = defineEmits<{
  'select-chat': [id: string]; 'create-chat': []; changed: [change: ChatChange];
}>();
const menuRef = ref<HTMLDetailsElement>();
const clearButtonRef = ref<HTMLButtonElement>();
const inputRef = ref<HTMLInputElement>();
const cancelRef = ref<HTMLButtonElement>();
const dialog = ref<'rename' | 'delete' | null>(null);
const target = ref({ id: '', title: '' });
const title = ref('');
const busy = ref(false);
const error = ref('');
let alive = true;
const currentTitle = computed(() => props.chats.find(chat => chat.id === props.selectedChat)?.title ?? props.defaultLabel);
const running = computed(() => Boolean(props.activeGeneration && (props.activeGeneration.chat_id ?? '') === props.selectedChat));
const disabled = computed(() => props.blocked || props.creatingChat || busy.value);
const hasGeneratedFiles = ref(false);
const actionLabel = computed(() => dialog.value === 'rename' ? '重命名对话'
  : props.documentName || !target.value.id ? '清空对话' : '删除对话');

async function openDialog(kind: 'rename' | 'delete') {
  if (disabled.value || running.value || (kind === 'rename' && !props.selectedChat)) return;
  target.value = { id: props.selectedChat, title: props.documentName || currentTitle.value };
  hasGeneratedFiles.value = Boolean(props.hasGeneratedFiles);
  title.value = target.value.title;
  error.value = '';
  dialog.value = kind;
  if (menuRef.value) menuRef.value.open = false;
  await nextTick();
  if (kind === 'rename') { inputRef.value?.focus(); inputRef.value?.select(); }
  else cancelRef.value?.focus();
}
function closeDialog() {
  if (busy.value) return;
  dialog.value = null;
  void nextTick(() => (clearButtonRef.value ?? menuRef.value?.querySelector('summary'))?.focus());
}
function dismissMenu(event: PointerEvent) {
  if (menuRef.value && !menuRef.value.contains(event.target as Node)) menuRef.value.open = false;
}
async function submit() {
  if (busy.value || !dialog.value) return;
  const projectId = props.projectId;
  const chatId = target.value.id;
  const kind = dialog.value;
  busy.value = true; error.value = '';
  try {
    const path = `projects/${projectId}/chats/${encodeURIComponent(chatId || 'default')}`;
    if (kind === 'rename') await api(path, 'PATCH', { title: title.value.trim() });
    else await api(path, 'DELETE');
    if (!alive || projectId !== props.projectId) return;
    dialog.value = null;
    emit('changed', { projectId, chatId, kind: kind === 'rename' ? 'rename' : chatId && !props.documentName ? 'delete' : 'clear' });
  } catch (cause) { if (alive) error.value = message(cause); }
  finally { busy.value = false; }
}
onMounted(() => document.addEventListener('pointerdown', dismissMenu));
onBeforeUnmount(() => { alive = false; document.removeEventListener('pointerdown', dismissMenu); });
</script>

<template>
  <div class="chat-switcher">
    <button v-if="documentName" ref="clearButtonRef" class="quiet" type="button"
      :disabled="disabled || running || !selectedChat" @click="openDialog('delete')">
      <Trash2 :size="14" /> 清空对话
    </button>
    <template v-else>
      <select :value="selectedChat" :aria-label="selectLabel" :disabled="busy" @change="emit('select-chat', ($event.target as HTMLSelectElement).value)">
        <option value="">{{ defaultLabel }}</option>
        <option v-for="chat in chats" :key="chat.id" :value="chat.id">{{ chat.title }}</option>
      </select>
      <button class="quiet" type="button" :disabled="creatingChat || busy" @click="emit('create-chat')"><Plus :size="15" /> 新建对话</button>
      <details ref="menuRef" class="menu chat-menu" @keydown.esc.stop.prevent="menuRef && (menuRef.open = false)">
        <summary class="icon" aria-label="对话操作" title="对话操作"><Ellipsis :size="17" /></summary>
        <div class="menu-items" role="menu" aria-label="对话操作菜单">
          <button v-if="selectedChat" type="button" role="menuitem" :disabled="disabled || running" @click="openDialog('rename')"><Pencil :size="14" /> 重命名对话</button>
          <button type="button" role="menuitem" class="danger-text" :disabled="disabled || running" @click="openDialog('delete')"><Trash2 :size="14" /> {{ selectedChat ? '删除对话' : '清空对话' }}</button>
          <p v-if="running" class="meta">请先停止当前对话的生成任务。</p>
        </div>
      </details>
    </template>
  </div>
  <Teleport to="body">
    <div v-if="dialog" class="modal-overlay chat-dialog-layer" @click.self="closeDialog" @keydown.esc.stop.prevent="closeDialog">
      <form class="dialog" role="dialog" aria-modal="true" :aria-label="actionLabel" @submit.prevent="submit">
        <div class="dialog-heading"><h2>{{ actionLabel }}</h2><button type="button" class="icon" aria-label="关闭" :disabled="busy" @click="closeDialog"><X :size="16" /></button></div>
        <label v-if="dialog === 'rename'">对话名称<input ref="inputRef" v-model="title" aria-label="对话名称" maxlength="80" :disabled="busy"></label>
        <template v-else-if="documentName">
          <p>确定清空「{{ target.title }}」的 Agent 对话？</p>
          <p class="meta">消息、思考及工具运行记录将永久删除。文档正文会保留。</p>
        </template>
        <template v-else>
          <p>确定{{ target.id ? '删除' : '清空' }}「{{ target.title }}」？</p>
          <p class="meta">所有消息、附件、思考及工具运行记录将永久清除，无法恢复。{{ hasGeneratedFiles ? '本对话生成的所有文件也会一并删除。' : '' }}</p>
          <p class="meta">项目文件、知识库内容和已发布的网站版本会保留。{{ target.id ? '删除后返回默认对话。' : '默认对话入口会保留。' }}</p>
        </template>
        <p v-if="error" class="danger-text" role="alert">{{ error }}</p>
        <div class="dialog-actions"><button ref="cancelRef" type="button" :disabled="busy" @click="closeDialog">取消</button><button type="submit" :class="dialog === 'rename' ? 'primary' : 'chat-delete-confirm'" :disabled="busy || (dialog === 'rename' && !title.trim())">{{ busy ? '正在处理…' : dialog === 'rename' ? '保存名称' : actionLabel }}</button></div>
      </form>
    </div>
  </Teleport>
</template>

<style scoped>
.chat-switcher { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.chat-switcher select { flex: 1; min-width: 90px; max-width: 180px; text-overflow: ellipsis; font-size: .8125rem; }
.chat-switcher > button, .chat-menu { flex-shrink: 0; }
.chat-menu { position: relative; }
.chat-menu .menu-items { z-index: 30; }
.chat-menu p { padding: 4px 8px; max-width: 200px; white-space: normal; }
.chat-dialog-layer { z-index: 80; }
.chat-delete-confirm, .chat-delete-confirm:hover:not(:disabled) { background: var(--danger); color: white; border-color: var(--danger); }
</style>
