<script setup lang="ts">
import { ref } from 'vue';
import {
  FileCode, FilePenLine, FileSpreadsheet, FileText, Folder,
  FolderPlus, Image as ImageIcon, LoaderCircle, Pencil, Presentation,
  RefreshCw, Search, Trash2, Upload
} from 'lucide-vue-next';
import type { KnowledgeNode } from '../api';

const props = defineProps<{
  folderId: string | null;
  folderName: string;
  items: KnowledgeNode[];
  uploading: boolean;
}>();

const emit = defineEmits<{
  'open-node': [node: KnowledgeNode];
  'create-doc': [parentId: string | null];
  'create-folder': [parentId: string | null];
  'trigger-upload': [parentId: string | null];
  'drop-files': [folderId: string | null, files: File[]];
  'open-rename': [node: KnowledgeNode];
  'delete-node': [node: KnowledgeNode];
  'reindex-node': [node: KnowledgeNode];
  'search-here': [folderId: string | null];
}>();

const dragging = ref(false);

const stateLabels: Record<KnowledgeNode['state'], string> = {
  uploading: '上传中',
  parsing: '解析中',
  indexing: '向量化中',
  ready: '已索引',
  failed: '失败'
};

function iconFor(node: KnowledgeNode) {
  if (node.node_type === 'folder') return Folder;
  if (node.node_type === 'doc') return FilePenLine;
  const ext = (node.ext ?? '').toLowerCase();
  if (ext === '.xlsx') return FileSpreadsheet;
  if (ext === '.pptx') return Presentation;
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'].includes(ext)) return ImageIcon;
  if (['.json', '.xml', '.yaml', '.yml', '.csv', '.tsv', '.log', '.md', '.txt'].includes(ext)) return FileCode;
  return FileText;
}

function typeLabel(node: KnowledgeNode) {
  if (node.node_type === 'folder') return '文件夹';
  if (node.node_type === 'doc') return '在线文档';
  return (node.ext ?? '文件').replace(/^\./, '').toUpperCase();
}

function formatSize(node: KnowledgeNode) {
  if (node.node_type === 'folder') return '—';
  if (node.size < 1024) return node.size + ' B';
  if (node.size < 1024 * 1024) return (node.size / 1024).toFixed(1) + ' KB';
  return (node.size / (1024 * 1024)).toFixed(1) + ' MB';
}

function formatDate(ts: number) {
  return new Date(ts).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  });
}

function onDragOver(event: DragEvent) {
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  dragging.value = true;
}

function onDragLeave(event: DragEvent) {
  const current = event.currentTarget as HTMLElement | null;
  if (current && event.relatedTarget instanceof Node && current.contains(event.relatedTarget)) return;
  dragging.value = false;
}

function onDrop(event: DragEvent) {
  event.preventDefault();
  dragging.value = false;
  const files = [...(event.dataTransfer?.files ?? [])];
  if (files.length) emit('drop-files', props.folderId, files);
}
</script>

<template>
  <div
    class="kb-folder-view"
    :class="{ 'is-dragging': dragging }"
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop="onDrop"
  >
    <div v-if="dragging" class="kb-drop-overlay">
      <Upload :size="28" />
      <strong>松开鼠标，立即上传到「{{ folderName }}」</strong>
      <span>支持 DOCX、XLSX、PPTX、PDF、图片及文本文件（单文件最大 30 MB）</span>
    </div>

    <section class="kb-action-cards" aria-label="快捷操作">
      <button type="button" class="kb-action-card" @click="emit('create-doc', folderId)">
        <span class="kb-card-icon is-doc"><FilePenLine :size="20" /></span>
        <div>
          <strong>新建文档</strong>
          <span>使用 Yiitap 块级编辑器在线撰写</span>
        </div>
      </button>
      <button type="button" class="kb-action-card" :disabled="uploading" @click="emit('trigger-upload', folderId)">
        <span class="kb-card-icon is-upload">
          <LoaderCircle v-if="uploading" :size="20" class="spin" />
          <Upload v-else :size="20" />
        </span>
        <div>
          <strong>{{ uploading ? '正在上传…' : '上传文件' }}</strong>
          <span>支持拖入 DOCX / XLSX / PPTX / PDF / 图片</span>
        </div>
      </button>
      <button type="button" class="kb-action-card" @click="emit('create-folder', folderId)">
        <span class="kb-card-icon is-folder"><FolderPlus :size="20" /></span>
        <div>
          <strong>新建文件夹</strong>
          <span>在「{{ folderName }}」下整理子目录</span>
        </div>
      </button>
      <button type="button" class="kb-action-card" @click="emit('search-here', folderId)">
        <span class="kb-card-icon is-search"><Search :size="20" /></span>
        <div>
          <strong>目录智能搜索</strong>
          <span>限定在「{{ folderName }}」及子目录检索</span>
        </div>
      </button>
    </section>

    <div v-if="!items.length" class="kb-empty-folder">
      <Folder :size="36" />
      <h3>「{{ folderName }}」还是空的</h3>
      <p>可以直接将电脑里的文件拖拽到这里上传，或者点击上方新建文档与子文件夹。</p>
    </div>

    <div v-else class="kb-table-wrap">
      <table class="kb-file-table">
        <thead>
          <tr>
            <th>名称</th>
            <th>类型</th>
            <th>索引状态</th>
            <th>大小</th>
            <th>修改时间</th>
            <th class="col-actions">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in items" :key="item.id" class="kb-file-row" @click="emit('open-node', item)">
            <td class="col-name">
              <div class="kb-row-name">
                <component :is="iconFor(item)" :size="18" class="kb-tree-icon" :class="'type-' + item.node_type" />
                <span class="kb-row-title">{{ item.name }}</span>
              </div>
            </td>
            <td><span class="kb-type-tag">{{ typeLabel(item) }}</span></td>
            <td>
              <template v-if="item.node_type === 'folder'">
                <span class="meta">—</span>
              </template>
              <template v-else>
                <span class="kb-state-badge" :class="'state-' + item.state" :title="item.error || ''">
                  <LoaderCircle v-if="['uploading', 'parsing', 'indexing'].includes(item.state)" :size="12" class="spin" />
                  {{ stateLabels[item.state] }}
                  <template v-if="item.state === 'ready' && item.chunk_count > 0">（{{ item.chunk_count }} 切片）</template>
                </span>
                <div v-if="item.error" class="kb-row-error">{{ item.error }}</div>
              </template>
            </td>
            <td class="meta">{{ formatSize(item) }}</td>
            <td class="meta">{{ formatDate(item.updated) }}</td>
            <td class="col-actions" @click.stop>
              <button
                v-if="item.node_type !== 'folder' && (item.state === 'failed' || item.state === 'ready')"
                type="button"
                class="icon"
                title="重新切片向量化"
                aria-label="重新索引"
                @click="emit('reindex-node', item)"
              >
                <RefreshCw :size="15" />
              </button>
              <button type="button" class="icon" title="重命名" aria-label="重命名" @click="emit('open-rename', item)">
                <Pencil :size="15" />
              </button>
              <button type="button" class="icon danger-text" title="删除" aria-label="删除" @click="emit('delete-node', item)">
                <Trash2 :size="15" />
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
