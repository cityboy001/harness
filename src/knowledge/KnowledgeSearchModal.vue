<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';
import KnowledgeImageThumbnail from './KnowledgeImageThumbnail.vue';
import {
  Clock, FileCode, FilePenLine, FileSpreadsheet, FileText, Folder,
  Image as ImageIcon, Layers, LoaderCircle, Presentation, Search, Sparkles, X
} from 'lucide-vue-next';
import {
  api, message, pastedImage, searchKnowledgeImage, type KnowledgeNode, type KnowledgeQuickSearchResponse, type KnowledgeSearchResponse
} from '../api';

type CategoryKey = 'all' | 'doc' | 'pdf' | 'ppt' | 'excel' | 'image' | 'other';

interface DisplaySearchItem {
  nodeId: string;
  name: string;
  nodeType: 'folder' | 'doc' | 'file';
  ext: string | null;
  folderPath: string;
  updated: number | null;
  snippet: string;
  highlight: string;
  aiScore?: number;
  sourceExcerpt?: string;
  category: Exclude<CategoryKey, 'all'>;
}

const props = defineProps<{
  open: boolean;
  projectId: string;
  nodes: KnowledgeNode[];
  scopeFolderId: string | null;
  initialQuery?: string;
  embeddingEnabled: boolean;
  rerankEnabled: boolean;
  selectedModel: string;
}>();

const emit = defineEmits<{
  close: [];
  'update:scopeFolderId': [folderId: string | null];
  'select-hit': [nodeId: string, highlight: string, excerpt?: string];
}>();

const inputRef = ref<HTMLInputElement>();
const listRef = ref<HTMLElement>();

const query = ref('');
const imageQuery = ref<File>();
const activeCategory = ref<CategoryKey>('all');
const activeIndex = ref(0);
const searchMode = ref<'quick' | 'ai'>('quick');
const loading = ref(false);
const errorText = ref('');
const scopedCount = ref(0);
const rawItems = ref<DisplaySearchItem[]>([]);

let debounceTimer: ReturnType<typeof setTimeout> | undefined;
let requestSeq = 0;

const basePath = computed(() => 'projects/' + props.projectId + '/knowledge');
const canAiSearch = computed(() => props.embeddingEnabled && (props.rerankEnabled || Boolean(props.selectedModel)));
const nodeMap = computed(() => new Map(props.nodes.map((n) => [n.id, n])));

const folderOptions = computed(() => {
  const byParent = new Map<string, KnowledgeNode[]>();
  for (const node of props.nodes) {
    if (node.node_type !== 'folder') continue;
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

function classifyFile(nodeType: 'folder' | 'doc' | 'file', ext: string | null): Exclude<CategoryKey, 'all'> {
  if (nodeType === 'doc') return 'doc';
  const e = (ext ?? '').toLowerCase();
  if (e === '.pdf') return 'pdf';
  if (e === '.pptx') return 'ppt';
  if (['.docx', '.md', '.txt'].includes(e)) return 'doc';
  if (['.xlsx', '.csv', '.tsv'].includes(e)) return 'excel';
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'].includes(e)) return 'image';
  return 'other';
}

const categoryDefs: Array<{ key: CategoryKey; label: string; icon: unknown }> = [
  { key: 'all', label: '全部', icon: Layers },
  { key: 'doc', label: '文档', icon: FilePenLine },
  { key: 'pdf', label: 'PDF', icon: FileText },
  { key: 'ppt', label: 'PPT', icon: Presentation },
  { key: 'excel', label: '表格', icon: FileSpreadsheet },
  { key: 'image', label: '图片', icon: ImageIcon },
  { key: 'other', label: '其他', icon: FileCode }
];

const categoryCounts = computed<Record<CategoryKey, number>>(() => {
  const counts: Record<CategoryKey, number> = {
    all: rawItems.value.length,
    doc: 0,
    pdf: 0,
    ppt: 0,
    excel: 0,
    image: 0,
    other: 0
  };
  for (const item of rawItems.value) {
    counts[item.category] += 1;
  }
  return counts;
});

const filteredItems = computed(() => {
  if (activeCategory.value === 'all') return rawItems.value;
  return rawItems.value.filter((item) => item.category === activeCategory.value);
});

watch(filteredItems, (list) => {
  if (!list.length) {
    activeIndex.value = 0;
  } else if (activeIndex.value >= list.length) {
    activeIndex.value = 0;
  }
});

function itemIcon(item: DisplaySearchItem) {
  if (item.nodeType === 'doc') return FilePenLine;
  if (item.category === 'pdf') return FileText;
  if (item.category === 'ppt') return Presentation;
  if (item.category === 'excel') return FileSpreadsheet;
  if (item.category === 'image') return ImageIcon;
  if (item.category === 'other') return FileCode;
  return FileText;
}

function itemTypeLabel(item: DisplaySearchItem) {
  if (item.nodeType === 'doc') return '在线文档';
  const e = (item.ext ?? '').toLowerCase();
  if (e === '.pdf') return 'PDF';
  if (e === '.pptx') return 'PPT';
  if (e === '.docx') return 'Word';
  if (e === '.xlsx') return 'Excel';
  if (e === '.md') return 'Markdown';
  if (e === '.txt') return '文本';
  if (item.category === 'image') return '图片';
  return e ? e.slice(1).toUpperCase() : '文件';
}

function formatUpdated(ts: number | null) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const time = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  if (d.getFullYear() === now.getFullYear()) {
    return `${month}月${day}日 ${time}`;
  }
  return `${d.getFullYear()}/${month}/${day}`;
}

function splitHighlight(text: string): Array<{ text: string; hit: boolean }> {
  const source = String(text ?? '');
  const q = query.value.trim();
  if (!q || !source) return [{ text: source, hit: false }];

  const tokens = Array.from(
    new Set(
      [q, ...q.split(/[\s,，。；;、/|]+/).filter((t) => t.length >= 2)]
        .map((t) => t.trim())
        .filter(Boolean)
    )
  ).sort((a, b) => b.length - a.length);

  if (!tokens.length) return [{ text: source, hit: false }];
  const escaped = tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(${escaped.join('|')})`, 'gi');
  const parts: Array<{ text: string; hit: boolean }> = [];
  let lastIndex = 0;
  for (const match of source.matchAll(re)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      parts.push({ text: source.slice(lastIndex, idx), hit: false });
    }
    if (match[0]) {
      parts.push({ text: match[0], hit: true });
    }
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < source.length) {
    parts.push({ text: source.slice(lastIndex), hit: false });
  }
  return parts.length ? parts : [{ text: source, hit: false }];
}

async function runQuickSearch() {
  const seq = ++requestSeq;
  searchMode.value = 'quick';
  loading.value = true;
  errorText.value = '';
  try {
    const params = new URLSearchParams();
    const q = query.value.trim();
    if (q) params.set('q', q);
    if (props.scopeFolderId) params.set('folderId', props.scopeFolderId);
    const data = await api<KnowledgeQuickSearchResponse>(
      basePath.value + '/quick-search' + (params.toString() ? '?' + params.toString() : '')
    );
    if (seq !== requestSeq) return;
    scopedCount.value = data.scopedCount;
    rawItems.value = data.results.map((item) => ({
      nodeId: item.nodeId,
      name: item.name,
      nodeType: item.nodeType,
      ext: item.ext,
      folderPath: item.folderPath,
      updated: item.updated,
      snippet: item.snippet,
      highlight: item.highlight,
      category: classifyFile(item.nodeType, item.ext)
    }));
    activeIndex.value = 0;
  } catch (cause) {
    if (seq === requestSeq) errorText.value = message(cause);
  } finally {
    if (seq === requestSeq) loading.value = false;
  }
}

async function runAiSearch() {
  const q = query.value.trim();
  const image = imageQuery.value;
  if (!image && (!q || !canAiSearch.value)) return;
  if (debounceTimer) clearTimeout(debounceTimer);
  const seq = ++requestSeq;
  searchMode.value = 'ai';
  loading.value = true;
  errorText.value = '';
  try {
    const data = image ? await searchKnowledgeImage(props.projectId, props.scopeFolderId, image)
      : await api<KnowledgeSearchResponse>(basePath.value + '/search', 'POST', {
      query: q,
      folderId: props.scopeFolderId,
      modelId: props.selectedModel
    });
    if (seq !== requestSeq) return;
    scopedCount.value = data.scopedCount;
    rawItems.value = data.results.map((item) => {
      const node = nodeMap.value.get(item.nodeId);
      const firstMatch = item.matches[0];
      return {
        nodeId: item.nodeId,
        name: item.name,
        nodeType: item.nodeType,
        ext: item.ext,
        folderPath: item.folderPath,
        updated: node?.updated ?? null,
        snippet: firstMatch?.excerpt || firstMatch?.reason || '',
        highlight: firstMatch?.highlight || q,
        aiScore: item.score,
        sourceExcerpt: firstMatch?.excerpt,
        category: classifyFile(item.nodeType, item.ext)
      };
    });
    activeIndex.value = 0;
  } catch (cause) {
    if (seq === requestSeq) errorText.value = message(cause);
  } finally {
    if (seq === requestSeq) loading.value = false;
  }
}

function onPaste(event: ClipboardEvent) {
  const image = pastedImage(event);
  if (!image) return;
  event.preventDefault();
  imageQuery.value = image;
  activeCategory.value = 'all';
  query.value = '';
  rawItems.value = [];
  void runAiSearch();
}

function scheduleQuickSearch() {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    void runQuickSearch();
  }, 160);
}

function clearQuery() {
  imageQuery.value = undefined;
  query.value = '';
  void runQuickSearch();
  void nextTick(() => inputRef.value?.focus());
}

function selectItem(item: DisplaySearchItem) {
  emit('select-hit', item.nodeId, item.highlight || query.value.trim(), item.sourceExcerpt);
  emit('close');
}

function scrollActiveIntoView() {
  void nextTick(() => {
    const activeEl = listRef.value?.querySelector<HTMLElement>('.kb-sm-item.is-active');
    activeEl?.scrollIntoView({ block: 'nearest' });
  });
}

function onModalKeydown(event: KeyboardEvent) {
  if (!props.open) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    emit('close');
    return;
  }
  const list = filteredItems.value;
  if (!list.length) return;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value + 1) % list.length;
    scrollActiveIntoView();
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value - 1 + list.length) % list.length;
    scrollActiveIntoView();
  } else if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    const current = list[activeIndex.value];
    if (current) selectItem(current);
  }
}

watch(
  () => props.open,
  async (isOpen) => {
    if (!isOpen) {
      requestSeq++;
      if (debounceTimer) clearTimeout(debounceTimer);
      return;
    }
    imageQuery.value = undefined;
    activeCategory.value = 'all';
    activeIndex.value = 0;
    query.value = (props.initialQuery ?? '').trim();
    errorText.value = '';
    await nextTick();
    inputRef.value?.focus();
    inputRef.value?.select();
    void runQuickSearch();
  }
);

watch(
  () => props.scopeFolderId,
  () => {
    if (!props.open) return;
    if (imageQuery.value || (searchMode.value === 'ai' && query.value.trim())) {
      void runAiSearch();
    } else {
      void runQuickSearch();
    }
  }
);

watch(query, () => {
  if (!props.open || (imageQuery.value && !query.value)) return;
  imageQuery.value = undefined;
  scheduleQuickSearch();
});

onUnmounted(() => {
  if (debounceTimer) clearTimeout(debounceTimer);
});
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="kb-sm-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="搜索知识库"
      @click.self="emit('close')"
      @keydown="onModalKeydown"
      @paste="onPaste"
    >
      <div class="kb-sm-dialog">
        <div class="kb-sm-head">
          <div class="kb-sm-input-wrap">
            <Search :size="17" class="kb-sm-search-icon" />
            <input
              ref="inputRef"
              v-model="query"
              type="text"
              class="kb-sm-input"
              :placeholder="imageQuery ? '已粘贴图片，也可输入文字切换搜索' : '搜索文件名、正文，或粘贴图片…'"
              aria-label="输入搜索关键词"
            >
            <button
              v-if="query || imageQuery"
              type="button"
              class="kb-sm-clear"
              title="清空关键词"
              aria-label="清空关键词"
              @click="clearQuery"
            >
              <X :size="15" />
            </button>
          </div>

          <div class="kb-sm-head-actions">
            <label class="kb-sm-scope" title="限定搜索目录">
              <Folder :size="14" />
              <select
                :value="scopeFolderId ?? ''"
                aria-label="限定搜索目录"
                @change="emit('update:scopeFolderId', ($event.target as HTMLSelectElement).value || null)"
              >
                <option value="">全部目录</option>
                <option v-for="opt in folderOptions" :key="opt.id" :value="opt.id">{{ opt.label }}</option>
              </select>
            </label>

            <button
              v-if="canAiSearch && query.trim()"
              type="button"
              class="kb-sm-ai-btn"
              :class="{ active: searchMode === 'ai' }"
              :disabled="loading"
              title="使用向量和关键词检索并按相关性排序"
              @click="runAiSearch"
            >
              <Sparkles :size="14" /> AI 语义
            </button>

            <button
              type="button"
              class="kb-sm-close"
              title="关闭 (Esc)"
              aria-label="关闭搜索弹窗"
              @click="emit('close')"
            >
              <X :size="16" />
            </button>
          </div>
        </div>

        <div class="kb-sm-body">
          <aside class="kb-sm-cats" aria-label="文件类型筛选">
            <button
              v-for="cat in categoryDefs"
              :key="cat.key"
              type="button"
              class="kb-sm-cat-btn"
              :class="{ active: activeCategory === cat.key }"
              @click="activeCategory = cat.key; activeIndex = 0"
            >
              <component :is="cat.icon" :size="15" class="kb-sm-cat-icon" />
              <span class="kb-sm-cat-label">{{ cat.label }}</span>
              <span class="kb-sm-cat-count">{{ categoryCounts[cat.key] }}</span>
            </button>
          </aside>

          <div ref="listRef" class="kb-sm-results">
            <div class="kb-sm-status-bar">
              <span v-if="loading" class="kb-sm-status-text">
                <LoaderCircle :size="13" class="spin" />
                {{ searchMode === 'ai' ? 'AI 语义检索中…' : '正在搜索…' }}
              </span>
              <span v-else-if="imageQuery || query.trim()" class="kb-sm-status-text">
                {{ imageQuery ? '相似图片' : searchMode === 'ai' ? 'AI 语义匹配' : '共找到' }}
                <strong>{{ filteredItems.length }}</strong> 份文件
                <template v-if="activeCategory !== 'all'">（总命中 {{ rawItems.length }} 份）</template>
              </span>
              <span v-else class="kb-sm-status-text">
                最近更新文件（范围内共 {{ scopedCount }} 份）
              </span>
            </div>

            <p v-if="errorText" class="kb-sm-error" role="alert">{{ errorText }}</p>

            <div v-if="!loading && !filteredItems.length" class="kb-sm-empty">
              <Search :size="26" />
              <p v-if="imageQuery">未找到相似图片。</p>
              <p v-else-if="query.trim()">
                {{
                  activeCategory === 'all'
                    ? `未找到与「${query.trim()}」匹配的文件`
                    : `当前分类下无与「${query.trim()}」匹配的结果`
                }}
              </p>
              <p v-else>
                {{ activeCategory === 'all' ? '该目录下暂无可搜索的文件或文档' : '该分类下暂无文件' }}
              </p>
            </div>

            <ul v-else class="kb-sm-list" role="listbox" aria-label="搜索结果列表">
              <li
                v-for="(item, idx) in filteredItems"
                :key="item.nodeId"
                role="option"
                :aria-selected="idx === activeIndex"
                class="kb-sm-item"
                :class="{ 'is-active': idx === activeIndex }"
                @mouseenter="activeIndex = idx"
                @click="selectItem(item)"
              >
                <KnowledgeImageThumbnail
                  v-if="item.category === 'image'"
                  :project-id="projectId" :node-id="item.nodeId" :name="item.name"
                />
                <div v-else class="kb-sm-item-icon" :class="'cat-' + item.category">
                  <component :is="itemIcon(item)" :size="18" />
                </div>

                <div class="kb-sm-item-main">
                  <div class="kb-sm-item-title-row">
                    <span class="kb-sm-item-name">
                      <template v-for="(seg, sIdx) in splitHighlight(item.name)" :key="sIdx">
                        <mark v-if="seg.hit" class="kb-sm-mark">{{ seg.text }}</mark>
                        <template v-else>{{ seg.text }}</template>
                      </template>
                    </span>
                    <span class="kb-sm-type-pill" :class="'cat-' + item.category">
                      {{ itemTypeLabel(item) }}
                    </span>
                    <span v-if="typeof item.aiScore === 'number'" class="kb-sm-score-pill">
                      相关性 {{ item.aiScore }} 分
                    </span>
                  </div>

                  <p class="kb-sm-item-snippet">
                    <template v-if="item.snippet">
                      <template v-for="(seg, sIdx) in splitHighlight(item.snippet)" :key="sIdx">
                        <mark v-if="seg.hit" class="kb-sm-mark">{{ seg.text }}</mark>
                        <template v-else>{{ seg.text }}</template>
                      </template>
                    </template>
                    <span v-else-if="item.category !== 'image'" class="kb-sm-no-snippet">暂无正文内容预览</span>
                  </p>

                  <div class="kb-sm-item-meta">
                    <span class="kb-sm-meta-path">
                      <Folder :size="12" /> {{ item.folderPath }}
                    </span>
                    <span v-if="item.updated" class="kb-sm-meta-time">
                      <Clock :size="12" /> {{ formatUpdated(item.updated) }}
                    </span>
                  </div>
                </div>
              </li>
            </ul>
          </div>
        </div>

        <footer class="kb-sm-foot">
          <span>支持 <kbd>↑</kbd><kbd>↓</kbd> 键选择 · <kbd>Enter</kbd> 键打开并定位目录树 · <kbd>Esc</kbd> 关闭</span>
        </footer>
      </div>
    </div>
  </Teleport>
</template>
