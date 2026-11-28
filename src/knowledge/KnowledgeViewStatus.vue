<script setup lang="ts">
import { CircleAlert, LoaderCircle } from 'lucide-vue-next';

defineOptions({ inheritAttrs: false });
defineProps<{ error?: Error }>();
</script>

<template>
  <div v-if="error" class="kb-preview-empty" role="alert">
    <CircleAlert :size="24" class="danger-text" aria-hidden="true" />
    <p>知识库内容加载失败，请检查网络后刷新页面。</p>
  </div>
  <div v-else class="kb-preview-empty" role="status">
    <LoaderCircle :size="24" class="spin" aria-hidden="true" />
    <p>正在加载知识库内容…</p>
  </div>
</template>
