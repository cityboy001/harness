<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Image as ImageIcon } from 'lucide-vue-next';

const props = defineProps<{ projectId: string; nodeId: string; name: string }>();
const failed = ref(false);
const src = computed(() => new URL(
  './api/projects/' + encodeURIComponent(props.projectId) + '/knowledge/items/' + encodeURIComponent(props.nodeId) + '/raw',
  location.href
).href);
watch(src, () => { failed.value = false; });
</script>

<template>
  <span class="kb-image-thumbnail">
    <img v-if="!failed" :src="src" :alt="name" loading="lazy" decoding="async" @error="failed = true">
    <ImageIcon v-else :size="22" aria-label="图片预览不可用" />
  </span>
</template>

<style scoped>
.kb-image-thumbnail {
  display: grid;
  place-items: center;
  width: 80px;
  height: 60px;
  flex-shrink: 0;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  color: #0d9488;
}
.kb-image-thumbnail img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
}
</style>
