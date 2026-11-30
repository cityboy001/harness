<script setup lang="ts">
import { CircleAlert, FileText, LoaderCircle, X } from 'lucide-vue-next';
import type { ChatAttachment } from './api';

defineProps<{ files: ChatAttachment[]; removable?: boolean; removing?: string }>();
const emit = defineEmits<{ open: [file: ChatAttachment]; remove: [file: ChatAttachment] }>();
const status = { uploading: '上传中', parsing: '解析中', ready: '就绪', failed: '失败' };
function formatFileSize(bytes: number) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}
</script>

<template>
  <div v-if="files.length" class="composer-attachments" :aria-label="removable ? '当前对话附件' : '消息附件'">
    <div v-for="file in files" :key="file.id" class="attachment-chip" :class="'state-' + file.state"
      :title="file.error ? file.name + '：' + file.error : file.name + '（' + formatFileSize(file.size) + '）'">
      <button type="button" class="attachment-chip-main" :disabled="file.state !== 'ready'"
        :aria-label="file.state === 'ready' ? '查看 ' + file.name : file.name"
        @click="emit('open', file)">
        <img v-if="file.thumbnail" :src="file.thumbnail" :alt="file.name" class="attachment-chip-thumb">
        <LoaderCircle v-else-if="file.state === 'uploading' || file.state === 'parsing'" class="spin" :size="14" />
        <CircleAlert v-else-if="file.state === 'failed'" :size="14" />
        <FileText v-else :size="14" />
        <span class="attachment-chip-name">{{ file.name }}</span>
        <LoaderCircle v-if="file.thumbnail && (file.state === 'uploading' || file.state === 'parsing')" class="spin" :size="13" />
        <span v-if="file.state !== 'ready'" class="attachment-chip-state">{{ status[file.state] }}</span>
      </button>
      <button v-if="removable" type="button" class="attachment-chip-remove" :aria-label="'移除 ' + file.name"
        :disabled="removing === file.id" @click="emit('remove', file)">
        <X :size="13" />
      </button>
    </div>
  </div>
</template>
