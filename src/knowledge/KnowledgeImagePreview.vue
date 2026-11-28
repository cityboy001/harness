<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { CircleAlert, LoaderCircle, Maximize, ZoomIn, ZoomOut } from 'lucide-vue-next';

defineProps<{ src: string; name: string }>();

const viewport = ref<HTMLDivElement>();
const size = ref({ width: 0, height: 0 });
const image = ref({ width: 0, height: 0 });
const scale = ref(1);
const offset = ref({ x: 0, y: 0 });
const error = ref(false);
const dragging = ref(false);
let fitted = true;
let pointer: { id: number; x: number; y: number } | undefined;
let observer: ResizeObserver;

const ready = computed(() => image.value.width > 0 && size.value.width > 0 && size.value.height > 0);
const fitScale = computed(() => Math.min(
  1,
  Math.max(1, size.value.width - 48) / Math.max(1, image.value.width),
  Math.max(1, size.value.height - 48) / Math.max(1, image.value.height)
));
const minScale = computed(() => Math.min(0.1, fitScale.value));
const maxScale = 8;
const canPan = computed(() => ready.value && (
  image.value.width * scale.value > size.value.width ||
  image.value.height * scale.value > size.value.height
));

const imageStyle = computed(() => ({
  width: image.value.width + 'px',
  height: image.value.height + 'px',
  transform: `translate(${offset.value.x}px, ${offset.value.y}px) scale(${scale.value})`
}));

function constrainOffset(x: number, y: number) {
  const limitX = Math.max(0, (image.value.width * scale.value - size.value.width) / 2);
  const limitY = Math.max(0, (image.value.height * scale.value - size.value.height) / 2);
  offset.value = {
    x: Math.min(limitX, Math.max(-limitX, x)),
    y: Math.min(limitY, Math.max(-limitY, y))
  };
}

function fitImage() {
  fitted = true;
  scale.value = fitScale.value;
  offset.value = { x: 0, y: 0 };
}

function measureViewport() {
  const host = viewport.value;
  if (!host?.clientWidth || !host.clientHeight) return;
  size.value = { width: host.clientWidth, height: host.clientHeight };
  if (fitted) fitImage();
  else constrainOffset(offset.value.x, offset.value.y);
}

function imageLoaded(event: Event) {
  const element = event.currentTarget as HTMLImageElement;
  image.value = { width: element.naturalWidth, height: element.naturalHeight };
  measureViewport();
}

function zoomTo(next: number, x = 0, y = 0) {
  if (!ready.value) return;
  const target = Math.min(maxScale, Math.max(minScale.value, next));
  if (target === scale.value) return;
  const ratio = target / scale.value;
  fitted = false;
  scale.value = target;
  constrainOffset(x + (offset.value.x - x) * ratio, y + (offset.value.y - y) * ratio);
}

function actualSize() {
  if (!ready.value) return;
  zoomTo(1);
  fitted = false;
}

function wheelZoom(event: WheelEvent) {
  const bounds = viewport.value?.getBoundingClientRect();
  if (!ready.value || !bounds || !event.deltaY) return;
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bounds.height : 1;
  const delta = Math.max(-250, Math.min(250, event.deltaY * unit));
  zoomTo(
    scale.value * Math.exp(-delta * 0.002),
    event.clientX - bounds.left - bounds.width / 2,
    event.clientY - bounds.top - bounds.height / 2
  );
}

function startPan(event: PointerEvent) {
  if (!viewport.value || pointer || event.button !== 0 || !canPan.value) return;
  viewport.value.focus({ preventScroll: true });
  viewport.value.setPointerCapture(event.pointerId);
  pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
  dragging.value = true;
}

function movePan(event: PointerEvent) {
  if (event.pointerId !== pointer?.id) return;
  constrainOffset(offset.value.x + event.clientX - pointer.x, offset.value.y + event.clientY - pointer.y);
  pointer.x = event.clientX;
  pointer.y = event.clientY;
}

function endPan(event: PointerEvent) {
  if (event.pointerId !== pointer?.id) return;
  pointer = undefined;
  dragging.value = false;
}

function handleKey(event: KeyboardEvent) {
  if (!ready.value || event.ctrlKey || event.metaKey || event.altKey) return;
  switch (event.key) {
    case '+':
    case '=': zoomTo(scale.value * 1.25); break;
    case '-': zoomTo(scale.value / 1.25); break;
    case '0': fitImage(); break;
    case '1': actualSize(); break;
    case 'ArrowLeft': constrainOffset(offset.value.x + 48, offset.value.y); break;
    case 'ArrowRight': constrainOffset(offset.value.x - 48, offset.value.y); break;
    case 'ArrowUp': constrainOffset(offset.value.x, offset.value.y + 48); break;
    case 'ArrowDown': constrainOffset(offset.value.x, offset.value.y - 48); break;
    default: return;
  }
  event.preventDefault();
}

onMounted(() => {
  observer = new ResizeObserver(measureViewport);
  if (viewport.value) observer.observe(viewport.value);
  measureViewport();
});
onUnmounted(() => observer.disconnect());
</script>

<template>
  <div class="image-viewer">
    <div
      ref="viewport"
      class="image-viewport"
      :class="{ 'can-pan': canPan, 'is-dragging': dragging }"
      role="region"
      aria-label="图片预览，滚轮缩放，按住拖动。也可使用方向键和加减键。"
      tabindex="0"
      @wheel.prevent="wheelZoom"
      @pointerdown="startPan"
      @pointermove="movePan"
      @pointerup="endPan"
      @pointercancel="endPan"
      @lostpointercapture="endPan"
      @keydown="handleKey"
    >
      <div v-if="error" class="image-status" role="status">
        <CircleAlert :size="24" /> 图片加载失败，可下载原文件查看。
      </div>
      <template v-else>
        <div v-if="!ready" class="image-status" role="status">
          <LoaderCircle :size="24" class="spin" /> 正在加载图片…
        </div>
        <div class="image-origin">
          <img
            :src="src"
            :alt="name"
            :style="imageStyle"
            :class="{ 'is-loaded': ready }"
            draggable="false"
            @load="imageLoaded"
            @error="error = true"
          >
        </div>
      </template>
    </div>

    <div class="image-toolbar" role="group" aria-label="图片缩放">
      <div class="image-tools">
        <button type="button" title="缩小 (-)" aria-label="缩小" :disabled="!ready || scale <= minScale" @click="zoomTo(scale / 1.25)">
          <ZoomOut :size="16" />
        </button>
        <span class="image-scale" aria-label="当前缩放比例">{{ ready ? Number((scale * 100).toPrecision(3)) + '%' : '—' }}</span>
        <button type="button" title="放大 (+)" aria-label="放大" :disabled="!ready || scale >= maxScale" @click="zoomTo(scale * 1.25)">
          <ZoomIn :size="16" />
        </button>
        <span class="image-tool-divider" aria-hidden="true"></span>
        <button type="button" title="实际大小 (1)" aria-label="实际大小" :disabled="!ready" @click="actualSize">1:1</button>
        <button type="button" title="适应窗口 (0)" aria-label="适应窗口" :disabled="!ready" @click="fitImage">
          <Maximize :size="15" />
        </button>
      </div>
      <span v-if="ready" class="image-size">{{ image.width }} × {{ image.height }} px</span>
    </div>
  </div>
</template>

<style scoped>
.image-viewer {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.image-viewport {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: clip;
  touch-action: none;
  user-select: none;
  background: radial-gradient(circle, #cdd3dd 0.75px, transparent 1px) 0 0 / 16px 16px, #eef0f4;
}
.image-viewport:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.image-viewport.can-pan { cursor: grab; }
.image-viewport.is-dragging { cursor: grabbing; }
.image-origin {
  position: absolute;
  inset: 0;
  display: grid;
  place-content: center;
  pointer-events: none;
}
.image-origin img {
  display: block;
  max-width: none;
  max-height: none;
  visibility: hidden;
  background: repeating-conic-gradient(#e8ebf1 0% 25%, #fff 0% 50%) 0 0 / 16px 16px;
  box-shadow: 0 2px 14px #18263b24;
}
.image-origin img.is-loaded { visibility: visible; }
.image-status {
  position: absolute;
  inset: 0;
  display: grid;
  place-content: center;
  justify-items: center;
  gap: 10px;
  padding: 12px;
  color: var(--muted);
  text-align: center;
}
.image-toolbar {
  flex-shrink: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 6px 12px;
  padding: 6px 10px;
  border-top: 1px solid var(--line);
  background: var(--canvas);
  color: var(--muted);
  font-size: 0.8rem;
  font-variant-numeric: tabular-nums;
}
.image-tools { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 4px; }
.image-tools button {
  display: inline-grid;
  place-items: center;
  min-width: 32px;
  min-height: 30px;
  padding: 3px 6px;
  border-color: transparent;
  background: transparent;
}
.image-tools button:hover:not(:disabled) { background: var(--hover); }
.image-scale { min-width: 50px; text-align: center; }
.image-tool-divider { width: 1px; height: 17px; margin-inline: 2px; background: var(--line); }
.image-size { white-space: nowrap; }
</style>
