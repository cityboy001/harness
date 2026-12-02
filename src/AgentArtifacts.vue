<script setup lang="ts">
import { Download, X } from 'lucide-vue-next';
import { ref } from 'vue';
import type { AgentArtifact } from './agent-command';

defineProps<{ artifacts: AgentArtifact[] }>();
const dialog = ref<HTMLDialogElement>();
const selected = ref<AgentArtifact>();
const filename = (artifact: AgentArtifact) => artifact.path.split('/').at(-1) ?? artifact.path;
const imageUrl = (artifact: AgentArtifact) => artifact.url + '?inline=1';

function enlarge(artifact: AgentArtifact) {
  selected.value = artifact;
  dialog.value?.showModal();
}
</script>

<template>
  <div v-if="artifacts.some(artifact => artifact.image)" class="artifact-gallery" aria-label="截图">
    <button v-for="(artifact, index) in artifacts.filter(artifact => artifact.image)" :key="artifact.id" type="button"
      :aria-label="'放大截图 ' + (index + 1)" @click="enlarge(artifact)">
      <img :src="imageUrl(artifact)" alt="" loading="lazy" />
      <span>截图 {{ index + 1 }}</span>
    </button>
  </div>
  <ul v-if="artifacts.some(artifact => !artifact.image)" class="artifact-downloads">
    <li v-for="artifact in artifacts.filter(artifact => !artifact.image)" :key="artifact.id">
      <a :href="artifact.url" download>{{ artifact.path }}</a>
    </li>
  </ul>
  <dialog v-if="artifacts.some(artifact => artifact.image)" ref="dialog" class="artifact-dialog" aria-label="截图预览"
    @click.self="dialog?.close()" @close="selected = undefined">
    <div class="artifact-preview">
      <header class="artifact-preview-header">
        <span v-if="selected" :title="filename(selected)">{{ filename(selected) }}</span>
        <a v-if="selected" :href="selected.url" download aria-label="下载截图" title="下载截图"><Download :size="18" /></a>
        <button type="button" class="icon" autofocus aria-label="关闭截图" @click="dialog?.close()"><X :size="19" /></button>
      </header>
      <img v-if="selected" :src="imageUrl(selected)" alt="浏览器截图" />
    </div>
  </dialog>
</template>

<style scoped>
.artifact-gallery { display: flex; flex-wrap: wrap; gap: 8px; }
.artifact-gallery button {
  display: grid; gap: 4px; width: min(168px, 100%); padding: 4px; overflow: hidden;
  border-color: var(--control-line); text-align: left; cursor: zoom-in;
}
.artifact-gallery img { display: block; width: 100%; aspect-ratio: 16 / 10; object-fit: contain; border-radius: 4px; background: var(--canvas); }
.artifact-gallery span { padding-inline: 4px; color: var(--muted); font-size: .72rem; }
.artifact-downloads { margin-block: 0; padding-inline-start: 20px; overflow-wrap: anywhere; }
.artifact-dialog {
  max-width: calc(100vw - 24px); max-height: calc(100dvh - 24px); padding: 0;
  border: 1px solid var(--line); border-radius: 12px; color: var(--ink); background: var(--surface);
  box-shadow: 0 12px 55px #14162655;
}
.artifact-dialog::backdrop { background: #171926bd; }
.artifact-preview-header {
  display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 5px 8px 5px 12px;
  border-bottom: 1px solid var(--line); font-size: .78rem;
}
.artifact-preview-header span { margin-inline-end: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.artifact-preview-header a { display: grid; width: 34px; height: 34px; place-items: center; color: inherit; border-radius: 7px; flex-shrink: 0; }
.artifact-preview-header a:hover { background: var(--hover); }
.artifact-preview-header button { flex-shrink: 0; }
.artifact-preview img { display: block; margin: auto; max-width: 100%; max-height: calc(100dvh - 80px); object-fit: contain; }
</style>
