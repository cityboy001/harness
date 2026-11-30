<script setup lang="ts">
import { X } from 'lucide-vue-next';

defineProps<{ text: string }>();
const emit = defineEmits<{ dismiss: [] }>();
</script>

<template>
  <div class="kb-highlight-banner">
    <div class="kb-highlight-banner-content">
      <span>检索命中片段：</span>
      <mark>{{ text }}</mark>
      <slot />
    </div>
    <button
      class="icon kb-highlight-dismiss"
      type="button"
      title="关闭检索提示"
      aria-label="关闭检索提示"
      @click="emit('dismiss')"
    >
      <X :size="16" aria-hidden="true" />
    </button>
  </div>
</template>
