<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref } from 'vue';
import type { WebsiteSelection } from './api';

const props = defineProps<{ src: string; revision: string }>();
const emit = defineEmits<{ reference: [selection: WebsiteSelection] }>();
const frame = ref<HTMLIFrameElement | null>(null);

function receiveReference(event: MessageEvent) {
  if (event.source !== frame.value?.contentWindow || event.origin !== new URL(props.src).origin ||
      event.data?.type !== 'reference') return;
  const { text, page } = event.data;
  if (typeof text === 'string' && text.trim() && text.length <= 12000 &&
      typeof page === 'string' && page.length <= 256 && page.endsWith('.html')) {
    emit('reference', { kind: 'website', artifactId: props.revision, page, label: '网页 · ' + page, text });
  }
}
onMounted(() => window.addEventListener('message', receiveReference));
onBeforeUnmount(() => window.removeEventListener('message', receiveReference));
</script>

<template>
  <iframe ref="frame" title="项目私有预览" :src="src"
    sandbox="allow-scripts allow-forms allow-same-origin" referrerpolicy="no-referrer"></iframe>
</template>
