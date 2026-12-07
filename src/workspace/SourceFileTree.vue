<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  ChevronDown, ChevronRight, FileCode, FileText, Folder, FolderOpen, Image as ImageIcon
} from 'lucide-vue-next';
import { buildSourceTree, type SourceTreeNode } from './sourceFiles';

const props = defineProps<{ files: string[]; fileSizes: Record<string, string>; selected: string }>();
const emit = defineEmits<{ select: [path: string] }>();

interface SourceTreeRow {
  name: string;
  path: string;
  depth: number;
  kind: 'file' | 'folder';
  expanded: boolean;
}

const collapsed = ref(new Set<string>());
const tree = computed(() => buildSourceTree(props.files));
const rows = computed(() => {
  const visible: SourceTreeRow[] = [];
  flatten(tree.value, 0, visible);
  return visible;
});

watch(() => props.selected, (path) => {
  if (!path.includes('/')) return;
  const next = new Set(collapsed.value);
  const parts = path.split('/');
  parts.pop();
  let current = '';
  for (const part of parts) {
    current = current ? current + '/' + part : part;
    next.delete(current);
  }
  if (next.size !== collapsed.value.size) collapsed.value = next;
});

function flatten(nodes: SourceTreeNode[], depth: number, visible: SourceTreeRow[]) {
  for (const node of nodes) {
    if (!node.children) {
      visible.push({ name: node.name, path: node.path, depth, kind: 'file', expanded: false });
      continue;
    }
    const expanded = !collapsed.value.has(node.path);
    visible.push({ name: node.name, path: node.path, depth, kind: 'folder', expanded });
    if (expanded) flatten(node.children, depth + 1, visible);
  }
}

function toggle(path: string) {
  const next = new Set(collapsed.value);
  if (next.has(path)) next.delete(path);
  else next.add(path);
  collapsed.value = next;
}

function iconFor(row: SourceTreeRow) {
  if (row.kind === 'folder') return row.expanded ? FolderOpen : Folder;
  const ext = row.name.slice(row.name.lastIndexOf('.')).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif', '.ico'].includes(ext)) return ImageIcon;
  if (['.html', '.css', '.js', '.mjs', '.json', '.svg', '.md', '.txt', '.csv'].includes(ext)) return FileCode;
  return FileText;
}

function iconClass(row: SourceTreeRow) {
  if (row.kind === 'folder') return 'type-folder';
  const ext = row.name.slice(row.name.lastIndexOf('.') + 1).toLowerCase();
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'ico'].includes(ext)) return 'type-image';
  return 'type-file';
}
</script>

<template>
  <div class="source-tree" role="tree" aria-label="项目文件">
    <template v-for="row in rows" :key="row.path">
      <div
        v-if="row.kind === 'folder'"
        class="source-tree-row is-folder"
        role="treeitem"
        :aria-label="row.name"
        :aria-expanded="row.expanded"
        :style="{ paddingLeft: (row.depth * 16 + 8) + 'px' }"
        @click="toggle(row.path)"
      >
        <button
          type="button"
          class="source-tree-chevron"
          :aria-label="(row.expanded ? '收起 ' : '展开 ') + row.name"
          @click.stop="toggle(row.path)"
        >
          <ChevronDown v-if="row.expanded" :size="14" />
          <ChevronRight v-else :size="14" />
        </button>
        <component :is="iconFor(row)" :size="16" class="source-tree-icon" :class="iconClass(row)" />
        <span class="source-tree-name" :title="row.name">{{ row.name }}</span>
      </div>
      <button
        v-else
        type="button"
        class="source-tree-row"
        role="treeitem"
        :aria-pressed="selected === row.path"
        :aria-label="row.path"
        :title="row.path + ' · ' + fileSizes[row.path]"
        :style="{ paddingLeft: (row.depth * 16 + 8) + 'px' }"
        @click="emit('select', row.path)"
      >
        <span class="source-tree-spacer"></span>
        <component :is="iconFor(row)" :size="16" class="source-tree-icon" :class="iconClass(row)" />
        <span class="source-tree-name">{{ row.name }}</span>
      </button>
    </template>
  </div>
</template>
