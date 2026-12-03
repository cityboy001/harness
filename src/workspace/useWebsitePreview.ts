import { computed, ref, type Ref } from 'vue';
import { api, message, type PreviewSite, type Project, type Revision } from '../api';

type WebsiteTab = 'preview' | 'source' | 'data';

export function useWebsitePreview(project: Ref<Project | null>, workspaceError: Ref<string>) {
  const tab = ref<WebsiteTab>('preview');
  const source = ref<Revision | null>(null);
  const sourceFile = ref('');
  const preview = ref<PreviewSite | null>(null);
  const previewReload = ref(0);
  const previewError = ref('');
  const starting = ref(false);

  let projectVersion = 0;
  let previewRequestVersion = 0;

  const fileNames = computed(() => [...Object.keys(source.value?.files ?? {}), ...Object.keys(source.value?.binaryFiles ?? {})].sort());
  const sourceText = computed(() => source.value?.files[sourceFile.value] ?? '');
  const binaryFile = computed(() => source.value?.binaryFiles?.[sourceFile.value]);
  const binaryFileUrl = computed(() => binaryFile.value && source.value && project.value
    ? './api/projects/' + project.value.id + '/preview/file?' + new URLSearchParams({ revision: source.value.revision, path: sourceFile.value })
    : undefined);
  const sourceLineNumbers = computed(() => sourceText.value.split(/\r\n|\n|\r/).map((_, index) => index + 1).join('\n'));

  function clearPreview() {
    previewRequestVersion++;
    preview.value = null;
  }

  function resetWebsitePreview() {
    projectVersion++;
    clearPreview();
    source.value = null;
    sourceFile.value = '';
    previewError.value = '';
    starting.value = false;
    tab.value = 'preview';
  }

  async function loadPreview() {
    const id = project.value?.id;
    const token = ++previewRequestVersion;
    if (!id) return;
    previewError.value = '';
    try {
      const result = await api<PreviewSite>('projects/' + id + '/preview?frame=1');
      if (token !== previewRequestVersion) return;
      preview.value = result;
      previewReload.value++;
    } catch (error) {
      if (token !== previewRequestVersion) return;
      previewError.value = message(error);
    }
  }

  async function loadSource() {
    const id = project.value?.id;
    const token = projectVersion;
    if (!id || !project.value?.revision) return;
    try {
      const result = await api<Revision>('projects/' + id + '/source');
      if (token !== projectVersion) return;
      source.value = result;
      if (!fileNames.value.includes(sourceFile.value)) sourceFile.value = 'index.html';
    } catch (error) {
      if (token === projectVersion) workspaceError.value = message(error);
    }
  }

  function setTab(next: WebsiteTab) {
    tab.value = next;
    if (next === 'source' && source.value?.revision !== project.value?.revision) void loadSource();
  }

  async function changePreviewState(action: 'start' | 'stop', draft: boolean) {
    if (!project.value) return;
    const token = projectVersion;
    starting.value = true;
    previewError.value = '';
    try {
      const updated = await api<Project>('projects/' + project.value.id + '/preview/' + action, 'POST', { draft });
      if (token !== projectVersion) return;
      project.value = updated;
      if (action === 'start' || updated.preview === 'running' || updated.draftRevision) await loadPreview();
      else clearPreview();
    } catch (error) {
      if (token === projectVersion) previewError.value = message(error);
    } finally {
      if (token === projectVersion) starting.value = false;
    }
  }

  function startPreview(version: 'published' | 'draft' = 'published') {
    return changePreviewState('start', version === 'draft');
  }

  function stopPreview() {
    return changePreviewState('stop', false);
  }

  return {
    tab, source, sourceFile, fileNames, sourceText, sourceLineNumbers, binaryFile, binaryFileUrl,
    preview, previewReload, previewError, starting,
    loadPreview, loadSource, clearPreview, resetWebsitePreview, setTab, startPreview, stopPreview
  };
}
