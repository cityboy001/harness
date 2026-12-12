import { computed, ref, watch, type Ref } from 'vue';
import { api, message, type PreviewSite, type Project, type ProjectSource } from '../api';
import { formatFileSize } from './sourceFiles';

type WebsiteTab = 'preview' | 'source' | 'data';

export function useWebsitePreview(project: Ref<Project | null>, workspaceError: Ref<string>) {
  const tab = ref<WebsiteTab>('preview');
  const source = ref<ProjectSource | null>(null);
  const sourceFile = ref('');
  const materialText = ref<string | null>(null);
  const materialError = ref('');
  const materialPage = ref(1);
  const materialHasNext = ref(false);
  const preview = ref<Extract<PreviewSite, { previewUrl: string }> | null>(null);
  const previewError = ref('');
  const starting = ref(false);
  const dataOpened = ref(false);

  let projectVersion = 0;
  let previewRequest = 0;
  let sourceRequest: { project: string; revision: string | null } | undefined;
  let reloadSource = false;

  const activePreviewRevision = computed(() => {
    const current = project.value;
    if (current?.kind !== 'website') return null;
    return current.draftRevision ?? (current.preview === 'running' ? current.revision : null);
  });
  const materials = computed(() => new Map(source.value?.materials?.map(entry => [entry.path, entry])));
  const material = computed(() => materials.value.get(sourceFile.value));
  const fileNames = computed(() => [...new Set([...Object.keys(source.value?.files ?? {}),
    ...Object.keys(source.value?.binaryFiles ?? {}), ...materials.value.keys()])].sort());
  const fileSizes = computed(() => {
    const encoder = new TextEncoder();
    const files = source.value?.files ?? {};
    const binaryFiles = source.value?.binaryFiles ?? {};
    return Object.fromEntries(fileNames.value.map(path => [
      path, formatFileSize(materials.value.get(path)?.bytes ?? binaryFiles[path]?.bytes ?? encoder.encode(files[path]).byteLength)
    ]));
  });
  const sourceText = computed(() => material.value ? materialText.value ?? '' : source.value?.files[sourceFile.value] ?? '');
  const binaryFile = computed(() => material.value ? undefined : source.value?.binaryFiles?.[sourceFile.value]);
  const materialUrl = computed(() => material.value && project.value
    ? 'projects/' + project.value.id + '/source/material?' + new URLSearchParams({ path: material.value.path })
    : undefined);
  const materialDownloadUrl = computed(() => materialUrl.value && './api/' + materialUrl.value);
  watch(materialUrl, () => { materialPage.value = 1; }, { flush: 'sync' });
  watch([materialUrl, () => material.value?.fingerprint, materialPage], ([url, , page], _, onCleanup) => {
    materialText.value = null;
    materialError.value = '';
    materialHasNext.value = false;
    if (!url || !material.value?.text || material.value.image) return;
    let current = true;
    onCleanup(() => { current = false; });
    const params = material.value.upload ? '&view=1&page=' + page : '&view=1';
    void api<{ text: string | null; hasNext?: boolean }>(url + params).then(result => {
      if (current) {
        materialText.value = result.text;
        materialHasNext.value = Boolean(result.hasNext);
      }
    }).catch(error => {
      if (current) materialError.value = message(error);
    });
  });
  const binaryFileUrl = computed(() => binaryFile.value && source.value?.revision && project.value
    ? './api/projects/' + project.value.id + '/preview/file?' + new URLSearchParams({ revision: source.value.revision, path: sourceFile.value })
    : undefined);
  const sourceLineNumbers = computed(() => sourceText.value.split(/\r\n|\n|\r/).map((_, index) => index + 1).join('\n'));

  function resetWebsitePreview() {
    projectVersion++;
    previewRequest++;
    preview.value = null;
    sourceRequest = undefined;
    reloadSource = false;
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

  async function loadSource(refresh = false) {
    const current = project.value;
    if (!current || current.kind !== 'website') return;
    if (sourceRequest?.project === current.id && sourceRequest.revision === current.revision) {
      reloadSource ||= refresh;
      return;
    }
    if (!refresh && source.value?.revision === current.revision) return;
    const request = { project: current.id, revision: current.revision };
    sourceRequest = request;
    try {
      const result = await api<ProjectSource>('projects/' + request.project + '/source');
      if (sourceRequest !== request || project.value?.id !== request.project || project.value.revision !== result.revision) return;
      source.value = result;
      if (!fileNames.value.includes(sourceFile.value)) sourceFile.value = fileNames.value.includes('index.html') ? 'index.html' : fileNames.value[0] ?? '';
    } catch (error) {
      if (sourceRequest === request && project.value?.revision === request.revision) workspaceError.value = message(error);
    } finally {
      if (sourceRequest === request) {
        sourceRequest = undefined;
        if (reloadSource) {
          reloadSource = false;
          void loadSource(true);
        }
      }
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
    tab, source, sourceFile, fileNames, fileSizes, sourceText, sourceLineNumbers, binaryFile, binaryFileUrl,
    material, materialText, materialError, materialDownloadUrl, materialPage, materialHasNext,
    preview, activePreviewRevision, previewError, starting, dataOpened,
    loadPreview, loadSource, resetWebsitePreview, setTab,
    startPreview: (draft = false) => changePreviewState('start', draft),
    stopPreview: () => changePreviewState('stop')
  };
}
