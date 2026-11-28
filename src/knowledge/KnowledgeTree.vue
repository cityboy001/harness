<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import {
  FilePenLine, FolderInput, FolderPlus, HardDrive, Pencil,
  Plus, RefreshCw, Search, Trash2, Upload
} from 'lucide-vue-next';
import type { KnowledgeNode } from '../api';
import KnowledgeTreeNode from './KnowledgeTreeNode.vue';

const props = defineProps<{
  nodes: KnowledgeNode[];
  selectedId: string | null;
  selectedFolderId: string | null;
  uploading: boolean;
}>();

const emit = defineEmits<{
  'select-root': [];
  'select-node': [node: KnowledgeNode];
  'create-folder': [parentId: string | null];
  'create-doc': [parentId: string | null];
  'trigger-upload': [parentId: string | null];
  'drop-files': [folderId: string | null, files: File[]];
  'move-node': [nodeId: string, targetFolderId: string | null];
  'open-rename': [node: KnowledgeNode];
  'open-move': [node: KnowledgeNode];
  'delete-node': [node: KnowledgeNode];
  'reindex-node': [node: KnowledgeNode];
  'search-scope': [folderId: string | null, query?: string];
}>();

const treeScrollRef = ref<HTMLElement>();
const quickSearch = ref('');
const expandedIds = ref<Set<string>>(new Set());
const dropTargetId = ref<string | null>(null);
const rootDropActive = ref(false);
const locatedId = ref<string | null>(null);
const menuState = ref<{ node: KnowledgeNode; x: number; y: number } | null>(null);
const addMenuState = ref<{ x: number; y: number } | null>(null);
let locateTimer: ReturnType<typeof setTimeout> | undefined;

const childrenByParent = computed(() => {
  const map = new Map<string, KnowledgeNode[]>();
  const filter = quickSearch.value.trim().toLowerCase();
  const matchedIds = new Set<string>();

  if (filter) {
    const byId = new Map(props.nodes.map((n) => [n.id, n]));
    for (const node of props.nodes) {
      if (node.name.toLowerCase().includes(filter)) {
        matchedIds.add(node.id);
        let cur = node.parent_id;
        while (cur) {
          matchedIds.add(cur);
          cur = byId.get(cur)?.parent_id ?? null;
        }
      }
    }
  }

  for (const node of props.nodes) {
    if (filter && !matchedIds.has(node.id)) continue;
    const key = node.parent_id ?? '__root__';
    const list = map.get(key);
    if (list) list.push(node);
    else map.set(key, [node]);
  }
  return map;
});

const rootNodes = computed(() => childrenByParent.value.get('__root__') ?? []);

const effectiveExpanded = computed(() => {
  if (!quickSearch.value.trim()) return expandedIds.value;
  // 筛选名称时自动展开全部命中路径文件夹
  const next = new Set(expandedIds.value);
  for (const node of props.nodes) {
    if (node.node_type === 'folder') next.add(node.id);
  }
  return next;
});

function toggleFolder(id: string) {
  const next = new Set(expandedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  expandedIds.value = next;
}

function ensureExpanded(folderId: string | null) {
  if (!folderId) return;
  const byId = new Map(props.nodes.map((n) => [n.id, n]));
  const next = new Set(expandedIds.value);
  let cur: string | null = folderId;
  while (cur) {
    next.add(cur);
    cur = byId.get(cur)?.parent_id ?? null;
  }
  expandedIds.value = next;
}

async function locateNode(nodeId: string) {
  const target = props.nodes.find((n) => n.id === nodeId);
  if (!target) return;
  if (quickSearch.value.trim()) {
    quickSearch.value = '';
  }
  ensureExpanded(target.node_type === 'folder' ? target.id : target.parent_id);
  await nextTick();
  const safeId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(nodeId)
    : nodeId.replace(/"/g, '\\"');
  const rowEl = treeScrollRef.value?.querySelector<HTMLElement>(`[data-node-id="${safeId}"]`);
  rowEl?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  locatedId.value = nodeId;
  if (locateTimer) clearTimeout(locateTimer);
  locateTimer = setTimeout(() => {
    if (locatedId.value === nodeId) locatedId.value = null;
  }, 1600);
}

defineExpose({ ensureExpanded, locateNode });

function openMenu(node: KnowledgeNode, event: MouseEvent) {
  addMenuState.value = null;
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  const menuHeight = node.node_type === 'folder' ? 270 : 180;
  const y = Math.min(rect.bottom + 4, window.innerHeight - menuHeight - 12);
  const x = Math.min(rect.left, window.innerWidth - 200);
  menuState.value = { node, x: Math.max(8, x), y: Math.max(8, y) };
}

function openRootAddMenu(event: MouseEvent) {
  menuState.value = null;
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  const menuHeight = 168;
  const y = Math.min(rect.bottom + 4, window.innerHeight - menuHeight - 12);
  const x = Math.min(rect.left, window.innerWidth - 190);
  addMenuState.value = { x: Math.max(8, x), y: Math.max(8, y) };
}

function closeMenu() {
  menuState.value = null;
  addMenuState.value = null;
}

function onRootDragOver(event: DragEvent) {
  const hasFiles = event.dataTransfer?.types.includes('Files');
  const hasNode = event.dataTransfer?.types.includes('application/x-kb-node-id');
  if (!hasFiles && !hasNode) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = hasFiles ? 'copy' : 'move';
  dropTargetId.value = null;
  rootDropActive.value = true;
}

function onRootDragLeave(event: DragEvent) {
  const current = event.currentTarget as HTMLElement | null;
  if (current && event.relatedTarget instanceof Node && current.contains(event.relatedTarget)) return;
  rootDropActive.value = false;
}

function onRootDrop(event: DragEvent) {
  event.preventDefault();
  rootDropActive.value = false;
  dropTargetId.value = null;
  const files = [...(event.dataTransfer?.files ?? [])];
  if (files.length) {
    emit('drop-files', null, files);
    return;
  }
  const draggedId = event.dataTransfer?.getData('application/x-kb-node-id');
  if (draggedId) {
    emit('move-node', draggedId, null);
  }
}

function onWindowClick() {
  closeMenu();
}

function onWindowKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') closeMenu();
}

onMounted(() => {
  window.addEventListener('click', onWindowClick);
  window.addEventListener('keydown', onWindowKeydown);
});
onUnmounted(() => {
  if (locateTimer) clearTimeout(locateTimer);
  window.removeEventListener('click', onWindowClick);
  window.removeEventListener('keydown', onWindowKeydown);
});
</script>

<template>
  <aside class="kb-sidebar" aria-label="知识库目录树">
    <div class="kb-sidebar-search">
      <Search :size="15" class="kb-search-icon" />
      <input
        v-model="quickSearch"
        type="search"
        placeholder="筛选文件名…"
        aria-label="按文件名筛选知识库"
      >
    </div>

    <div class="kb-sidebar-actions">
      <button type="button" class="primary kb-act-btn" @click="emit('create-doc', selectedFolderId)">
        <FilePenLine :size="15" /> 新建文档
      </button>
      <button type="button" class="kb-act-btn" :disabled="uploading" @click="emit('trigger-upload', selectedFolderId)">
        <Upload :size="15" /> 上传
      </button>
      <button type="button" class="icon" title="新建文件夹" aria-label="新建文件夹" @click="emit('create-folder', selectedFolderId)">
        <FolderPlus :size="16" />
      </button>
    </div>

    <div
      ref="treeScrollRef"
      class="kb-tree-scroll"
      :class="{ 'is-root-drop': rootDropActive }"
      @dragover="onRootDragOver"
      @dragleave="onRootDragLeave"
      @drop="onRootDrop"
    >
      <div
        class="kb-tree-row kb-root-row"
        :class="{
          'is-selected': selectedId === null && selectedFolderId === null,
          'is-drop-target': rootDropActive,
          'has-menu-open': addMenuState !== null
        }"
        @click="emit('select-root')"
      >
        <HardDrive :size="15" class="kb-tree-icon" />
        <span class="kb-tree-name">我的文件夹（根目录）</span>
        <button
          type="button"
          class="kb-tree-plus kb-root-plus"
          title="在根目录新建、上传或限定目录搜索"
          aria-label="在根目录新建、上传或限定目录搜索"
          @click.stop="openRootAddMenu($event)"
        >
          <Plus :size="15" />
        </button>
      </div>

      <KnowledgeTreeNode
        v-for="node in rootNodes"
        :key="node.id"
        :node="node"
        :depth="1"
        :children-by-parent="childrenByParent"
        :expanded-ids="effectiveExpanded"
        :selected-id="selectedId"
        :located-id="locatedId"
        :drop-target-id="dropTargetId"
        :open-menu-id="menuState?.node.id ?? null"
        @toggle="toggleFolder"
        @select="emit('select-node', $event)"
        @open-menu="openMenu"
        @drop-files="(fid, files) => { rootDropActive = false; emit('drop-files', fid, files); }"
        @move-node="(nid, target) => { rootDropActive = false; emit('move-node', nid, target); }"
        @drag-target="dropTargetId = $event; if ($event) rootDropActive = false"
      />

      <p v-if="!rootNodes.length" class="kb-tree-empty">
        {{ quickSearch.trim() ? '未匹配到文件名' : '拖拽本地文件到此处，或点击文件夹旁的 + 号新建' }}
      </p>
    </div>

    <Teleport to="body">
      <div
        v-if="addMenuState"
        class="kb-context-menu"
        :style="{ left: addMenuState.x + 'px', top: addMenuState.y + 'px' }"
        @click.stop
      >
        <button type="button" @click="emit('create-folder', null); closeMenu()">
          <FolderPlus :size="15" /> 新建子文件夹
        </button>
        <button type="button" @click="emit('create-doc', null); closeMenu()">
          <FilePenLine :size="15" /> 新建文档
        </button>
        <button type="button" @click="emit('search-scope', null); closeMenu()">
          <Search :size="15" /> 限定目录搜索
        </button>
        <button type="button" @click="emit('trigger-upload', null); closeMenu()">
          <Upload :size="15" /> 上传文件
        </button>
      </div>

      <div
        v-if="menuState"
        class="kb-context-menu"
        :style="{ left: menuState.x + 'px', top: menuState.y + 'px' }"
        @click.stop
      >
        <template v-if="menuState.node.node_type === 'folder'">
          <button type="button" @click="emit('create-folder', menuState.node.id); closeMenu()">
            <FolderPlus :size="15" /> 新建子文件夹
          </button>
          <button type="button" @click="emit('create-doc', menuState.node.id); closeMenu()">
            <FilePenLine :size="15" /> 新建文档
          </button>
          <button type="button" @click="emit('search-scope', menuState.node.id); closeMenu()">
            <Search :size="15" /> 限定目录搜索
          </button>
          <button type="button" @click="emit('trigger-upload', menuState.node.id); closeMenu()">
            <Upload :size="15" /> 上传文件
          </button>
          <hr>
        </template>
        <template v-else>
          <button type="button" @click="emit('reindex-node', menuState.node); closeMenu()">
            <RefreshCw :size="15" /> 重新切片并向量化
          </button>
          <hr>
        </template>
        <button type="button" @click="emit('open-move', menuState.node); closeMenu()">
          <FolderInput :size="15" /> 移动到…
        </button>
        <button type="button" @click="emit('open-rename', menuState.node); closeMenu()">
          <Pencil :size="15" /> 重命名
        </button>
        <button type="button" class="danger-text" @click="emit('delete-node', menuState.node); closeMenu()">
          <Trash2 :size="15" /> 删除
        </button>
      </div>
    </Teleport>
  </aside>
</template>
