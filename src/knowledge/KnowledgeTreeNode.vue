<script setup lang="ts">
import { computed } from 'vue';
import {
  ChevronDown, ChevronRight, FileCode, FilePenLine, FileSpreadsheet, FileText, FileType,
  Folder, FolderOpen, Image as ImageIcon, MoreHorizontal, Presentation
} from 'lucide-vue-next';
import type { KnowledgeNode } from '../api';

defineOptions({ name: 'KnowledgeTreeNode' });

const props = defineProps<{
  node: KnowledgeNode;
  depth: number;
  childrenByParent: Map<string, KnowledgeNode[]>;
  expandedIds: Set<string>;
  selectedId: string | null;
  locatedId: string | null;
  dropTargetId: string | null;
  openMenuId: string | null;
}>();

const emit = defineEmits<{
  toggle: [id: string];
  select: [node: KnowledgeNode];
  'open-menu': [node: KnowledgeNode, event: MouseEvent];
  'drop-files': [folderId: string | null, files: File[]];
  'move-node': [nodeId: string, targetFolderId: string | null];
  'drag-target': [folderId: string | null];
}>();

const isFolder = computed(() => props.node.node_type === 'folder');
const expanded = computed(() => props.expandedIds.has(props.node.id));
const children = computed(() => props.childrenByParent.get(props.node.id) ?? []);
const isSelected = computed(() => props.selectedId === props.node.id);
const isDropTarget = computed(() => isFolder.value && props.dropTargetId === props.node.id);

const ext = computed(() => (props.node.ext ?? '').toLowerCase());
const filename = computed(() => {
  const { name, node_type } = props.node;
  if (node_type !== 'file') return { head: name, tail: '' };
  const extensionStart = name.lastIndexOf('.');
  const hasSuffix = extensionStart > 0 && name.slice(extensionStart).toLowerCase() === ext.value;
  const stem = hasSuffix ? name.slice(0, extensionStart) : name;
  const suffix = hasSuffix ? name.slice(extensionStart) : ext.value;
  const characters = Array.from(stem);
  const tailLength = Math.min(4, Math.floor(characters.length / 2));
  const split = characters.length - tailLength;
  return { head: characters.slice(0, split).join(''), tail: characters.slice(split).join('') + suffix };
});

function fileIcon() {
  if (props.node.node_type === 'folder') return expanded.value ? FolderOpen : Folder;
  if (props.node.node_type === 'doc') return FilePenLine;
  if (ext.value === '.xlsx') return FileSpreadsheet;
  if (ext.value === '.pptx') return Presentation;
  if (ext.value === '.docx') return FileType;
  if (ext.value === '.pdf') return FileText;
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'].includes(ext.value)) return ImageIcon;
  if (['.json', '.xml', '.yaml', '.yml', '.csv', '.tsv', '.log', '.md', '.txt'].includes(ext.value)) return FileCode;
  return FileText;
}

function onClickRow() {
  emit('select', props.node);
  if (isFolder.value && !expanded.value) emit('toggle', props.node.id);
}

function onDragStart(event: DragEvent) {
  if (!event.dataTransfer) return;
  event.dataTransfer.setData('application/x-kb-node-id', props.node.id);
  event.dataTransfer.effectAllowed = 'move';
}

function onDragOver(event: DragEvent) {
  if (!isFolder.value) return;
  const hasFiles = event.dataTransfer?.types.includes('Files');
  const hasNode = event.dataTransfer?.types.includes('application/x-kb-node-id');
  if (!hasFiles && !hasNode) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.dataTransfer) event.dataTransfer.dropEffect = hasFiles ? 'copy' : 'move';
  emit('drag-target', props.node.id);
}

function onDragLeave(event: DragEvent) {
  if (!isFolder.value) return;
  const current = event.currentTarget as HTMLElement | null;
  if (current && event.relatedTarget instanceof Node && current.contains(event.relatedTarget)) return;
  if (props.dropTargetId === props.node.id) emit('drag-target', null);
}

function onDrop(event: DragEvent) {
  if (!isFolder.value) return;
  event.preventDefault();
  event.stopPropagation();
  emit('drag-target', null);
  const files = [...(event.dataTransfer?.files ?? [])];
  if (files.length) {
    emit('drop-files', props.node.id, files);
    return;
  }
  const draggedId = event.dataTransfer?.getData('application/x-kb-node-id');
  if (draggedId && draggedId !== props.node.id) {
    emit('move-node', draggedId, props.node.id);
  }
}
</script>

<template>
  <div class="kb-tree-branch">
    <div
      class="kb-tree-row"
      :data-node-id="node.id"
      :class="{
        'is-selected': isSelected,
        'is-located': locatedId === node.id,
        'is-folder': isFolder,
        'is-drop-target': isDropTarget,
        'has-menu-open': openMenuId === node.id
      }"
      :style="{ paddingLeft: (depth * 16 + 8) + 'px' }"
      draggable="true"
      @click="onClickRow"
      @dragstart="onDragStart"
      @dragover="onDragOver"
      @dragleave="onDragLeave"
      @drop="onDrop"
    >
      <button
        v-if="isFolder"
        type="button"
        class="kb-tree-chevron"
        :aria-label="expanded ? '收起目录' : '展开目录'"
        @click.stop="emit('toggle', node.id)"
      >
        <ChevronDown v-if="expanded" :size="14" />
        <ChevronRight v-else :size="14" />
      </button>
      <span v-else class="kb-tree-spacer"></span>

      <component :is="fileIcon()" :size="16" class="kb-tree-icon" :class="['type-' + node.node_type, node.node_type === 'file' && 'ext-' + ext.slice(1)]" />
      <span class="kb-tree-name" :title="filename.head + filename.tail"><span class="kb-tree-name-head">{{ filename.head }}</span><span v-if="filename.tail" class="kb-tree-name-tail">{{ filename.tail }}</span></span>

      <span
        v-if="node.node_type !== 'folder' && node.state !== 'ready'"
        class="kb-node-dot"
        :class="'state-' + node.state"
        :title="node.error || (node.state === 'parsing' ? 'MinerU 解析中' : node.state === 'indexing' ? '向量化索引中' : node.state === 'uploading' ? '上传中' : '处理失败')"
      ></span>

      <button
        type="button"
        class="kb-tree-more"
        :aria-label="'更多操作：' + node.name"
        @click.stop="emit('open-menu', node, $event)"
      >
        <MoreHorizontal :size="15" />
      </button>
    </div>

    <div v-if="isFolder && expanded && children.length" class="kb-tree-children">
      <KnowledgeTreeNode
        v-for="child in children"
        :key="child.id"
        :node="child"
        :depth="depth + 1"
        :children-by-parent="childrenByParent"
        :expanded-ids="expandedIds"
        :selected-id="selectedId"
        :located-id="locatedId"
        :drop-target-id="dropTargetId"
        :open-menu-id="openMenuId"
        @toggle="emit('toggle', $event)"
        @select="emit('select', $event)"
        @open-menu="(n, ev) => emit('open-menu', n, ev)"
        @drop-files="(fid, files) => emit('drop-files', fid, files)"
        @move-node="(nid, target) => emit('move-node', nid, target)"
        @drag-target="emit('drag-target', $event)"
      />
    </div>
  </div>
</template>
