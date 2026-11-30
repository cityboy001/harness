<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue';
import { Quote } from 'lucide-vue-next';

const props = defineProps<{ root?: HTMLElement | null; disabled?: boolean; canReference?: (range: Range) => boolean }>();
const emit = defineEmits<{ reference: [text: string, range: Range] }>();
const selection = ref<{ text: string; range: Range; left: number; top: number }>();
let frame = 0;

function refresh() {
  const current = window.getSelection();
  const root = props.root;
  if (props.disabled || !root || !current?.rangeCount || current.isCollapsed) {
    selection.value = undefined;
    return;
  }
  const range = current.getRangeAt(0);
  const text = current.toString().trim().slice(0, 12000);
  if (!text || !root.contains(range.startContainer) || !root.contains(range.endContainer) || props.canReference?.(range) === false) {
    selection.value = undefined;
    return;
  }
  const rect = range.getBoundingClientRect();
  if (!rect.width || rect.bottom < 0 || rect.top > innerHeight) {
    selection.value = undefined;
    return;
  }
  selection.value = { text, range: range.cloneRange(),
    left: Math.max(8, Math.min(rect.left, innerWidth - 148)),
    top: Math.max(8, Math.min(rect.bottom + 6, innerHeight - 42)) };
}

function schedule() {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(refresh);
}

function addReference() {
  const chosen = selection.value;
  if (!chosen || !props.root?.contains(chosen.range.commonAncestorContainer)) return;
  window.getSelection()?.removeAllRanges();
  selection.value = undefined;
  emit('reference', chosen.text, chosen.range);
}

watch(() => [props.root, props.disabled], schedule);
onMounted(() => {
  document.addEventListener('selectionchange', schedule);
  window.addEventListener('scroll', schedule, true);
  window.addEventListener('resize', schedule);
});
onUnmounted(() => {
  document.removeEventListener('selectionchange', schedule);
  window.removeEventListener('scroll', schedule, true);
  window.removeEventListener('resize', schedule);
  cancelAnimationFrame(frame);
});
</script>

<template>
  <Teleport to="body">
    <button v-if="selection" class="primary text-selection-action" type="button"
      :style="{ left: selection.left + 'px', top: selection.top + 'px' }" @pointerdown.prevent @click="addReference">
      <Quote :size="14" /> 引用到对话
    </button>
  </Teleport>
</template>

<style scoped>
.text-selection-action { position: fixed; z-index: 62; box-shadow: 0 3px 12px #17232a30; }
</style>
