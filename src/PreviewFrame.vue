<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { api, ApiError, type PreviewSite, type WebsiteSelection } from './api';
import { previewSandbox } from './preview-document.js';

const props = defineProps<{ requestPath: string; value: PreviewSite; anonymous?: boolean }>();
const emit = defineEmits<{ expired: []; reference: [selection: WebsiteSelection] }>();
const frame = ref<HTMLIFrameElement | null>(null);
let channel: MessagePort | undefined;

function openFrame(event: MessageEvent) {
  const port1 = event.ports[0];
  if (props.value.previewUrl || !port1 || event.origin !== 'null' || event.source !== frame.value?.contentWindow ||
      event.data?.type !== 'builder-preview-site' || event.data.root !== props.value.root) return;
  const page = event.data.page;
  if (typeof page !== 'string' || !props.value.pages?.includes(page)) return;
  channel?.close();
  channel = port1;
  let active = 0;
  port1.onmessage = async ({ data }) => {
    if (channel !== port1 || !data || typeof data !== 'object') return;
    if (data.type === 'reference') {
      const text = typeof data.text === 'string' && data.text.trim();
      if (!props.anonymous && text && text.length <= 12000) {
        emit('reference', { kind: 'website', artifactId: props.value.revision, page: page,
          label: '网页 · ' + page, text });
      }
      return;
    }
    if (data.type !== 'request' || !Number.isSafeInteger(data.id)) return;
    const answer = (status: number, body: unknown) => port1.postMessage({ id: data.id, status, body });
    if (active >= 8) return answer(429, { error: '预览请求过多' });
    active++;
    try {
      const result = await api<{ status: number; body: unknown }>(props.requestPath, 'POST', {
        revision: props.value.revision, method: data.method, path: data.path, query: data.query, body: data.body
      }, props.anonymous);
      if (channel === port1) answer(result.status, result.body);
    } catch (error) {
      if (channel !== port1) return;
      const status = error instanceof ApiError ? error.status : 500;
      answer(status, { error: error instanceof Error ? error.message : '预览请求失败' });
      if (status === 401 || status === 409 || (status === 404 && props.anonymous)) emit('expired');
    } finally {
      active--;
    }
  };
}

function receiveReference(event: MessageEvent) {
  if (!props.value.previewUrl || props.anonymous || event.source !== frame.value?.contentWindow ||
      event.origin !== new URL(props.value.previewUrl).origin || event.data?.type !== 'reference') return;
  const { text, page } = event.data;
  if (typeof text === 'string' && text.trim() && text.length <= 12000 &&
      typeof page === 'string' && page.length <= 256 && page.endsWith('.html')) {
    emit('reference', { kind: 'website', artifactId: props.value.revision, page, label: '网页 · ' + page, text });
  }
}
onMounted(() => {
  window.addEventListener('message', openFrame);
  window.addEventListener('message', receiveReference);
});
onBeforeUnmount(() => {
  window.removeEventListener('message', openFrame);
  window.removeEventListener('message', receiveReference);
  channel?.close();
  channel = undefined;
});
</script>

<template>
  <iframe v-if="value.previewUrl" ref="frame" :title="anonymous ? '项目分享预览' : '项目私有预览'"
    sandbox="allow-scripts allow-forms allow-same-origin" referrerpolicy="no-referrer" :src="value.previewUrl"></iframe>
  <iframe v-else ref="frame"
    :title="anonymous ? '项目分享预览' : '项目私有预览'" :sandbox="previewSandbox" referrerpolicy="no-referrer"
    :src="value.root + 'index.html'"></iframe>
</template>
