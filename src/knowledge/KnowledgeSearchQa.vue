<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import KnowledgeImageThumbnail from './KnowledgeImageThumbnail.vue';
import AgentRunDetails from '../AgentRunDetails.vue';
import ChatSwitcher from '../ChatSwitcher.vue';
import QuoteReference from '../QuoteReference.vue';
import ChatAttachmentChips from '../ChatAttachmentChips.vue';
import ComposerContext from '../ComposerContext.vue';
import {
  CircleAlert, FileCode, FilePenLine, FileSpreadsheet, FileText, Folder,
  Image as ImageIcon, LoaderCircle, MessageSquare, Plus, Presentation,
  RotateCw, Search, Send, Settings2, Sparkles, Square
} from 'lucide-vue-next';
import {
  api, imageOnlyPrompt, message, pastedImage, searchKnowledgeImage, type Conversation, type KnowledgeNode,
  type KnowledgeSearchResponse, type Model, type ProjectChat, type KnowledgeDocumentSelection, type ChatChange, type ChatAttachment
} from '../api';

const props = defineProps<{
  projectId: string;
  nodes: KnowledgeNode[];
  scopeFolderId: string | null;
  initialQuery?: string;
  initialSubTab?: 'search' | 'qa';
  documentName?: string;
  documentSelection?: KnowledgeDocumentSelection;
  embeddingEnabled: boolean;
  rerankEnabled: boolean;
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
  attachmentPending?: boolean;
  hasReadyImage?: boolean;
}>();

const emit = defineEmits<{
  'update:scopeFolderId': [folderId: string | null];
  'update:selectedModel': [modelId: string];
  'open-hit': [nodeId: string, highlightText?: string, excerpt?: string];
  'select-chat': [chatId: string];
  'create-chat': [];
  'chat-changed': [change: ChatChange];
  'send-question': [prompt: string, folderId: string | null, retryModel?: string];
  'stop-generation': [];
  'show-models': [];
  'clear-selection': [];
  'paste-attachments': [event: ClipboardEvent];
  'open-attachment': [file: ChatAttachment];
}>();

const subTab = ref<'search' | 'qa'>(props.initialSubTab ?? 'search');
const searchQuery = ref(props.initialQuery ?? '');
const imageQuery = ref<File>();
const searching = ref(false);
const searchError = ref('');
const searchResult = ref<KnowledgeSearchResponse | null>(null);

const qaPrompt = ref('');
const qaInputRef = ref<HTMLTextAreaElement>();
defineExpose({ focusPrompt: () => qaInputRef.value?.focus() });
let pendingDocumentPrompt = '';
let pendingDocumentPreviousId: string | undefined;
let pendingDocumentSelection: KnowledgeDocumentSelection | undefined;
const threadRef = ref<HTMLElement>();
watch(() => props.selectedChat, () => {
  qaPrompt.value = '';
  pendingDocumentPrompt = '';
});
function onChatChanged(change: ChatChange) {
  if (change.kind !== 'rename') {
    qaPrompt.value = '';
    pendingDocumentPrompt = '';
    emit('clear-selection');
  }
  emit('chat-changed', change);
}

interface FolderOption {
  id: string;
  label: string;
}

const folderOptions = computed<FolderOption[]>(() => {
  const byParent = new Map<string, KnowledgeNode[]>();
  for (const node of props.nodes) {
    if (node.node_type !== 'folder') continue;
    const key = node.parent_id ?? '__root__';
    const list = byParent.get(key);
    if (list) list.push(node);
    else byParent.set(key, [node]);
  }
  const result: FolderOption[] = [];
  const walk = (parentKey: string, prefix: string) => {
    const items = byParent.get(parentKey) ?? [];
    for (const folder of items) {
      const label = prefix ? `${prefix} / ${folder.name}` : folder.name;
      result.push({ id: folder.id, label });
      walk(folder.id, label);
    }
  };
  walk('__root__', '');
  return result;
});

const currentScopeLabel = computed(() => {
  if (!props.scopeFolderId) return '全部目录（整个知识库）';
  return folderOptions.value.find((f) => f.id === props.scopeFolderId)?.label ?? '全部目录';
});

const activeModel = computed(() =>
  props.models.find((m) => m.id === props.selectedModel && m.available) ??
  props.models.find((m) => m.available) ??
  props.models[0]
);

const runningInAnotherChat = computed(() =>
  Boolean(props.activeGeneration && (props.activeGeneration.chat_id ?? '') !== props.selectedChat)
);

function iconForResult(nodeType: KnowledgeNode['node_type'], ext: string | null) {
  if (nodeType === 'doc') return FilePenLine;
  const e = (ext ?? '').toLowerCase();
  if (e === '.xlsx') return FileSpreadsheet;
  if (e === '.pptx') return Presentation;
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'].includes(e)) return ImageIcon;
  if (['.json', '.xml', '.yaml', '.yml', '.csv', '.tsv', '.log', '.md', '.txt'].includes(e)) return FileCode;
  return FileText;
}

async function runSearch() {
  const q = searchQuery.value.trim();
  const image = imageQuery.value;
  if ((!q && !image) || searching.value) return;
  searching.value = true;
  searchError.value = '';
  try {
    searchResult.value = image ? await searchKnowledgeImage(props.projectId, props.scopeFolderId, image)
      : await api<KnowledgeSearchResponse>(
      'projects/' + props.projectId + '/knowledge/search',
      'POST',
      {
        query: q,
        folderId: props.scopeFolderId,
        modelId: activeModel.value?.id
      }
    );
  } catch (cause) {
    searchError.value = message(cause);
  } finally {
    searching.value = false;
  }
}

function onSearchPaste(event: ClipboardEvent) {
  const image = pastedImage(event);
  if (!image) return;
  event.preventDefault();
  if (searching.value) return;
  imageQuery.value = image;
  searchQuery.value = '';
  searchResult.value = null;
  void runSearch();
}

function sendQa() {
  const q = qaPrompt.value.trim() || (props.hasReadyImage ? imageOnlyPrompt : '');
  if (!q || !activeModel.value?.available || props.sending || props.loadingChat || props.attachmentPending || Boolean(props.activeGeneration)) return;
  emit('send-question', q, props.scopeFolderId);
  if (props.documentName) {
    pendingDocumentPrompt = q;
    pendingDocumentPreviousId = props.history.at(-1)?.id;
    pendingDocumentSelection = props.documentSelection;
  } else qaPrompt.value = '';
}

watch(() => props.history.at(-1), (item) => {
  if (pendingDocumentPrompt && item && item.id !== pendingDocumentPreviousId && item.prompt === pendingDocumentPrompt) {
    if (qaPrompt.value.trim() === pendingDocumentPrompt) qaPrompt.value = '';
    pendingDocumentPrompt = '';
    if (item.document_selection && props.documentSelection === pendingDocumentSelection) emit('clear-selection');
    pendingDocumentSelection = undefined;
  }
});

function onQaKeydown(event: KeyboardEvent) {
  if (event.shiftKey || event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    sendQa();
  }
}

interface ParsedSource {
  source: number;
  name: string;
  folderPath: string;
  nodeId: string;
  snippet: string;
}

function parseAnswerWithSources(raw: string): { body: string; sources: ParsedSource[] } {
  const marker = '\n\n来源\n';
  const idx = raw.indexOf(marker);
  if (idx === -1) return { body: raw, sources: [] };
  const body = raw.slice(0, idx).trim();
  const tail = raw.slice(idx + marker.length).trim();
  const blocks = tail.split(/\n\n+/);
  const sources: ParsedSource[] = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    const head = lines[0] ?? '';
    const match = head.match(/^\[(\d+)\]\s+(.+?)\s+\((.+?)\)\s+\[\[node:([a-zA-Z0-9_-]+)\]\]$/);
    if (match) {
      sources.push({
        source: Number(match[1]),
        name: match[2],
        folderPath: match[3],
        nodeId: match[4],
        snippet: lines.slice(1).join('\n').trim()
      });
    }
  }
  return { body, sources };
}

watch(() => props.initialQuery, (next) => {
  if (next && next.trim()) {
    imageQuery.value = undefined;
    searchQuery.value = next.trim();
    subTab.value = 'search';
    void runSearch();
  }
});

watch([
  threadRef,
  () => props.history,
  () => props.history.length,
  () => props.selectedChat,
  () => props.loadingChat
], () => {
  if (subTab.value !== 'qa' || props.loadingChat) return;
  void nextTick(() => {
    if (threadRef.value) threadRef.value.scrollTop = threadRef.value.scrollHeight;
  });
});
</script>

<template>
  <div class="kb-search-qa">
    <div class="kb-sq-header">
      <strong v-if="documentName" class="kb-agent-heading"><Sparkles :size="15" /> 文档 Agent</strong>
      <div v-else class="kb-segmented">
        <button type="button" :aria-pressed="subTab === 'search'" @click="subTab = 'search'">
          <Search :size="14" /> 智能文件搜索
        </button>
        <button type="button" :aria-pressed="subTab === 'qa'" @click="subTab = 'qa'">
          <MessageSquare :size="14" /> 知识库 AI 问答
        </button>
      </div>

      <label v-if="!documentName" class="kb-scope-picker">
        <Folder :size="14" />
        <span>搜索目录范围</span>
        <select
          :value="scopeFolderId ?? ''"
          aria-label="限定搜索目录范围"
          @change="emit('update:scopeFolderId', ($event.target as HTMLSelectElement).value || null)"
        >
          <option value="">全部目录（整个知识库）</option>
          <option v-for="opt in folderOptions" :key="opt.id" :value="opt.id">{{ opt.label }}</option>
        </select>
      </label>

      <div class="kb-model-inline">
        <select
          :value="selectedModel"
          aria-label="选择检索与问答大模型"
          @change="emit('update:selectedModel', ($event.target as HTMLSelectElement).value)"
        >
          <option v-for="m in models" :key="m.id" :value="m.id">
            {{ m.name }}{{ m.available ? '' : '（未配置）' }}
          </option>
        </select>
        <button type="button" class="icon" title="配置模型" aria-label="配置模型" @click="emit('show-models')">
          <Settings2 :size="16" />
        </button>
      </div>
    </div>

    <div v-if="!embeddingEnabled && !documentName" class="kb-preview-alert" role="alert">
      <CircleAlert :size="15" />
      <span>尚未配置向量化服务（EMBEDDING_BASE_URL / EMBEDDING_API_KEY / EMBEDDING_MODEL），配置并重启后可启用向量语义检索。</span>
    </div>

    <!-- 智能文件搜索（向量 + 字面混合召回 + LLM 过滤） -->
    <div v-if="subTab === 'search'" class="kb-search-panel">
      <form class="kb-search-form" @submit.prevent="runSearch" @paste="onSearchPaste">
        <Search :size="18" class="kb-search-form-icon" />
        <input
          v-model="searchQuery"
          type="text"
          maxlength="500"
          :placeholder="imageQuery ? '已粘贴图片，也可输入文字切换搜索' : '输入关键词、自然语言问题，或粘贴图片…'"
          @input="imageQuery = undefined"
          aria-label="智能搜索知识库"
        >
        <button type="submit" class="primary" :disabled="searching || (!imageQuery && (!searchQuery.trim() || (!rerankEnabled && !activeModel?.available)))">
          <LoaderCircle v-if="searching" :size="15" class="spin" />
          <Sparkles v-else :size="15" />
          {{ searching ? 'RAG 检索与过滤中…' : '智能搜索' }}
        </button>
      </form>

      <p class="kb-search-hint">
        当前范围包括<strong>{{ currentScopeLabel }}</strong>及其子目录。按向量和关键词召回，{{ rerankEnabled ? '再由 Qwen 重排序模型评分' : '再由大模型筛选' }}。
      </p>

      <p v-if="searchError" class="error notice" role="alert">{{ searchError }}</p>

      <div v-if="searching" class="kb-search-loading">
        <LoaderCircle :size="24" class="spin" />
        <p>正在检索并按相关性排序…</p>
      </div>

      <div v-else-if="searchResult" class="kb-search-results">
        <div class="kb-search-summary">
          在 <strong>{{ searchResult.scopedCount }}</strong> 份已索引资料中召回
          <strong>{{ searchResult.candidateCount }}</strong> 条候选切片，筛选出
          <strong>{{ searchResult.results.length }}</strong> 份相关文件。
        </div>

        <div v-if="!searchResult.results.length" class="kb-preview-empty">
          <Search :size="28" />
          <p>未在「{{ currentScopeLabel }}」找到直接匹配的内容。</p>
        </div>

        <article
          v-for="file in searchResult.results"
          :key="file.nodeId"
          class="kb-hit-card"
        >
          <header class="kb-hit-head" @click="emit('open-hit', file.nodeId, file.matches[0]?.highlight, file.matches[0]?.excerpt)">
            <KnowledgeImageThumbnail
              v-if="file.nodeType === 'file' && ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'].includes((file.ext ?? '').toLowerCase())"
              :project-id="projectId" :node-id="file.nodeId" :name="file.name"
            />
            <component v-else :is="iconForResult(file.nodeType, file.ext)" :size="18" class="kb-tree-icon" :class="'type-' + file.nodeType" />
            <div class="kb-hit-title">
              <strong>{{ file.name }}</strong>
              <span class="meta">{{ file.folderPath }}</span>
            </div>
            <span class="kb-score-pill">相关性 {{ file.score }} 分</span>
          </header>

          <ul class="kb-hit-matches">
            <li
              v-for="m in file.matches"
              :key="m.chunkId"
              @click="emit('open-hit', file.nodeId, m.highlight, m.excerpt)"
            >
              <div v-if="m.heading?.trim() || m.reason?.trim()" class="kb-match-meta">
                <span v-if="m.heading" class="kb-match-heading">{{ m.heading }}</span>
                <span v-if="m.reason" class="kb-match-reason">AI 过滤说明：{{ m.reason }}</span>
              </div>
              <p v-if="m.highlight?.trim()" class="kb-match-highlight"><mark>{{ m.highlight }}</mark></p>
              <p v-if="m.excerpt?.trim() && m.excerpt !== m.highlight" class="kb-match-excerpt">{{ m.excerpt }}</p>
            </li>
          </ul>
        </article>
      </div>

      <div v-else class="kb-preview-empty">
        <Sparkles :size="28" />
        <p>输入任意文字或语义问题，支持跨 PDF、图片内容、Word、Excel、PPT 与自建文档精准查找。</p>
      </div>
    </div>

    <!-- 知识库 AI 问答（复用项目对话历史，限定目录范围） -->
    <div v-else class="kb-qa-panel">
      <div class="kb-qa-bar">
        <ChatSwitcher :project-id="projectId" :chats="chats" :selected-chat="selectedChat" :document-name="documentName"
          default-label="默认问答" select-label="切换问答会话" :creating-chat="creatingChat" :blocked="loadingChat || sending || Boolean(documentName && !history.length)"
          :active-generation="activeGeneration" @select-chat="emit('select-chat', $event)" @create-chat="emit('create-chat')"
          @changed="onChatChanged" />
        <span class="meta" :title="documentName">{{ documentName ? '当前文档：' : '资料检索范围：' }}<strong>{{ documentName || currentScopeLabel }}</strong></span>
      </div>

      <div ref="threadRef" class="kb-qa-thread" aria-live="polite">
        <p v-if="loadingChat" class="meta">正在加载对话…</p>
        <div v-else-if="!history.length" class="kb-preview-empty">
          <Sparkles :size="28" />
          <h3>{{ documentName ? '一起完善这篇文档' : `基于「${currentScopeLabel}」提问` }}</h3>
          <p>{{ documentName ? '可以让我润色、续写、修改段落或整理表格，修改会直接保存到左侧文档。' : '可以直接聊天或提问。需要查资料时会搜索所选目录及其子目录，并附上来源。' }}</p>
        </div>

        <div v-for="item in history" :key="item.id" class="message-pair">
          <div class="user-turn">
            <ChatAttachmentChips v-if="item.attachments?.length" :files="item.attachments" @open="emit('open-attachment', $event)" />
            <div class="user-message">
              <QuoteReference v-if="item.document_selection" class="message-reference"
                label="选中文字" :text="item.document_selection.text" />
              {{ item.prompt }}
            </div>
          </div>
          <div class="ai-message">
            <span class="ai-icon"><Sparkles :size="15" /></span>
            <div class="kb-ai-body">
              <span class="meta">{{ item.model_name }} · {{ item.state === 'running' ? '处理中' : item.state === 'failed' ? '失败' : item.state === 'stopped' ? '已停止' : '已回复' }}</span>
              <AgentRunDetails v-if="item.state === 'running' || item.agent_elapsed_ms != null || item.agent_events?.length || item.has_reasoning"
                :project-id="projectId" :item="item" />

              <div v-if="item.state === 'failed'" class="generation-error">
                <p class="danger-text" role="alert"><CircleAlert :size="15" /><span>{{ item.response }}</span></p>
                <button type="button" class="quiet retry" :disabled="Boolean(activeGeneration) || sending" @click="emit('send-question', item.prompt, scopeFolderId, item.model_id)">
                  <RotateCw :size="14" /> 重试
                </button>
              </div>

              <p v-else-if="item.state === 'running'" v-show="!item.agent_question" class="in-progress">
                <LoaderCircle :size="15" class="spin" /> {{ item.agent_progress || '正在处理你的请求…' }}
              </p>

              <template v-else-if="item.response">
                <p class="kb-answer-text">{{ parseAnswerWithSources(item.response).body }}</p>
                <div v-if="parseAnswerWithSources(item.response).sources.length" class="kb-answer-sources">
                  <strong>引用来源（点击直接打开预览）</strong>
                  <button
                    v-for="src in parseAnswerWithSources(item.response).sources"
                    :key="src.source + '-' + src.nodeId"
                    type="button"
                    class="kb-source-pill"
                    @click="emit('open-hit', src.nodeId, src.snippet)"
                  >
                    <span class="kb-source-num">[{{ src.source }}]</span>
                    <span class="kb-source-name">{{ src.name }}</span>
                    <span class="meta">{{ src.folderPath }}</span>
                  </button>
                </div>
              </template>
            </div>
          </div>
        </div>
      </div>

      <div class="kb-qa-composer-wrap">
        <p v-if="workspaceError" class="error notice" role="alert">{{ workspaceError }}</p>
        <form class="composer" @submit.prevent="sendQa">
          <textarea
            ref="qaInputRef"
            v-model="qaPrompt"
            rows="3"
            maxlength="6000"
            :placeholder="documentName ? '描述想如何修改这篇文档，或粘贴图片…' : `向「${currentScopeLabel}」提问…（Enter 发送，Shift+Enter 换行）`"
            aria-label="知识库问答输入"
            @keydown="onQaKeydown"
            @paste="documentName && emit('paste-attachments', $event)"
          ></textarea>
          <slot name="attachments" />
          <QuoteReference v-if="documentSelection" label="选中文字" :text="documentSelection.text"
            removable @remove="emit('clear-selection')" />
          <div class="composer-actions">
            <span class="meta">{{ documentName ? '直接编辑当前文档' : '按需检索所选目录' }}</span>
            <button v-if="activeGeneration && runningInAnotherChat" type="button" class="quiet" @click="emit('select-chat', activeGeneration.chat_id ?? '')">
              <LoaderCircle :size="14" class="spin" /> 查看正在生成的对话
            </button>
            <button v-else-if="activeGeneration" type="button" class="stop-generation" :disabled="stopping" @click="emit('stop-generation')">
              <Square :size="14" /> {{ stopping ? '正在停止…' : '停止' }}
            </button>
            <button v-else type="submit" class="primary send" :disabled="(!qaPrompt.trim() && !hasReadyImage) || !activeModel?.available || sending || loadingChat || attachmentPending">
              <Send :size="15" /> 发送
            </button>
          </div>
        </form>
        <ComposerContext :model="activeModel" :history="history" />
      </div>
    </div>
  </div>
</template>
