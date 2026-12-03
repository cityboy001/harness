<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { api, ApiError, type PreviewSite, type WebsiteSelection } from './api';
import { previewRoute, previewSandbox, previewStorageUpdate } from './preview-document.js';

const props = defineProps<{ requestPath: string; value: PreviewSite; anonymous?: boolean }>();
const emit = defineEmits<{ expired: []; reference: [selection: WebsiteSelection] }>();
const frame = ref<HTMLIFrameElement | null>(null);
const route = ref({ page: 'index.html', search: '', hash: '', storageSeed: '' });
const storage: Record<string, string> = Object.create(null);
let channel: MessagePort | undefined;

const pages = Object.fromEntries(props.value.pages.map(page => [page, '']));

function openFrame(event: MessageEvent) {
  const port1 = event.ports[0];
  if (!port1 || event.origin !== 'null' || event.source !== frame.value?.contentWindow ||
      event.data?.type !== 'builder-preview-site' || event.data.root !== props.value.root) return;
  channel?.close();
  channel = port1;
  const attachedRoute = route.value;
  let active = 0;
  port1.onmessage = async ({ data }) => {
    if (channel !== port1 || !data || typeof data !== 'object') return;
    if (data.type === 'reference') {
      const text = typeof data.text === 'string' && data.text.trim();
      if (!props.anonymous && text && text.length <= 12000) {
        emit('reference', { kind: 'website', artifactId: props.value.revision, page: attachedRoute.page,
          label: '网页 · ' + attachedRoute.page, text });
      }
      return;
    }
    if (data.type === 'storage') {
      previewStorageUpdate(storage, data);
      return;
    }
    if (data.type === 'navigate') {
      const next = previewRoute(data, pages);
      const hash = typeof data.hash === 'string' && /^#[^\r\n]{0,2048}$/.test(data.hash) ? data.hash : '';
      if (next && (next.page !== attachedRoute.page || next.search !== attachedRoute.search || hash !== attachedRoute.hash)) {
        channel?.close();
        channel = undefined;
        // The next document needs this state before its scripts run. The frame name stays out of HTTP requests.
        route.value = { ...next, hash, storageSeed: JSON.stringify(storage) };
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

onMounted(() => window.addEventListener('message', openFrame));
onBeforeUnmount(() => {
  window.removeEventListener('message', openFrame);
  channel?.close();
  channel = undefined;
});
</script>

<template>
  <iframe :key="route.page + route.search + route.hash" ref="frame" :name="route.storageSeed"
    :title="anonymous ? '项目分享预览' : '项目私有预览'" :sandbox="previewSandbox" referrerpolicy="no-referrer"
    :src="value.root + route.page + route.search + route.hash"></iframe>
</template>
