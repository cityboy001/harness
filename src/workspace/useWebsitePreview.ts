import { computed, ref, watch, type Ref } from 'vue';
import { api, message, type PreviewSite, type Project, type Revision } from '../api';

type WebsiteTab = 'preview' | 'source' | 'data';

export function useWebsitePreview(project: Ref<Project | null>, workspaceError: Ref<string>) {
  const tab = ref<WebsiteTab>('preview');
  const source = ref<Revision | null>(null);
  const sourceFile = ref('');
  const preview = ref<Extract<PreviewSite, { previewUrl: string }> | null>(null);
  const previewError = ref('');
  const starting = ref(false);
  const dataOpened = ref(false);

  let projectVersion = 0;
  let previewRequest = 0;
  let sourceRequest: { project: string; revision: string } | undefined;

  const activePreviewRevision = computed(() => {
    const current = project.value;
    if (current?.kind !== 'website') return null;
    return current.draftRevision ?? (current.preview === 'running' ? current.revision : null);
  });
  const fileNames = computed(() => [...Object.keys(source.value?.files ?? {}), ...Object.keys(source.value?.binaryFiles ?? {})].sort());
  const sourceText = computed(() => source.value?.files[sourceFile.value] ?? '');
  const binaryFile = computed(() => source.value?.binaryFiles?.[sourceFile.value]);
  const binaryFileUrl = computed(() => binaryFile.value && source.value && project.value
    ? './api/projects/' + project.value.id + '/preview/file?' + new URLSearchParams({ revision: source.value.revision, path: sourceFile.value })
    : undefined);
  const sourceLineNumbers = computed(() => sourceText.value.split(/\r\n|\n|\r/).map((_, index) => index + 1).join('\n'));

  function resetWebsitePreview() {
    projectVersion++;
    previewRequest++;
    preview.value = null;
    sourceRequest = undefined;
    dataOpened.value = false;
    source.value = null;
    sourceFile.value = '';
    previewError.value = '';
    starting.value = false;
    tab.value = 'preview';
  }

  async function loadPreview() {
    const id = project.value?.id;
    if (!id || !activePreviewRevision.value) return;
    const request = ++previewRequest;
    previewError.value = '';
    try {
      const result = await api<PreviewSite>('projects/' + id + '/preview?frame=1');
      if (request !== previewRequest || project.value?.id !== id || result.revision !== activePreviewRevision.value) return;
      if (!result.previewUrl) throw new Error('预览域名尚未配置，无法加载项目页面。');
      preview.value = result;
    } catch (error) {
      if (request === previewRequest) previewError.value = message(error);
    }
  }

  watch([() => project.value?.id, activePreviewRevision], ([, revision]) => {
    if (revision) void loadPreview();
    else {
      previewRequest++;
      preview.value = null;
    }
  });

  async function loadSource() {
    const current = project.value;
    if (!current?.revision || source.value?.revision === current.revision ||
        (sourceRequest?.project === current.id && sourceRequest.revision === current.revision)) return;
    const request = { project: current.id, revision: current.revision };
    sourceRequest = request;
    try {
      const result = await api<Revision>('projects/' + request.project + '/source');
      if (sourceRequest !== request || project.value?.id !== request.project || project.value.revision !== result.revision) return;
      source.value = result;
      if (!fileNames.value.includes(sourceFile.value)) sourceFile.value = 'index.html';
    } catch (error) {
      if (sourceRequest === request && project.value?.revision === request.revision) workspaceError.value = message(error);
    } finally {
      if (sourceRequest === request) sourceRequest = undefined;
    }
  }

  function setTab(next: WebsiteTab) {
    tab.value = next;
    if (next === 'source') void loadSource();
    if (next === 'data') dataOpened.value = true;
  }

  async function changePreviewState(action: 'start' | 'stop', draft = false) {
    if (!project.value) return;
    const token = projectVersion;
    starting.value = true;
    previewError.value = '';
    try {
      const updated = await api<Project>('projects/' + project.value.id + '/preview/' + action, 'POST', { draft });
      if (token === projectVersion) project.value = updated;
    } catch (error) {
      if (token === projectVersion) previewError.value = message(error);
    } finally {
      if (token === projectVersion) starting.value = false;
    }
  }

  return {
    tab, source, sourceFile, fileNames, sourceText, sourceLineNumbers, binaryFile, binaryFileUrl,
    preview, activePreviewRevision, previewError, starting, dataOpened,
    loadPreview, loadSource, resetWebsitePreview, setTab,
    startPreview: (draft = false) => changePreviewState('start', draft),
    stopPreview: () => changePreviewState('stop')
  };
}
