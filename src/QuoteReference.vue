<script setup lang="ts">
import { ref, useId, watch } from 'vue';
import { Quote, X } from 'lucide-vue-next';

const props = defineProps<{ label: string; text: string; removable?: boolean }>();
const emit = defineEmits<{ remove: [] }>();
const anchor = ref<HTMLElement>();
const tooltip = ref<HTMLElement>();
const tooltipId = useId();
const position = ref<{ left: string; top?: string; bottom?: string; maxHeight: string }>();

function show() {
  const rect = anchor.value?.getBoundingClientRect();
  if (!rect) return;
  const width = Math.min(380, window.innerWidth - 16);
  const above = rect.top - 8;
  const below = window.innerHeight - rect.bottom - 8;
  const openAbove = above >= 240 || above >= below;
  position.value = {
    left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)) + 'px',
    ...(openAbove ? { bottom: window.innerHeight - rect.top - 1 + 'px' } : { top: rect.bottom - 1 + 'px' }),
    maxHeight: Math.min(280, Math.max(0, openAbove ? above : below)) + 'px'
  };
}

function hide() {
  position.value = undefined;
}

function leave(event: MouseEvent | FocusEvent) {
  const next = event.relatedTarget;
  if (next instanceof Node && (anchor.value?.contains(next) || tooltip.value?.contains(next))) return;
  hide();
}

watch(() => [props.label, props.text], hide);
watch(() => Boolean(position.value), (open, _, onCleanup) => {
  if (!open) return;
  function onScroll(event: Event) {
    if (event.target instanceof Node && tooltip.value?.contains(event.target)) return;
    hide();
  }
  function onEscape(event: KeyboardEvent) {
    if (event.key === 'Escape') hide();
  }
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', hide);
  window.addEventListener('keydown', onEscape);
  onCleanup(() => {
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', hide);
    window.removeEventListener('keydown', onEscape);
  });
});
</script>

<template>
  <div ref="anchor" class="kb-selection-reference" @mouseleave="leave">
    <button type="button" class="kb-selection-chip" :aria-describedby="position ? tooltipId : undefined"
      @mouseenter="show" @focus="show" @blur="leave" @click="show">
      <Quote :size="14" aria-hidden="true" />
      <span>{{ label }}</span>
      <span class="kb-selection-summary">{{ text }}</span>
    </button>
    <button v-if="removable" type="button" class="kb-selection-remove" aria-label="移除选区引用" @click="emit('remove')">
      <X :size="14" aria-hidden="true" />
    </button>
    <Teleport to="body">
      <div v-if="position" :id="tooltipId" ref="tooltip" role="tooltip" class="kb-selection-popover"
        :style="position" @mouseleave="leave">
        <strong>{{ label }}</strong>
        <p>{{ text }}</p>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.kb-selection-reference {
  display: flex; align-items: center; justify-self: start; width: fit-content; min-width: 0; max-width: 100%;
  border: 1px solid var(--line); border-radius: 7px; background: var(--canvas);
}
.message-reference { margin-bottom: 5px; }
button.kb-selection-chip {
  gap: 5px; flex: 0 1 auto; overflow: hidden; min-height: 28px; min-width: 0; max-width: 100%;
  padding: 4px 6px; border: 0; background: transparent; font-size: .75rem; font-weight: 500; white-space: nowrap;
}
.kb-selection-chip > span:not(.kb-selection-summary) { flex-shrink: 0; }
.kb-selection-summary {
  display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted);
}
button.kb-selection-remove {
  min-height: 24px; flex-shrink: 0; padding: 3px; margin-right: 3px; border: 0; background: transparent;
}
button.kb-selection-remove:hover { background: var(--hover); }
.kb-selection-popover {
  position: fixed; z-index: 70; width: min(380px, calc(100vw - 16px)); overflow: auto; overscroll-behavior: contain;
  padding: 10px 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface);
  box-shadow: 0 4px 16px #20242c26; font-size: .8rem; line-height: 1.55;
}
.kb-selection-popover strong { color: var(--muted); font-size: .75rem; }
.kb-selection-popover p { margin: 4px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
