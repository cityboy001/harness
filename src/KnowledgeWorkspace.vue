<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import {
  ChevronRight, CircleAlert, CircleCheck, Folder, LoaderCircle, Search, Sparkles, UploadCloud, X
} from 'lucide-vue-next';
import {
  api, message, uploadFile, type Conversation, type KnowledgeNode,
  type KnowledgeNodeDetail, type KnowledgeTreeResponse, type Model, type ProjectChat, type KnowledgeDocumentSelection, type ChatChange, type ChatAttachment
} from './api';
import KnowledgeTree from './knowledge/KnowledgeTree.vue';
import KnowledgeFolderView from './knowledge/KnowledgeFolderView.vue';
import KnowledgeFilePreview from './knowledge/KnowledgeFilePreview.vue';
import KnowledgeHtmlPane from './knowledge/KnowledgeHtmlPane.vue';
import KnowledgeSearchQa from './knowledge/KnowledgeSearchQa.vue';
import KnowledgeSearchModal from './knowledge/KnowledgeSearchModal.vue';
import KnowledgeViewStatus from './knowledge/KnowledgeViewStatus.vue';
import { canPreviewWithoutDetail } from './knowledge/preview-format';

let docEditorLoad: Promise<typeof import('./knowledge/KnowledgeDocEditor.vue')> | undefined;
function loadDocEditor() {
  return docEditorLoad ??= import('./knowledge/KnowledgeDocEditor.vue').catch((error) => {
    docEditorLoad = undefined;
    throw error;
  });
}
const KnowledgeDocEditor = defineAsyncComponent({
  loader: loadDocEditor,
  loadingComponent: KnowledgeViewStatus,
  errorComponent: KnowledgeViewStatus
});

const props = defineProps<{
  projectId: string;
  projectName: string;
  models: Model[];
  selectedModel: string;
  chats: ProjectChat[];
  selectedChat: string;
  history: Conversation[];
  loadingChat: boolean;
  sending: boolean;
  stopping: boolean;
  creatingChat: boolean;
  activeGeneration: { id: string; chat_id: string | null; agent_progress: string | null } | null;
  workspaceError: string;
  attachmentPending: boolean;
  hasReadyImage: boolean;
}>();

const emit = defineEmits<{
  'update:selectedModel': [modelId: string];
  'select-chat': [chatId: string];
  'document-chat': [documentId: string | null];
  'create-chat': [];
  'chat-changed': [change: ChatChange];
  'send-question': [prompt: string, folderId: string | null, retryModel?: string, documentId?: string, selection?: KnowledgeDocumentSelection];
  'stop-generation': [];
  'show-models': [];
  'paste-attachments': [event: ClipboardEvent];
  'open-attachment': [file: ChatAttachment];
}>();

const maxUploadSize = 30 * 1024 * 1024;
const basePath = computed(() => 'projects/' + props.projectId + '/knowledge');

const treeRef = ref<InstanceType<typeof KnowledgeTree>>();
const filePicker = ref<HTMLInputElement>();

const nodes = ref<KnowledgeNode[]>([]);
const mineruEnabled = ref(false);
const embeddingEnabled = ref(false);
const rerankEnabled = ref(false);
const loading = ref(true);
interface UploadTask {
  name: string;
  size: number;
  sent: number;
  speed: number;
  lastProgressAt: number;
  state: 'queued' | 'sending' | 'processing' | 'done' | 'failed';
}

const uploadTasks = ref<UploadTask[]>([]);
const uploadClock = ref(0);
const activeUploads = computed(() => uploadTasks.value.filter(
  ({ state }) => state === 'queued' || state === 'sending' || state === 'processing'
));
const uploading = computed(() => activeUploads.value.length > 0);
const currentUpload = computed(() => activeUploads.value.find(({ state }) => state === 'sending') ?? activeUploads.value[0]);
const uploadSpeed = computed(() => activeUploads.value.reduce((total, task) => total + (
  task.state === 'sending' && uploadClock.value - task.lastProgressAt < 1500 ? task.speed : 0
), 0));
const transferredBytes = computed(() => uploadTasks.value.reduce((total, task) => total + task.sent, 0));
const uploadTotal = computed(() => uploadTasks.value.reduce((total, task) => total + task.size, 0));
const uploadedCount = computed(() => uploadTasks.value.filter(({ state }) => state === 'done').length);
const failedUploadCount = computed(() => uploadTasks.value.filter(({ state }) => state === 'failed').length);
const uploadHeading = computed(() => {
  if (uploading.value) return '正在上传文件';
  if (failedUploadCount.value) return uploadedCount.value ? '部分文件上传失败' : '文件上传失败';
  return '文件上传成功';
});
let uploadTimer: ReturnType<typeof setInterval> | undefined;
let dismissUploadTimer: ReturnType<typeof setTimeout> | undefined;

watch(uploading, (active) => {
  clearInterval(uploadTimer);
  clearTimeout(dismissUploadTimer);
  if (active) {
    uploadClock.value = performance.now();
    uploadTimer = setInterval(() => { uploadClock.value = performance.now(); }, 300);
  } else if (!failedUploadCount.value) {
    dismissUploadTimer = setTimeout(() => { uploadTasks.value = []; }, 6500);
  }
});

function formatUploadBytes(bytes: number) {
  if (bytes < 1024) return Math.round(bytes) + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}
const bannerError = ref('');

// 右侧主视图：文件浏览/编辑 或 AI 问答
const rightView = ref<'browse' | 'ai'>('browse');
const aiSubTab = ref<'search' | 'qa'>('qa');
const aiInitialQuery = ref('');
const searchScopeFolderId = ref<string | null>(null);
const searchModalOpen = ref(false);
const searchModalQuery = ref('');

// 当前选中节点（null 表示根目录）
const selectedNodeId = ref<string | null>(null);
const selectedDetail = ref<KnowledgeNodeDetail | null>(null);

const docEditorRef = ref<{ flush: (selection?: KnowledgeDocumentSelection) => Promise<void> }>();
const docAgentRef = ref<{ focusPrompt: () => void }>();
const docAgentSelection = ref<KnowledgeDocumentSelection>();
function onChatChanged(change: ChatChange) {
  if (change.kind !== 'rename') docAgentSelection.value = undefined;
  emit('chat-changed', change);
}
const docAgentOpen = ref(true);
const docAgentPreparing = ref(false);
const docAgentRefreshing = ref(false);
const docAgentBusy = computed(() => docAgentPreparing.value || docAgentRefreshing.value || props.sending ||
  Boolean(props.activeGeneration && props.activeGeneration.chat_id === selectedNodeId.value));

async function openSelectionAgent(selection: KnowledgeDocumentSelection) {
  docAgentSelection.value = selection;
  docAgentOpen.value = true;
  await nextTick();
  docAgentRef.value?.focusPrompt();
}

watch([selectedNodeId, () => props.selectedChat], () => { docAgentSelection.value = undefined; });

function isHtmlReport(node: KnowledgeNode | null | undefined): boolean {
  return node?.node_type === 'file' && (node.ext === '.html' || node.ext === '.htm');
}
function hasDocumentAgent(node: KnowledgeNode | null | undefined): boolean {
  return node?.node_type === 'doc' || isHtmlReport(node);
}

async function sendDocumentQuestion(prompt: string, folderId: string | null, retryModel?: string) {
  const detail = selectedDetail.value;
  const documentId = detail?.id;
  if (!documentId || !hasDocumentAgent(detail) || (!isHtmlReport(detail) && !docEditorRef.value) || docAgentBusy.value || props.loadingChat || props.activeGeneration) return;
  docAgentPreparing.value = true;
  try {
    const selection = docAgentSelection.value;
    if (!isHtmlReport(detail)) await docEditorRef.value?.flush(selection);
    if (documentChatId.value !== documentId || props.selectedChat !== documentId) return;
    emit('send-question', prompt, folderId, retryModel, documentId, selection);
  } catch (cause) {
    bannerError.value = message(cause);
  } finally {
    docAgentPreparing.value = false;
  }
}

watch(() => props.history.map(item => item.id + ':' + item.state).join('|'), async () => {
  const latest = props.history.at(-1);
  if (documentChatId.value === props.selectedChat && selectedDetail.value && hasDocumentAgent(selectedDetail.value) && !props.activeGeneration && latest && latest.state !== 'running') {
    if (latest.state === 'complete') docAgentSelection.value = undefined;
    docAgentRefreshing.value = true;
    try {
      await loadNodeDetail(selectedDetail.value.id);
      await refreshTree();
    } finally { docAgentRefreshing.value = false; }
  }
});
const loadingDetail = ref(false);
const highlightText = ref('');
const sourceExcerpt = ref('');
const hitHintVisible = ref(false);
const uploadTargetFolderId = ref<string | null>(null);

// 左侧目录树拖动调宽
const sidebarWidth = ref(280);
const draggingSplit = ref(false);

// 弹窗状态（新建文件夹 / 重命名 / 移动到）
const dialogMode = ref<'create-folder' | 'rename' | 'move' | null>(null);
const dialogNode = ref<KnowledgeNode | null>(null);
const dialogParentId = ref<string | null>(null);
const dialogInput = ref('');
const dialogMoveTarget = ref<string>('');
const dialogBusy = ref(false);
const dialogError = ref('');

let alive = true;
let refreshing = false;
let detailSeq = 0;
let pollTimer: ReturnType<typeof setInterval>;

const nodeMap = computed(() => new Map(nodes.value.map((n) => [n.id, n])));
const selectedNode = computed(() => (selectedNodeId.value ? nodeMap.value.get(selectedNodeId.value) ?? null : null));
const documentChatId = computed(() => rightView.value === 'browse' &&
  selectedNode.value && hasDocumentAgent(selectedNode.value) ? selectedNode.value.id : null);
watch(documentChatId, (id) => emit('document-chat', id), { flush: 'sync' });

function openKnowledgeChat(chatId: string) {
  const node = nodeMap.value.get(chatId);
  if (node && hasDocumentAgent(node)) {
    docAgentOpen.value = true;
    selectNode(node);
    return;
  }
  rightView.value = 'ai';
  aiSubTab.value = 'qa';
  emit('select-chat', chatId);
}

const activeFolderId = computed<string | null>(() => {
  if (!selectedNode.value) return null;
  if (selectedNode.value.node_type === 'folder') return selectedNode.value.id;
  return selectedNode.value.parent_id;
});

const activeFolderName = computed(() => {
  if (!activeFolderId.value) return '根目录';
  return nodeMap.value.get(activeFolderId.value)?.name ?? '根目录';
});

const currentFolderChildren = computed(() =>
  nodes.value.filter((n) => (n.parent_id ?? null) === activeFolderId.value)
);

function prepareDocEditor() {
  // The async component reports a load error if the document is opened.
  void loadDocEditor().catch(() => {});
}

watch(() => rightView.value === 'browse' && !selectedDetail.value && !loadingDetail.value
  && currentFolderChildren.value.some((node) => node.node_type === 'doc'), (visibleDocs, _, onCleanup) => {
  if (!visibleDocs) return;
  if (typeof window.requestIdleCallback === 'function') {
    const task = window.requestIdleCallback(prepareDocEditor);
    onCleanup(() => window.cancelIdleCallback(task));
  } else {
    const task = window.setTimeout(prepareDocEditor, 250);
    onCleanup(() => window.clearTimeout(task));
  }
});

const breadcrumbs = computed<Array<{ id: string | null; name: string }>>(() => {
  const list: Array<{ id: string | null; name: string }> = [{ id: null, name: '根目录' }];
  const target = selectedNode.value;
  if (!target) return list;
  const chain: KnowledgeNode[] = [];
  const seen = new Set<string>();
  let cur: KnowledgeNode | undefined = target;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.unshift(cur);
    cur = cur.parent_id ? nodeMap.value.get(cur.parent_id) : undefined;
  }
  for (const item of chain) {
    list.push({ id: item.id, name: item.name });
  }
  return list;
});

const hasPendingTasks = computed(() =>
  nodes.value.some((n) => ['uploading', 'parsing', 'indexing'].includes(n.state))
);

// 供“移动到”弹窗使用的可选文件夹列表（自动排除自身及子孙）
const moveFolderOptions = computed(() => {
  const forbidden = new Set<string>();
  if (dialogNode.value?.node_type === 'folder') {
    const queue = [dialogNode.value.id];
    forbidden.add(dialogNode.value.id);
    while (queue.length) {
      const id = queue.shift()!;
      for (const item of nodes.value) {
        if (item.parent_id === id && !forbidden.has(item.id)) {
          forbidden.add(item.id);
          queue.push(item.id);
        }
      }
    }
  }
  const byParent = new Map<string, KnowledgeNode[]>();
  for (const node of nodes.value) {
    if (node.node_type !== 'folder' || forbidden.has(node.id)) continue;
    const key = node.parent_id ?? '__root__';
    const list = byParent.get(key);
    if (list) list.push(node);
    else byParent.set(key, [node]);
  }
  const result: Array<{ id: string; label: string }> = [];
  const walk = (parentKey: string, prefix: string) => {
    for (const folder of byParent.get(parentKey) ?? []) {
      const label = prefix ? `${prefix} / ${folder.name}` : folder.name;
      result.push({ id: folder.id, label });
      walk(folder.id, label);
    }
  };
  walk('__root__', '');
  return result;
});

async function refreshTree() {
  if (refreshing) return;
  refreshing = true;
  try {
    const data = await api<KnowledgeTreeResponse>(basePath.value + '/tree');
    if (!alive) return;
    mineruEnabled.value = data.mineru;
    embeddingEnabled.value = data.embedding;
    rerankEnabled.value = Boolean(data.rerank);
    nodes.value = data.nodes;

    // 同步更新当前打开节点的最新状态，若刚解析/索引完成则自动刷新详情正文
    if (selectedNodeId.value) {
      const fresh = data.nodes.find((n) => n.id === selectedNodeId.value);
      if (!fresh) {
        selectedNodeId.value = null;
        clearNodeDetail();
      } else if (selectedDetail.value && selectedDetail.value.id === fresh.id) {
        const processingFinished = selectedDetail.value.state !== fresh.state &&
          (fresh.state === 'ready' || fresh.state === 'failed');
        selectedDetail.value = {
          ...selectedDetail.value,
          ...fresh
        };
        if (processingFinished && fresh.node_type === 'file') {
          void loadNodeDetail(fresh.id);
        }
      }
    }
  } catch (cause) {
    if (alive) bannerError.value = message(cause);
  } finally {
    refreshing = false;
    loading.value = false;
  }
}

function clearNodeDetail() {
  detailSeq++;
  selectedDetail.value = null;
  loadingDetail.value = false;
}

async function loadNodeDetail(nodeId: string) {
  const seq = ++detailSeq;
  loadingDetail.value = true;
  bannerError.value = '';
  try {
    const detail = await api<KnowledgeNodeDetail>(basePath.value + '/items/' + nodeId);
    if (seq !== detailSeq || !alive) return;
    selectedDetail.value = detail;
  } catch (cause) {
    if (seq === detailSeq && alive) bannerError.value = message(cause);
  } finally {
    if (seq === detailSeq && alive) loadingDetail.value = false;
  }
}

function selectRoot() {
  rightView.value = 'browse';
  selectedNodeId.value = null;
  clearNodeDetail();
  highlightText.value = '';
  sourceExcerpt.value = '';
  hitHintVisible.value = false;
}

function selectNode(node: KnowledgeNode, highlight = '', excerpt = '') {
  if (selectedNodeId.value !== node.id) clearNodeDetail();
  selectedNodeId.value = node.id;
  rightView.value = 'browse';
  treeRef.value?.ensureExpanded(node.node_type === 'folder' ? node.id : node.parent_id);
  highlightText.value = highlight;
  sourceExcerpt.value = excerpt;
  hitHintVisible.value = Boolean(highlight || excerpt);
  if (node.node_type === 'folder') return;

  if (node.node_type === 'doc') prepareDocEditor();
  else if (!selectedDetail.value && canPreviewWithoutDetail(node.ext)) {
    selectedDetail.value = { ...node, content_json: null, content_md: null };
  }
  void loadNodeDetail(node.id);
}

function selectBreadcrumb(id: string | null) {
  if (!id) {
    selectRoot();
    return;
  }
  const node = nodeMap.value.get(id);
  if (node) selectNode(node);
}

function openHitNode(nodeId: string, highlight = '', excerpt = '') {
  searchModalOpen.value = false;
  const node = nodeMap.value.get(nodeId);
  if (!node) {
    bannerError.value = '目标文件可能已被删除或移动，正在刷新目录树。';
    void refreshTree();
    return;
  }
  selectNode(node, highlight, excerpt);
  void treeRef.value?.locateNode(node.id);
}

async function createDoc(parentId: string | null) {
  bannerError.value = '';
  try {
    const created = await api<KnowledgeNode>(basePath.value + '/docs', 'POST', {
      name: '未命名文档',
      parentId
    });
    nodes.value = [created, ...nodes.value];
    treeRef.value?.ensureExpanded(parentId);
    selectNode(created);
  } catch (cause) {
    bannerError.value = message(cause);
  }
}

function openCreateFolder(parentId: string | null) {
  dialogMode.value = 'create-folder';
  dialogNode.value = null;
  dialogParentId.value = parentId;
  dialogInput.value = '';
  dialogError.value = '';
}

function openRename(node: KnowledgeNode) {
  dialogMode.value = 'rename';
  dialogNode.value = node;
  dialogInput.value = node.name;
  dialogError.value = '';
}

function openMove(node: KnowledgeNode) {
  dialogMode.value = 'move';
  dialogNode.value = node;
  dialogMoveTarget.value = node.parent_id ?? '';
  dialogError.value = '';
}

function closeDialog() {
  dialogMode.value = null;
  dialogNode.value = null;
  dialogError.value = '';
}

async function submitDialog() {
  if (dialogBusy.value || !dialogMode.value) return;
  dialogBusy.value = true;
  dialogError.value = '';
  try {
    if (dialogMode.value === 'create-folder') {
      const name = dialogInput.value.trim();
      if (!name) {
        dialogError.value = '请输入文件夹名称。';
        return;
      }
      const created = await api<KnowledgeNode>(basePath.value + '/folders', 'POST', {
        name,
        parentId: dialogParentId.value
      });
      nodes.value = [created, ...nodes.value];
      treeRef.value?.ensureExpanded(dialogParentId.value);
      selectNode(created);
      closeDialog();
      return;
    }

    if (dialogMode.value === 'rename' && dialogNode.value) {
      const name = dialogInput.value.trim();
      if (!name) {
        dialogError.value = '名称不能为空。';
        return;
      }
      const updated = await api<KnowledgeNode>(
        basePath.value + '/items/' + dialogNode.value.id,
        'PATCH',
        { name }
      );
      patchNodeInList(updated);
      closeDialog();
      return;
    }

    if (dialogMode.value === 'move' && dialogNode.value) {
      const targetParentId = dialogMoveTarget.value || null;
      await moveNode(dialogNode.value.id, targetParentId);
      closeDialog();
    }
  } catch (cause) {
    dialogError.value = message(cause);
  } finally {
    dialogBusy.value = false;
  }
}

function patchNodeInList(updated: KnowledgeNode) {
  nodes.value = nodes.value.map((n) => (n.id === updated.id ? updated : n));
  if (selectedDetail.value?.id === updated.id) {
    selectedDetail.value = { ...selectedDetail.value, ...updated };
  }
}

async function moveNode(nodeId: string, targetFolderId: string | null) {
  bannerError.value = '';
  try {
    const updated = await api<KnowledgeNode>(
      basePath.value + '/items/' + nodeId,
      'PATCH',
      { parentId: targetFolderId }
    );
    patchNodeInList(updated);
    treeRef.value?.ensureExpanded(targetFolderId);
  } catch (cause) {
    bannerError.value = message(cause);
  }
}

async function deleteNode(node: KnowledgeNode) {
  const tip = node.node_type === 'folder'
    ? `确定删除文件夹「${node.name}」及其内部全部文件、索引和文档 Agent 对话吗？此操作不可恢复。`
    : node.node_type === 'doc'
      ? `确定删除「${node.name}」？文档的 Agent 对话也会一并删除。`
      : `确定删除「${node.name}」及其向量索引吗？`;
  if (!window.confirm(tip)) return;
  bannerError.value = '';
  try {
    await api(basePath.value + '/items/' + node.id, 'DELETE');
    await refreshTree();
  } catch (cause) {
    bannerError.value = message(cause);
  }
}

async function reindexNode(node: KnowledgeNode) {
  bannerError.value = '';
  try {
    const updated = await api<KnowledgeNode>(basePath.value + '/items/' + node.id + '/reindex', 'POST', {});
    patchNodeInList(updated);
  } catch (cause) {
    bannerError.value = message(cause);
  }
}

function triggerUpload(parentId: string | null) {
  uploadTargetFolderId.value = parentId;
  filePicker.value?.click();
}

async function onFilePicked(event: Event) {
  const input = event.target as HTMLInputElement;
  const list = [...(input.files ?? [])];
  input.value = '';
  if (!list.length) return;
  await uploadFilesToFolder(uploadTargetFolderId.value, list);
}

async function uploadFilesToFolder(folderId: string | null, fileList: File[]) {
  if (!fileList.length) return;
  if (!uploading.value) uploadTasks.value = [];
  clearTimeout(dismissUploadTimer);
  bannerError.value = '';
  const errors: string[] = [];
  const pending = fileList.flatMap((file) => {
    if (file.size > maxUploadSize) {
      errors.push(`${file.name} 超过 30 MB 限制。`);
      return [];
    }
    const task = reactive<UploadTask>({
      name: file.name, size: file.size, sent: 0, speed: 0, lastProgressAt: 0, state: 'queued'
    });
    return [{ file, task }];
  });
  uploadTasks.value.push(...pending.map(({ task }) => task));
  let lastUploaded: KnowledgeNode | null = null;
  for (const { file, task } of pending) {
    if (!alive) return;
    task.state = 'sending';
    let sampleAt = performance.now();
    let sampleBytes = 0;
    try {
      const params = new URLSearchParams({ name: file.name });
      if (folderId) params.set('parentId', folderId);
      const saved = await uploadFile<KnowledgeNode>(basePath.value + '/files?' + params.toString(), file, (bytes, sent) => {
        task.sent = Math.min(bytes, task.size);
        const now = performance.now();
        task.lastProgressAt = now;
        if (now - sampleAt >= 250) {
          task.speed = (task.sent - sampleBytes) * 1000 / (now - sampleAt);
          sampleBytes = task.sent;
          sampleAt = now;
        }
        if (sent) task.state = 'processing';
      });
      if (!alive) return;
      task.state = 'done';
      task.sent = task.size;
      nodes.value = [saved, ...nodes.value.filter((item) => item.id !== saved.id)];
      lastUploaded = saved;
    } catch (cause) {
      if (!alive) return;
      task.state = 'failed';
      errors.push(`${file.name}：${message(cause)}`);
    }
  }
  if (folderId) treeRef.value?.ensureExpanded(folderId);
  if (lastUploaded && fileList.length === 1 && rightView.value === 'browse') {
    selectNode(lastUploaded);
  }
  if (errors.length) bannerError.value = [bannerError.value, ...errors].filter(Boolean).join('\n');
}

function openSearchScope(folderId: string | null, query = '') {
  searchScopeFolderId.value = folderId;
  searchModalQuery.value = query;
  searchModalOpen.value = true;
}

function onGlobalKeydown(event: KeyboardEvent) {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    openSearchScope(null);
  }
}

function startSplitDrag(event: PointerEvent) {
  draggingSplit.value = true;
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
}

function moveSplitDrag(event: PointerEvent) {
  if (!draggingSplit.value) return;
  sidebarWidth.value = Math.min(460, Math.max(220, Math.round(event.clientX)));
}

function endSplitDrag() {
  draggingSplit.value = false;
}

watch(() => props.projectId, () => {
  selectedNodeId.value = null;
  clearNodeDetail();
  searchScopeFolderId.value = null;
  rightView.value = 'browse';
  loading.value = true;
  void refreshTree();
});

onMounted(() => {
  void refreshTree();
  window.addEventListener('keydown', onGlobalKeydown);
  pollTimer = setInterval(() => {
    if (hasPendingTasks.value) void refreshTree();
  }, 4000);
});

onUnmounted(() => {
  alive = false;
  window.removeEventListener('keydown', onGlobalKeydown);
  clearInterval(pollTimer);
  clearInterval(uploadTimer);
  clearTimeout(dismissUploadTimer);
});
</script>

<template>
  <main
    class="kb-workspace"
    :class="{ 'is-resizing': draggingSplit }"
    :style="{ '--kb-sidebar-width': sidebarWidth + 'px' }"
  >
    <Teleport to="body">
      <aside v-if="uploadTasks.length" class="kb-upload-notice" aria-label="文件上传">
        <header class="kb-upload-heading">
          <UploadCloud v-if="uploading" :size="19" aria-hidden="true" />
          <CircleAlert v-else-if="failedUploadCount" :size="19" class="danger-text" aria-hidden="true" />
          <CircleCheck v-else :size="19" class="kb-upload-success" aria-hidden="true" />
          <strong role="status">{{ uploadHeading }}</strong>
          <button v-if="!uploading" class="icon" type="button" aria-label="关闭上传提示" @click="uploadTasks = []">
            <X :size="16" />
          </button>
        </header>
        <div v-if="currentUpload" class="kb-upload-transfer">
          <div class="kb-upload-status">
            <span v-if="currentUpload.state === 'processing'">传输完成，服务器正在处理…</span>
            <strong v-else>{{ formatUploadBytes(uploadSpeed) }}/s</strong>
            <span>{{ formatUploadBytes(transferredBytes) }} / {{ formatUploadBytes(uploadTotal) }}</span>
          </div>
          <progress :value="transferredBytes" :max="uploadTotal || 1" aria-label="文件上传进度"></progress>
          <div class="kb-upload-file" :title="currentUpload.name">{{ currentUpload.name }}</div>
        </div>
        <div v-if="uploadTasks.length > 1 || !uploading" class="kb-upload-summary">
          已上传 {{ uploadedCount }} / {{ uploadTasks.length }} 个文件<span v-if="failedUploadCount">，{{ failedUploadCount }} 个失败</span>
        </div>
      </aside>
    </Teleport>
    <input
      ref="filePicker"
      type="file"
      multiple
      hidden
      @change="onFilePicked"
    >

    <KnowledgeTree
      ref="treeRef"
      :nodes="nodes"
      :selected-id="selectedNodeId"
      :selected-folder-id="activeFolderId"
      :uploading="uploading"
      @select-root="selectRoot"
      @select-node="selectNode"
      @create-folder="openCreateFolder"
      @create-doc="createDoc"
      @trigger-upload="triggerUpload"
      @drop-files="uploadFilesToFolder"
      @move-node="moveNode"
      @open-rename="openRename"
      @open-move="openMove"
      @delete-node="deleteNode"
      @reindex-node="reindexNode"
      @search-scope="openSearchScope"
    />

    <div
      class="workspace-divider kb-divider"
      role="separator"
      aria-orientation="vertical"
      aria-label="调整目录树宽度"
      @pointerdown="startSplitDrag"
      @pointermove="moveSplitDrag"
      @pointerup="endSplitDrag"
      @pointercancel="endSplitDrag"
    ></div>

    <section class="kb-main">
      <header class="kb-main-head">
        <nav class="kb-breadcrumbs" aria-label="当前路径">
          <template v-for="(crumb, idx) in breadcrumbs" :key="(crumb.id ?? 'root') + idx">
            <ChevronRight v-if="idx > 0" :size="14" class="kb-crumb-sep" />
            <button
              type="button"
              class="kb-crumb-btn"
              :class="{ current: idx === breadcrumbs.length - 1 }"
              :title="crumb.name"
              @click="selectBreadcrumb(crumb.id)"
            >
              <Folder v-if="idx === 0" :size="14" />
              <span>{{ crumb.name }}</span>
            </button>
          </template>
        </nav>

        <div class="kb-head-right">
          <button v-if="rightView === 'browse' && hasDocumentAgent(selectedDetail)" type="button" class="quiet"
            :aria-pressed="docAgentOpen" @click="docAgentOpen = !docAgentOpen"><Sparkles :size="14" /> Agent</button>
          <div class="kb-view-switch" role="tablist" aria-label="知识库主视图">
            <button type="button" :aria-pressed="rightView === 'browse'" @click="rightView = 'browse'">
              文件与编辑
            </button>
            <button
              type="button"
              :aria-pressed="rightView === 'ai'"
              @click="rightView = 'ai'; aiSubTab = 'qa'; searchScopeFolderId = activeFolderId"
            >
              <Sparkles :size="14" /> AI 问答
            </button>
          </div>

          <button
            type="button"
            class="kb-search-trigger"
            title="搜索知识库 (Ctrl+K)"
            aria-label="搜索知识库"
            @click="openSearchScope(null)"
          >
            <Search :size="16" />
          </button>
        </div>
      </header>

      <div v-if="bannerError" class="kb-banner-error" role="alert">
        <CircleAlert :size="15" />
        <span>{{ bannerError }}</span>
        <button type="button" class="icon" aria-label="关闭提示" @click="bannerError = ''">
          <X :size="14" />
        </button>
      </div>

      <div v-if="!mineruEnabled && rightView === 'browse'" class="kb-banner-info">
        <span>未配置 MinerU。PDF 解析和图片 OCR 需要 MinerU。</span>
      </div>

      <div class="kb-main-body">
        <KnowledgeSearchQa
          v-if="rightView === 'ai'"
          :project-id="projectId"
          :nodes="nodes"
          :scope-folder-id="searchScopeFolderId"
          :initial-query="aiInitialQuery"
          :initial-sub-tab="aiSubTab"
          :embedding-enabled="embeddingEnabled"
          :rerank-enabled="rerankEnabled"
          :models="models"
          :selected-model="selectedModel"
          :chats="chats"
          :selected-chat="selectedChat"
          :history="history"
          :loading-chat="loadingChat"
          :sending="sending"
          :stopping="stopping"
          :creating-chat="creatingChat"
          :active-generation="activeGeneration"
          :workspace-error="workspaceError"
          @update:scope-folder-id="searchScopeFolderId = $event"
          @update:selected-model="emit('update:selectedModel', $event)"
          @open-hit="openHitNode"
          @select-chat="openKnowledgeChat"
          @create-chat="emit('create-chat')"
          @chat-changed="onChatChanged"
          @send-question="(p, fid, rm) => emit('send-question', p, fid, rm)"
          @stop-generation="emit('stop-generation')"
          @show-models="emit('show-models')"
        />

        <KnowledgeViewStatus v-else-if="loading || (loadingDetail && !selectedDetail)" />

        <div v-else-if="selectedDetail && hasDocumentAgent(selectedDetail)" class="kb-document-workspace">
        <KnowledgeHtmlPane v-if="isHtmlReport(selectedDetail)" :key="selectedDetail.id"
          :project-id="projectId" :node="selectedDetail" :agent-busy="docAgentBusy" @ask-selection="openSelectionAgent" @reindex="reindexNode" />
        <KnowledgeDocEditor v-else
          ref="docEditorRef"
          :key="selectedDetail.id"
          :project-id="projectId"
          :node="selectedDetail"
          :highlight-text="highlightText"
          :source-excerpt="sourceExcerpt"
          :hit-hint-visible="hitHintVisible"
          :agent-busy="docAgentBusy"
          @dismiss-hit-hint="hitHintVisible = false"
          @saved="patchNodeInList"
          @reindex="reindexNode"
          @ask-selection="openSelectionAgent"
        />
        <aside v-if="docAgentOpen" class="kb-document-agent" aria-label="文档 Agent">
          <KnowledgeSearchQa
            ref="docAgentRef"
            :key="selectedDetail.id"
            :project-id="projectId" :nodes="nodes" :scope-folder-id="selectedDetail.parent_id"
            :document-name="selectedDetail.name" initial-sub-tab="qa"
            :document-selection="docAgentSelection"
            :embedding-enabled="embeddingEnabled" :rerank-enabled="rerankEnabled"
            :models="models" :selected-model="selectedModel"
            :chats="[]" :selected-chat="selectedChat" :history="selectedChat === selectedDetail.id ? history : []"
            :loading-chat="loadingChat || selectedChat !== selectedDetail.id" :sending="sending || docAgentPreparing" :stopping="stopping"
            :creating-chat="creatingChat" :active-generation="activeGeneration" :workspace-error="workspaceError"
            :attachment-pending="attachmentPending"
            :has-ready-image="hasReadyImage"
            @update:selected-model="emit('update:selectedModel', $event)"
            @select-chat="openKnowledgeChat" @chat-changed="onChatChanged"
            @send-question="sendDocumentQuestion" @stop-generation="emit('stop-generation')"
            @show-models="emit('show-models')" @open-hit="openHitNode"
            @clear-selection="docAgentSelection = undefined"
            @paste-attachments="emit('paste-attachments', $event)"
            @open-attachment="emit('open-attachment', $event)"
          >
            <template #attachments><slot name="document-attachments" /></template>
          </KnowledgeSearchQa>
        </aside>
        </div>

        <KnowledgeFilePreview
          v-else-if="selectedDetail && selectedDetail.node_type === 'file'"
          :key="selectedDetail.id"
          :project-id="projectId"
          :node="selectedDetail"
          :loading-detail="loadingDetail"
          :highlight-text="highlightText"
          :source-excerpt="sourceExcerpt"
          :hit-hint-visible="hitHintVisible"
          @dismiss-hit-hint="hitHintVisible = false"
          @reindex="reindexNode"
        />

        <KnowledgeFolderView
          v-else
          :folder-id="activeFolderId"
          :folder-name="activeFolderName"
          :items="currentFolderChildren"
          :uploading="uploading"
          @open-node="selectNode"
          @create-doc="createDoc"
          @create-folder="openCreateFolder"
          @trigger-upload="triggerUpload"
          @drop-files="uploadFilesToFolder"
          @open-rename="openRename"
          @delete-node="deleteNode"
          @reindex-node="reindexNode"
          @search-here="openSearchScope($event)"
        />
      </div>
    </section>

    <KnowledgeSearchModal
      :open="searchModalOpen"
      :project-id="projectId"
      :nodes="nodes"
      :scope-folder-id="searchScopeFolderId"
      :initial-query="searchModalQuery"
      :embedding-enabled="embeddingEnabled"
      :rerank-enabled="rerankEnabled"
      :selected-model="selectedModel"
      @close="searchModalOpen = false"
      @update:scope-folder-id="searchScopeFolderId = $event"
      @select-hit="openHitNode"
    />

    <div v-if="dialogMode" class="modal-overlay" @click.self="closeDialog">
      <form class="dialog" @submit.prevent="submitDialog">
        <div class="dialog-heading">
          <h2>
            {{
              dialogMode === 'create-folder' ? '新建文件夹' :
              dialogMode === 'rename' ? '重命名' : '移动到目标文件夹'
            }}
          </h2>
          <button type="button" class="icon" aria-label="关闭弹窗" @click="closeDialog">
            <X :size="17" />
          </button>
        </div>

        <p v-if="dialogError" class="error" role="alert">{{ dialogError }}</p>

        <label v-if="dialogMode === 'create-folder' || dialogMode === 'rename'">
          {{ dialogMode === 'create-folder' ? '文件夹名称' : '新名称' }}
          <input
            v-model.trim="dialogInput"
            type="text"
            required
            maxlength="180"
            autofocus
            :placeholder="dialogMode === 'create-folder' ? '例如：奇人奇法 / 产品文档' : '请输入新名称'"
          >
        </label>

        <label v-else-if="dialogMode === 'move'">
          选择目标目录
          <select v-model="dialogMoveTarget">
            <option value="">根目录（我的文件夹）</option>
            <option v-for="opt in moveFolderOptions" :key="opt.id" :value="opt.id">{{ opt.label }}</option>
          </select>
        </label>

        <div class="dialog-actions">
          <button type="button" @click="closeDialog">取消</button>
          <button type="submit" class="primary" :disabled="dialogBusy">
            {{ dialogBusy ? '处理中…' : '确定' }}
          </button>
        </div>
      </form>
    </div>
  </main>
</template>
