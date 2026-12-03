import { computed, ref, watch } from 'vue';

export function useConversationDivider() {
  const conversationPane = ref<HTMLElement | null>(null);
  const conversationWidth = ref<number>();
  const actualConversationWidth = ref(265);
  const workspaceWidth = ref(0);
  const draggingDivider = ref(false);
  let dividerPointer: number | undefined;
  let dividerOffset = 0;

  const minimumConversationWidth = 265;
  const minimumPreviewWidth = 280;
  const dividerWidth = 10;
  const maximumConversationWidth = computed(() =>
    Math.max(minimumConversationWidth, Math.floor(workspaceWidth.value - minimumPreviewWidth - dividerWidth)));

  watch(conversationPane, (pane, _, onCleanup) => {
    const workspace = pane?.parentElement;
    if (!workspace || !pane) return;
    const syncWidths = () => {
      actualConversationWidth.value = Math.round(pane.getBoundingClientRect().width);
      workspaceWidth.value = workspace.getBoundingClientRect().width;
    };
    const observer = new ResizeObserver(syncWidths);
    observer.observe(workspace);
    observer.observe(pane);
    syncWidths();
    onCleanup(() => {
      observer.disconnect();
      dividerPointer = undefined;
      draggingDivider.value = false;
    });
  });

  function resizeConversation(width: number) {
    conversationWidth.value = Math.min(maximumConversationWidth.value, Math.max(minimumConversationWidth, Math.round(width)));
  }

  function startDividerDrag(event: PointerEvent) {
    if (event.button !== 0 || dividerPointer !== undefined) return;
    const divider = event.currentTarget as HTMLElement;
    divider.setPointerCapture(event.pointerId);
    divider.focus({ preventScroll: true });
    dividerPointer = event.pointerId;
    dividerOffset = event.clientX - divider.getBoundingClientRect().left;
    draggingDivider.value = true;
  }

  function moveDivider(event: PointerEvent) {
    if (dividerPointer !== event.pointerId) return;
    const workspace = (event.currentTarget as HTMLElement).parentElement;
    if (workspace) resizeConversation(event.clientX - workspace.getBoundingClientRect().left - dividerOffset);
  }

  function endDividerDrag(event: PointerEvent) {
    if (dividerPointer !== event.pointerId) return;
    dividerPointer = undefined;
    draggingDivider.value = false;
  }

  function resizeDividerByKey(event: KeyboardEvent) {
    const currentWidth = conversationPane.value?.getBoundingClientRect().width ?? actualConversationWidth.value;
    const widths: Record<string, number> = {
      ArrowLeft: currentWidth - 24,
      ArrowRight: currentWidth + 24,
      Home: minimumConversationWidth,
      End: maximumConversationWidth.value
    };
    if (!Object.hasOwn(widths, event.key)) return;
    event.preventDefault();
    resizeConversation(widths[event.key]);
  }

  return {
    conversationPane, conversationWidth, actualConversationWidth, draggingDivider,
    minimumConversationWidth, maximumConversationWidth,
    startDividerDrag, moveDivider, endDividerDrag, resizeDividerByKey
  };
}
