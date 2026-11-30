<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import {
  CircleAlert, Download, Eye, FileText, LoaderCircle, RefreshCw
} from 'lucide-vue-next';
import KnowledgeImagePreview from './KnowledgeImagePreview.vue';
import { isImagePreview } from './preview-format';
import KnowledgeHitBanner from './KnowledgeHitBanner.vue';
import { clearSourceMark, findSourceText, markSourceText, sourceAnchors } from './source-location';
import { api, message, type KnowledgeNode, type KnowledgeNodeDetail, type KnowledgeSheetPreview } from '../api';

const props = defineProps<{
  projectId: string;
  node: KnowledgeNodeDetail;
  loadingDetail: boolean;
  highlightText?: string;
  sourceExcerpt?: string;
  hitHintVisible: boolean;
}>();

const emit = defineEmits<{
  reindex: [node: KnowledgeNode];
  'dismiss-hit-hint': [];
}>();

const ext = computed(() => (props.node.ext ?? '').toLowerCase());
const isPdf = computed(() => ext.value === '.pdf');
const isDocx = computed(() => ext.value === '.docx');
const isPptx = computed(() => ext.value === '.pptx');
const isXlsx = computed(() => ext.value === '.xlsx');
const isImage = computed(() => isImagePreview(ext.value));
const isText = computed(() => !(isPdf.value || isDocx.value || isPptx.value || isXlsx.value || isImage.value));

const sourceMiss = ref(false);
const viewMode = ref<'original' | 'extracted'>('original');
const extractedMark = ref<HTMLElement>();
const loading = ref(false);
const renderError = ref('');
const sheetData = ref<KnowledgeSheetPreview | null>(null);
const activeSheetIndex = ref(0);
const sheetTable = ref<HTMLElement>();
const docxContainer = ref<HTMLElement>();
const previewStage = ref<HTMLElement>();
const pptxContainer = ref<HTMLElement>();
const pptxNav = ref<HTMLElement>();
const slideCount = ref(0);
const activeSlide = ref(0);
let slideElements: HTMLElement[] = [];
let thumbnailFrame = 0;
let navigationScrollTop: number | null = null;

let pptxInstance: { destroy(): void } | null = null;
let loadSeq = 0;
let pendingOriginalLocation: (() => void) | undefined;

const rawUrl = computed(() =>
  new URL('./api/projects/' + props.projectId + '/knowledge/items/' + props.node.id + '/raw', location.href).href
);
const downloadUrl = computed(() => rawUrl.value + '?download=1');

function destroyPptx() {
  cancelAnimationFrame(thumbnailFrame);
  navigationScrollTop = null;
  slideElements = [];
  slideCount.value = 0;
  activeSlide.value = 0;
  if (pptxInstance) {
    try {
      pptxInstance.destroy();
    } catch {
      // 忽略预览器销毁异常
    }
    pptxInstance = null;
  }
}

function renderThumbnails() {
  const previews = pptxNav.value?.querySelectorAll<HTMLElement>('.kb-pptx-thumb-preview');
  previews?.forEach((preview, index) => {
    const slide = slideElements[index];
    const { width, height } = slide.getBoundingClientRect();
    if (!width || !height) return;
    const scale = preview.clientWidth / width;
    const clone = slide.cloneNode(true) as HTMLElement;
    clone.style.margin = '0';
    clone.style.transformOrigin = 'top left';
    clone.style.transform = `scale(${scale})`;
    preview.style.aspectRatio = `${width} / ${height}`;
    // Slides may reuse SVG IDs. Keep each thumbnail in its own DOM scope.
    const shadow = preview.shadowRoot ?? preview.attachShadow({ mode: 'open' });
    shadow.replaceChildren(clone);
  });
}

function goToSlide(index: number) {
  const host = pptxContainer.value;
  const slide = slideElements[index];
  if (!host || !slide) return;
  host.scrollTop += slide.getBoundingClientRect().top - host.getBoundingClientRect().top - 16;
  navigationScrollTop = host.scrollTop;
  activeSlide.value = index;
}

function updateActiveSlide() {
  const host = pptxContainer.value;
  if (!host || !slideElements.length) return;
  if (host.scrollTop === navigationScrollTop) return;
  navigationScrollTop = null;
  if (host.scrollTop + host.clientHeight >= host.scrollHeight - 1) {
    activeSlide.value = slideElements.length - 1;
    return;
  }
  const visible = host.getBoundingClientRect();
  let bestIndex = activeSlide.value;
  let bestVisibleHeight = 0;
  for (const [index, slide] of slideElements.entries()) {
    const bounds = slide.getBoundingClientRect();
    if (bounds.top >= visible.bottom) break;
    const height = Math.min(bounds.bottom, visible.bottom) - Math.max(bounds.top, visible.top);
    if (height > bestVisibleHeight) {
      bestVisibleHeight = height;
      bestIndex = index;
    }
  }
  activeSlide.value = bestIndex;
}

watch(activeSlide, async (index) => {
  await nextTick();
  const rail = pptxNav.value;
  const button = rail?.children[index];
  if (!rail || !button) return;
  const bounds = rail.getBoundingClientRect();
  const item = button.getBoundingClientRect();
  if (item.top < bounds.top) rail.scrollTop += item.top - bounds.top;
  else if (item.bottom > bounds.bottom) rail.scrollTop += item.bottom - bounds.bottom;
});

async function fetchRawBuffer(): Promise<ArrayBuffer> {
  const response = await fetch(rawUrl.value, { credentials: 'same-origin' });
  if (!response.ok) {
    throw new Error('读取原始文件失败（HTTP ' + response.status + '）。');
  }
  return response.arrayBuffer();
}

async function preparePptxPreview(): Promise<ArrayBuffer> {
  const [{ default: JSZip }, buffer] = await Promise.all([import('jszip'), fetchRawBuffer()]);
  const zip = await JSZip.loadAsync(buffer);
  const manifestPath = '[Content_Types].xml';
  const manifest = zip.file(manifestPath);
  if (!manifest) throw new Error('此 PPTX 缺少文件清单。');

  const xml = new DOMParser().parseFromString(await manifest.async('string'), 'application/xml');
  if (xml.documentElement.localName !== 'Types') throw new Error('此 PPTX 的文件清单无法读取。');
  const missingParts = [...xml.getElementsByTagNameNS(xml.documentElement.namespaceURI, 'Override')]
    .filter((entry) => {
      const part = entry.getAttribute('PartName');
      return part?.startsWith('/') && !zip.file(part.slice(1));
    });
  if (!missingParts.length) return buffer;

  // Some exporters leave stale master declarations that stop the previewer early.
  for (const entry of missingParts) entry.remove();
  zip.file(manifestPath, new XMLSerializer().serializeToString(xml));
  return zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
}

async function renderOriginal(locate = false) {
  clearSourceMark();
  let destination: (() => void) | undefined;
  const anchors = locate ? sourceAnchors(props.highlightText, props.sourceExcerpt, isXlsx.value) : [];
  const seq = ++loadSeq;
  pendingOriginalLocation = undefined;
  renderError.value = '';
  destroyPptx();
  if (isPdf.value || isImage.value || isText.value) {
    loading.value = false;
    return;
  }

  loading.value = true;
  try {
    if (isXlsx.value) {
      const params = new URLSearchParams();
      for (const anchor of anchors) params.append('q', anchor);
      const path = 'projects/' + props.projectId + '/knowledge/items/' + props.node.id + '/sheet-preview';
      const data = await api<KnowledgeSheetPreview>(path + (params.size ? '?' + params : ''));
      if (seq !== loadSeq) return;
      sheetData.value = data;
      activeSheetIndex.value = data.location?.sheetIndex ?? 0;
      if (data.location) {
        destination = () => sheetTable.value?.querySelector('.is-source-cell')
          ?.scrollIntoView({ block: 'center', inline: 'center' });
      }
      return;
    }

    if (isDocx.value) {
      const [{ renderAsync }, buffer] = await Promise.all([import('docx-preview'), fetchRawBuffer()]);
      if (seq !== loadSeq) return;
      await nextTick();
      const host = docxContainer.value;
      if (!host) return;
      host.innerHTML = '';
      await renderAsync(buffer, host, undefined, {
        className: 'kb-docx-render',
        inWrapper: true,
        ignoreWidth: false,
        ignoreHeight: false,
        breakPages: true
      });
      if (seq !== loadSeq) return;
      const match = findSourceText(host, 'p, h1, h2, h3, h4, h5, h6', anchors);
      if (match) destination = () => {
        markSourceText(match.element, match.needle);
        match.element.scrollIntoView({ block: 'center', inline: 'nearest' });
      };
      return;
    }

    if (isPptx.value) {
      const [{ init: initPptxPreview }, buffer] = await Promise.all([import('pptx-preview'), preparePptxPreview()]);
      await nextTick();
      if (seq !== loadSeq) return;
      const host = pptxContainer.value;
      if (!host) return;
      host.innerHTML = '';
      const stage = previewStage.value;
      const railWidth = stage ? parseFloat(getComputedStyle(stage).getPropertyValue('--kb-pptx-nav-width')) : 144;
      const availableWidth = (stage?.parentElement?.clientWidth ?? 672) - railWidth - 32;
      const width = Math.max(1, Math.min(availableWidth, 1080));
      const viewer = initPptxPreview(host, { width });
      pptxInstance = viewer;
      await viewer.preview(buffer);
      if (seq !== loadSeq) return;
      slideElements = [...host.querySelectorAll<HTMLElement>('.pptx-preview-slide-wrapper')];
      if (!slideElements.length) throw new Error('无法渲染此 PPTX 的幻灯片，可下载原文件查看。');
      slideCount.value = slideElements.length;
      thumbnailFrame = requestAnimationFrame(renderThumbnails);
      const match = findSourceText(host, '.slide-wrapper .text-wrapper', anchors);
      const slide = match?.element.closest<HTMLElement>('.pptx-preview-slide-wrapper');
      const index = slide ? slideElements.indexOf(slide) : -1;
      if (match && index >= 0) destination = () => {
        markSourceText(match.element, match.needle);
        goToSlide(index);
      };
    }
  } catch (cause) {
    if (seq === loadSeq) renderError.value = message(cause);
  } finally {
    if (seq === loadSeq) {
      loading.value = false;
      sourceMiss.value = locate && !destination && !renderError.value;
      if (destination) {
        pendingOriginalLocation = destination;
        await nextTick();
        if (seq === loadSeq) locateInOriginal();
      }
    }
  }
}

function locateInOriginal() {
  if (viewMode.value !== 'original' || !pendingOriginalLocation) return;
  const locate = pendingOriginalLocation;
  pendingOriginalLocation = undefined;
  locate();
}

const extractedMatch = computed(() => {
  const text = props.node.content_md ?? '';
  const lower = text.toLowerCase();
  for (const anchor of sourceAnchors(props.highlightText, props.sourceExcerpt)) {
    const start = lower.indexOf(anchor.toLowerCase());
    if (start < 0) continue;
    const end = start + anchor.length;
    return { before: text.slice(0, start), hit: text.slice(start, end), after: text.slice(end) };
  }
  return null;
});

watch(viewMode, (mode) => {
  if (mode === 'original') {
    if (isPptx.value) renderThumbnails();
    locateInOriginal();
  }
  else extractedMark.value?.scrollIntoView({ block: 'center' });
}, { flush: 'post' });

watch(
  [() => props.node.id, () => props.highlightText, () => props.sourceExcerpt],
  ([, highlight, excerpt]) => {
    viewMode.value = isImage.value && extractedMatch.value ? 'extracted' : 'original';
    sheetData.value = null;
    sourceMiss.value = false;
    void renderOriginal(Boolean(highlight || excerpt));
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  loadSeq++;
  clearSourceMark();
  destroyPptx();
});

const stateLabel = computed(() => {
  const map: Record<KnowledgeNode['state'], string> = {
    uploading: '上传中',
    parsing: 'MinerU 解析中',
    indexing: '向量化索引中',
    ready: props.node.chunk_count > 0 ? `已索引（${props.node.chunk_count} 切片）` : '已就绪',
    failed: '索引失败'
  };
  return map[props.node.state];
});

const activeSheet = computed(() => sheetData.value?.sheets[activeSheetIndex.value] ?? null);

function isSourceCell(rowIndex: number, columnIndex: number) {
  const hit = sheetData.value?.location;
  const sheet = activeSheet.value;
  return Boolean(hit && sheet && hit.sheetIndex === activeSheetIndex.value
    && hit.row === rowIndex + (sheet.rowStart ?? 1)
    && hit.column === columnIndex + (sheet.columnStart ?? 1));
}
</script>

<template>
  <div class="kb-file-preview">
    <div class="kb-preview-toolbar">
      <div class="kb-preview-meta">
        <span class="kb-type-tag">{{ (node.ext || '').replace(/^\./, '').toUpperCase() || 'FILE' }}</span>
        <span class="kb-state-badge" :class="'state-' + node.state" :title="node.error || ''">
          <LoaderCircle v-if="['uploading', 'parsing', 'indexing'].includes(node.state)" :size="12" class="spin" />
          {{ stateLabel }}
        </span>
        <span class="meta">只读预览</span>
      </div>

      <div class="kb-preview-controls">
        <div v-if="!isText" class="kb-segmented" aria-label="预览内容">
          <button type="button" :aria-pressed="viewMode === 'original'" @click="viewMode = 'original'">
            <Eye :size="14" /> 原文件预览
          </button>
          <button type="button" :aria-pressed="viewMode === 'extracted'" @click="viewMode = 'extracted'">
            <FileText :size="14" /> 提取正文
          </button>
        </div>
        <button
          v-if="node.state === 'failed' || node.state === 'ready'"
          type="button"
          class="quiet"
          title="重新切片并向量化"
          @click="emit('reindex', node)"
        >
          <RefreshCw :size="14" /> 重新索引
        </button>

        <a :href="downloadUrl" class="kb-download-link" download>
          <Download :size="14" /> 下载
        </a>
      </div>
    </div>

    <div v-if="node.error && node.state === 'failed'" class="kb-preview-alert" role="alert">
      <CircleAlert :size="15" />
      <span>{{ node.error }}</span>
    </div>

    <KnowledgeHitBanner
      v-if="hitHintVisible && (highlightText || sourceExcerpt)"
      :text="highlightText || sourceExcerpt || ''"
      @dismiss="emit('dismiss-hit-hint')"
    >
      <span v-if="sourceMiss && viewMode === 'original'">未能定位到原文件中的位置。</span>
    </KnowledgeHitBanner>

    <div v-show="viewMode === 'original'" ref="previewStage" class="kb-preview-stage">
      <div v-if="loading" class="kb-preview-empty">
        <LoaderCircle :size="24" class="spin" />
        <p>正在渲染文件预览…</p>
      </div>
      <div v-else-if="renderError" class="kb-preview-empty">
        <CircleAlert :size="24" class="danger-text" />
        <p class="danger-text">{{ renderError }}</p>
        <a :href="downloadUrl" class="kb-download-link" download><Download :size="14" /> 下载原文件查看</a>
      </div>

      <iframe
        v-else-if="isPdf"
        :src="rawUrl"
        :title="node.name"
        class="kb-pdf-frame"
      ></iframe>

      <KnowledgeImagePreview v-else-if="isImage" :key="rawUrl" :src="rawUrl" :name="node.name" />

      <div v-else-if="isXlsx && sheetData" class="kb-xlsx-stage">
        <div class="kb-sheet-tabs" role="tablist">
          <button
            v-for="(sheet, idx) in sheetData.sheets"
            :key="sheet.name + idx"
            type="button"
            role="tab"
            :aria-selected="idx === activeSheetIndex"
            :class="{ active: idx === activeSheetIndex }"
            @click="activeSheetIndex = idx"
          >
            {{ sheet.name }}
          </button>
        </div>
        <div v-if="activeSheet" ref="sheetTable" class="kb-sheet-table-wrap">
          <p v-if="activeSheet.truncated" class="kb-sheet-note">
            该工作表共 {{ activeSheet.totalRows }} 行，当前显示其中 {{ activeSheet.rows.length }} 行。
          </p>
          <table class="kb-sheet-table">
            <tbody>
              <tr v-for="(row, rIdx) in activeSheet.rows" :key="rIdx" :class="{ 'is-header': rIdx === 0 && (activeSheet.rowStart ?? 1) === 1 }">
                <td class="kb-sheet-row-num">{{ rIdx + (activeSheet.rowStart ?? 1) }}</td>
                <td
                v-for="(cell, cIdx) in row"
                :key="cIdx"
                :class="{ 'is-source-cell': isSourceCell(rIdx, cIdx) }"
              >{{ cell }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div v-else-if="isText" class="kb-text-original">
        <pre v-if="node.content_md != null">{{ node.content_md }}</pre>
        <p v-else-if="loadingDetail" class="meta" role="status">正在加载文本…</p>
        <p v-else class="kb-preview-empty">无法预览此文件，可以下载原文件查看。</p>
      </div>

      <div v-show="!loading && !renderError && isDocx" ref="docxContainer" class="kb-docx-host"></div>
      <div v-if="isPptx" v-show="!loading && !renderError" class="kb-pptx-layout">
        <nav ref="pptxNav" class="kb-pptx-nav" aria-label="幻灯片导航">
          <button
            v-for="page in slideCount"
            :key="page"
            type="button"
            class="kb-pptx-thumb"
            :aria-label="`第 ${page} 张幻灯片`"
            :aria-current="page === activeSlide + 1 ? 'page' : undefined"
            @click="goToSlide(page - 1)"
          >
            <span class="kb-pptx-thumb-preview" aria-hidden="true"></span>
            <span aria-hidden="true">{{ page }}</span>
          </button>
        </nav>
        <div ref="pptxContainer" class="kb-pptx-host" @scroll.passive="updateActiveSlide"></div>
      </div>
    </div>

    <div v-if="viewMode === 'extracted'" class="kb-text-original">
      <pre v-if="extractedMatch">{{ extractedMatch.before }}<mark ref="extractedMark">{{ extractedMatch.hit }}</mark>{{ extractedMatch.after }}</pre>
      <pre v-else-if="node.content_md">{{ node.content_md }}</pre>
      <div v-else-if="loadingDetail" class="kb-preview-empty" role="status">
        <LoaderCircle :size="24" class="spin" />
        <p>正在加载提取正文…</p>
      </div>
      <div v-else class="kb-preview-empty">
        <p>{{ node.state === 'parsing' ? '正在提取文件中的文字…' : '暂无提取正文。' }}</p>
      </div>
    </div>
  </div>
</template>
