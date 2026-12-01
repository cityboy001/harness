<script setup lang="ts">
import { computed, defineComponent, h, markRaw, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Check, CircleAlert, ImagePlus, LoaderCircle, Quote, RefreshCw, Save } from 'lucide-vue-next';
import { DefaultBubble, Image, OStarterKit, YiiEditor } from '@yiitap/vue';
import type { Editor } from '@yiitap/vue';
import '@yiitap/vue/dist/vue.css';
import KnowledgeHitBanner from './KnowledgeHitBanner.vue';
import { clearSourceMark, findSourceText, markSourceText, sourceAnchors } from './source-location';
import { api, message, uploadFile, type KnowledgeNode, type KnowledgeNodeDetail, type KnowledgeDocumentSelection } from '../api';

const props = defineProps<{
  projectId: string;
  node: KnowledgeNodeDetail;
  highlightText?: string;
  sourceExcerpt?: string;
  hitHintVisible: boolean;
  agentBusy?: boolean;
}>();

const emit = defineEmits<{
  saved: [node: KnowledgeNode];
  reindex: [node: KnowledgeNode];
  'dismiss-hit-hint': [];
  'ask-selection': [selection: KnowledgeDocumentSelection];
}>();

const title = ref(props.node.name);
const saving = ref(false);
const imageUploading = ref(false);
const imageUploadError = ref('');
const dirty = ref(false);
const saveError = ref('');
const lastSavedAt = ref(props.node.updated);
const sourceMiss = ref(false);
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let editorInstance: Editor | null = null;
let saveInFlight: Promise<void> | undefined;
let imageUploadInFlight: Promise<void> | undefined;
let editRevision = 0;
let componentAlive = true;
const imageFilePicker = ref<HTMLInputElement>();

interface UploadedKnowledgeImage { id: string; src: string; name: string }

const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const imageExtensionByMime: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg',
  'image/webp': '.webp', 'image/gif': '.gif', 'image/bmp': '.bmp'
};
const mimeByImageExtension: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp'
};

function parseInitialJson(raw: string | null): Record<string, unknown> {
  if (!raw) return { type: 'doc', content: [{ type: 'paragraph' }] };
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // 若非合法 JSON 则初始化空白文档
  }
  return { type: 'doc', content: [{ type: 'paragraph' }] };
}

const initialContent = parseInitialJson(props.node.content_json);

function askSelectedText() {
  if (!editorInstance || props.agentBusy) return;
  const { doc, selection: { from, to, empty } } = editorInstance.state;
  const text = doc.textBetween(from, to, '\n\n');
  if (empty || !text.trim()) return;
  if (text.length > 12000) {
    saveError.value = '一次最多引用 12000 字，请缩小选区。';
    return;
  }
  const blocks: number[] = [];
  doc.forEach((node, offset, index) => {
    if (from < offset + node.nodeSize && to > offset) blocks.push(index);
  });
  if (!blocks.length) return;
  emit('ask-selection', { text, from, to, startBlock: blocks[0], endBlock: blocks.at(-1)! });
}

const SelectionQuoteButton = markRaw(defineComponent({
  name: 'KnowledgeSelectionQuoteButton',
  props: ['editor'],
  setup: () => () => h('button', {
    type: 'button', class: 'kb-selection-quote',
    disabled: props.agentBusy,
    onMousedown: (event: MouseEvent) => event.preventDefault(),
    onClick: askSelectedText
  }, [h(Quote, { size: 14, 'aria-hidden': true }), '引用'])
}));
// Yiitap 运行时支持自定义菜单组件，但其 bubbleMenu 声明仍为 string[]。
const selectionBubbleMenu = [SelectionQuoteButton, ...DefaultBubble.filter(item => item !== 'ai')] as unknown as string[];

const editorOptions = computed(() => ({
  content: initialContent,
  locale: 'zh-Hans',
  editable: true,
  showMainMenu: true,
  showBubbleMenu: true,
  showFloatingMenu: false,
  bubbleMenu: selectionBubbleMenu,
  sideMenu: {
    show: true,
    add: 'menu' as const,
    addMenuOptions: null
  },
  pageView: 'page',
  extensions: [
    ...OStarterKit.configure({ UniqueID: false }),
    Image.configure({ allowBase64: false })
  ]
}));

function extractMarkdown(editor: Editor): string {
  const json = editor.getJSON();
  const markdownApi = (editor as unknown as { markdown?: { serialize?: (doc: unknown) => string } }).markdown;
  if (markdownApi?.serialize) {
    try {
      const serialized = markdownApi.serialize(json);
      if (typeof serialized === 'string' && serialized.trim()) return serialized.trim();
    } catch {
      // 序列化异常时使用编辑器纯文本
    }
  }
  return editor.getText({ blockSeparator: '\n\n' }).trim();
}

function scheduleSave() {
  editRevision++;
  dirty.value = true;
  saveError.value = '';
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    void persistNow();
  }, 1400);
}

async function locateEditorHit() {
  await nextTick();
  clearSourceMark();
  const anchors = sourceAnchors(props.highlightText, props.sourceExcerpt);
  const root = editorInstance?.view.dom;
  if (!root || !root.isConnected || !anchors.length) return;
  const match = findSourceText(root, 'p, h1, h2, h3, h4, h5, h6, pre', anchors);
  sourceMiss.value = !match;
  if (!match) return;
  markSourceText(match.element, match.needle);
  match.element.scrollIntoView({ block: 'center', inline: 'nearest' });
}

function onEditorCreate(editor: Editor) {
  editorInstance = editor;
  updateEditorEditable();
  void locateEditorHit();
}

function onEditorUpdate({ editor }: { editor: Editor }) {
  editorInstance = editor;
  scheduleSave();
}

function onTitleInput() {
  scheduleSave();
}

async function persistNow() {
  if (imageUploadInFlight) await imageUploadInFlight;
  if (saveInFlight) {
    await saveInFlight;
    if (!dirty.value || saveError.value) return;
  }
  saveInFlight = saveDocument();
  try { await saveInFlight; } finally { saveInFlight = undefined; }
}

async function saveDocument() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  const cleanTitle = title.value.trim() || '未命名文档';
  saving.value = true;
  const revision = editRevision;
  saveError.value = '';
  try {
    const updated = await api<KnowledgeNode>(
      'projects/' + props.projectId + '/knowledge/items/' + props.node.id + '/doc',
      'PUT',
      {
        name: cleanTitle,
        contentJson: editorInstance?.getJSON() ?? initialContent,
        contentMd: editorInstance ? extractMarkdown(editorInstance) : props.node.content_md ?? ''
      }
    );
    if (editRevision === revision) dirty.value = false;
    lastSavedAt.value = updated.updated;
    emit('saved', updated);
  } catch (cause) {
    saveError.value = message(cause);
  } finally {
    saving.value = false;
  }
}

function updateEditorEditable() {
  editorInstance?.setEditable(!props.agentBusy && !imageUploading.value, false);
}

function normalizedImageFile(file: File, index: number): File {
  const originalName = file.name.trim();
  const nameExtension = originalName.match(/\.(png|jpe?g|webp|gif|bmp)$/i)?.[0].toLowerCase();
  const extension = imageExtensionByMime[file.type.toLowerCase()] ?? nameExtension;
  if (!extension || !imageExtensions.has(extension)) {
    throw new Error('只支持 PNG、JPEG、WebP、GIF 或 BMP 图片。');
  }
  const stem = originalName.replace(/\.[^.]*$/, '').replace(/[\/\\\u0000-\u001f\u007f]/g, '_').trim().slice(0, 160);
  const name = (stem || `粘贴图片-${Date.now()}-${index + 1}`) + extension;
  return new File([file], name, { type: file.type || mimeByImageExtension[extension] });
}

async function uploadAndInsertImages(files: File[]) {
  if (!files.length || !editorInstance || props.agentBusy) return;
  imageUploading.value = true;
  imageUploadError.value = '';
  saveError.value = '';
  updateEditorEditable();
  const uploaded: UploadedKnowledgeImage[] = [];
  const docPath = `projects/${encodeURIComponent(props.projectId)}/knowledge/items/${encodeURIComponent(props.node.id)}`;
  try {
    if (saveInFlight) await saveInFlight;
    for (const [index, original] of files.entries()) {
      const file = normalizedImageFile(original, index);
      const image = await uploadFile<UploadedKnowledgeImage>(
        `${docPath}/images?name=${encodeURIComponent(file.name)}`,
        file,
        () => {}
      );
      uploaded.push(image);
    }
    if (!componentAlive || !editorInstance) throw new Error('文档已关闭，图片没有插入。');
    const inserted = editorInstance.chain().focus().insertContent(uploaded.map(image => ({
      type: 'image', attrs: { src: image.src, alt: image.name, title: image.name }
    }))).run();
    if (!inserted) throw new Error('图片已上传，但没有插入到正文中，请重试。');
    imageUploadError.value = '';
  } catch (cause) {
    await Promise.allSettled(uploaded.map(image => api(
      `${docPath}/images/${encodeURIComponent(image.id)}`,
      'DELETE'
    )));
    if (componentAlive) imageUploadError.value = message(cause);
  } finally {
    imageUploading.value = false;
    updateEditorEditable();
  }
}

function insertImages(files: File[]) {
  if (imageUploadInFlight) return imageUploadInFlight;
  const task = uploadAndInsertImages(files);
  const wrapped = task.finally(() => {
    if (imageUploadInFlight === wrapped) imageUploadInFlight = undefined;
  });
  imageUploadInFlight = wrapped;
  return wrapped;
}

function onEditorPaste(event: ClipboardEvent) {
  const clipboard = event.clipboardData;
  if (!clipboard) return;
  const files = new Set<File>();
  for (const item of Array.from(clipboard.items)) {
    if (item.kind === 'file' && item.type.toLowerCase().startsWith('image/')) {
      const file = item.getAsFile();
      if (file) files.add(file);
    }
  }
  for (const file of Array.from(clipboard.files)) {
    if (file.type.toLowerCase().startsWith('image/')) files.add(file);
  }
  if (!files.size) return;
  event.preventDefault();
  event.stopPropagation();
  if (props.agentBusy || imageUploading.value) {
    imageUploadError.value = '请等当前操作完成后再插入图片。';
    return;
  }
  void insertImages([...files]);
}

function onImageFilesSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = '';
  void insertImages(files);
}

function onKeydown(event: KeyboardEvent) {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
    event.preventDefault();
    if (!props.agentBusy) void persistNow();
  }
}

watch(() => props.node.name, (next) => {
  if (!dirty.value && next !== title.value) title.value = next;
});

watch(() => props.agentBusy, updateEditorEditable);
watch(() => props.node.content_json, (raw) => {
  if (!editorInstance || dirty.value || saving.value || !raw) return;
  const content = parseInitialJson(raw);
  if (JSON.stringify(editorInstance.getJSON()) !== JSON.stringify(content)) {
    editorInstance.commands.setContent(content, { emitUpdate: false });
  }
});

defineExpose({
  async flush(selection?: KnowledgeDocumentSelection) {
    if (imageUploadInFlight) await imageUploadInFlight;
    if (imageUploadError.value) throw new Error(imageUploadError.value);
    if (selection && (!editorInstance || selection.to > editorInstance.state.doc.content.size
      || editorInstance.state.doc.textBetween(selection.from, selection.to, '\n\n') !== selection.text)) {
      throw new Error('引用的文字位置已变化，请重新选择后再发送。');
    }
    if (dirty.value || saving.value || saveInFlight || saveError.value) await persistNow();
    if (saveError.value || dirty.value) throw new Error(saveError.value || '请先完成文档保存。');
  }
});

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
});

watch([() => props.highlightText, () => props.sourceExcerpt], () => {
  sourceMiss.value = false;
  void locateEditorHit();
});

onBeforeUnmount(() => {
  componentAlive = false;
  clearSourceMark();
  window.removeEventListener('keydown', onKeydown);
  if (saveTimer) clearTimeout(saveTimer);
  if (dirty.value && !saving.value) {
    void persistNow();
  }
});

const statusText = computed(() => {
  if (imageUploading.value) return '正在上传图片…';
  if (saving.value) return '正在保存…';
  if (dirty.value) return '有未保存修改';
  if (props.node.state === 'indexing') return '正在切片并更新向量索引…';
  if (props.node.state === 'failed') return '向量索引失败';
  if (props.node.chunk_count > 0) return `已保存并索引（${props.node.chunk_count} 切片）`;
  return '已保存';
});
</script>

<template>
  <div class="kb-doc-editor">
    <div class="kb-doc-toolbar">
      <div class="kb-doc-status">
        <LoaderCircle v-if="saving || imageUploading || node.state === 'indexing'" :size="14" class="spin" />
        <CircleAlert v-else-if="node.state === 'failed' || saveError || imageUploadError" :size="14" class="danger-text" />
        <Check v-else :size="14" class="kb-ok-icon" />
        <span>{{ imageUploadError || saveError || statusText }}</span>
        <span v-if="node.error && node.state === 'failed'" class="kb-row-error">（{{ node.error }}）</span>
      </div>

      <div class="kb-doc-actions">
        <button
          type="button"
          class="quiet"
          aria-label="上传图片"
          title="上传图片或粘贴图片到正文"
          :disabled="agentBusy || imageUploading || saving"
          @click="imageFilePicker?.click()"
        >
          <ImagePlus :size="14" /> 上传图片
        </button>
        <button
          v-if="node.state === 'failed'"
          type="button"
          class="quiet"
          @click="emit('reindex', node)"
        >
          <RefreshCw :size="14" /> 重新索引
        </button>
        <button type="button" class="primary" :disabled="saving || imageUploading || agentBusy" @click="persistNow">
          <Save :size="14" /> 保存
        </button>
      </div>
    </div>

    <KnowledgeHitBanner
      v-if="hitHintVisible && (highlightText || sourceExcerpt)"
      :text="highlightText || sourceExcerpt || ''"
      @dismiss="emit('dismiss-hit-hint')"
    >
      <span v-if="sourceMiss">未能在文档中定位到这段文字。</span>
    </KnowledgeHitBanner>

    <div class="kb-doc-canvas">
      <input
        v-model="title"
        type="text"
        class="kb-doc-title-input"
        maxlength="180"
        placeholder="请输入文档标题…"
        aria-label="文档标题"
        :disabled="agentBusy"
        @input="onTitleInput"
      >
      <div class="kb-yiitap-wrap">
        <input
          ref="imageFilePicker"
          class="kb-image-file-input"
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif,image/bmp"
          multiple
          aria-label="选择要插入的图片"
          @change="onImageFilesSelected"
        >
        <YiiEditor
          v-bind="editorOptions"
          @paste.capture="onEditorPaste"
          @create="onEditorCreate"
          @update="onEditorUpdate"
        />
      </div>
    </div>
  </div>
</template>
