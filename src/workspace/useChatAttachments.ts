import { computed, ref, watch, type Ref } from 'vue';
import { api, message, type ChatAttachment, type Project } from '../api';

interface AttachmentPreview {
  id: string;
  name: string;
  text: string | null;
  thumbnail?: string | null;
  image_mime?: string | null;
}

interface ChatAttachmentOptions {
  project: Ref<Project | null>;
  selectedChat: Ref<string>;
  loadingChat: Ref<boolean>;
  isDocumentChat: (chatId: string) => boolean;
  showPreviewDialog: () => void;
  closePreviewDialog: () => void;
}

const attachmentSizeLimit = 20 * 1024 * 1024;
const localAttachmentAccept = '.txt,.md,.csv,.tsv,.json,.xml,.yaml,.yml,.log';
const mineruAttachmentAccept = '.xls,.xlsx,.doc,.docx,.ppt,.pptx,.pdf,.jp2,.bmp';

const pasteMimeExt: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'application/pdf': '.pdf'
};

function attachmentApiPath(projectId: string, chatId: string, name?: string) {
  const params = new URLSearchParams();
  if (chatId) params.set('chat', chatId);
  if (name) params.set('name', name);
  const query = params.toString();
  return 'projects/' + projectId + '/attachments' + (query ? '?' + query : '');
}

function normalizeAttachmentName(file: File, index: number) {
  const raw = (file.name || '').trim();
  const mimeExt = pasteMimeExt[file.type.toLowerCase()] || '';
  const isGenericImage = file.type.startsWith('image/') && (!raw || /^(?:image|blob|screenshot)\.[a-z0-9]+$/i.test(raw) || !raw.includes('.'));
  if (isGenericImage) {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
    const ext = mimeExt || (raw.includes('.') ? raw.slice(raw.lastIndexOf('.')).toLowerCase() : '.png');
    return `粘贴图片-${stamp}${index > 0 ? '-' + (index + 1) : ''}${ext}`;
  }
  if (raw && !raw.includes('.') && mimeExt) return raw + mimeExt;
  return raw || `附件-${Date.now()}${mimeExt}`;
}
function isImageAttachment(file: File, fileName: string) {
  return file.type.startsWith('image/') || /\.(?:png|jpe?g|webp|gif|bmp)$/i.test(fileName);
}
async function createImageThumbnail(file: File): Promise<string | null> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('decode failed'));
      el.src = url;
    });
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) return null;
    for (const [maxEdge, quality] of [[360, 0.82], [240, 0.72], [180, 0.65]] as const) {
      const scale = Math.min(1, maxEdge / Math.max(width, height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const webp = canvas.toDataURL('image/webp', quality);
      const dataUrl = webp.startsWith('data:image/webp;') ? webp : canvas.toDataURL('image/jpeg', quality);
      if (dataUrl.length <= 56000) return dataUrl;
    }
    return null;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function useChatAttachments({
  project, selectedChat, loadingChat, isDocumentChat, showPreviewDialog, closePreviewDialog
}: ChatAttachmentOptions) {
  const attachmentPicker = ref<HTMLInputElement | null>(null);
  const attachments = ref<ChatAttachment[]>([]);
  const attachmentMineru = ref(false);
  const attachmentUploading = ref(false);
  const attachmentError = ref('');
  const attachmentDragging = ref(false);
  const removingAttachment = ref('');
  const previewAttachment = ref<AttachmentPreview | null>(null);
  let attachmentChatVersion = 0;
  let attachmentListVersion = 0;
  let attachmentRefreshing = false;
  let dragDepth = 0;

  const supportsAttachments = computed(() => Boolean(project.value &&
    (project.value.kind !== 'knowledge' || (selectedChat.value && isDocumentChat(selectedChat.value)))));
  const attachmentAccept = computed(() => [localAttachmentAccept, '.png,.jpg,.jpeg,.webp,.gif', ...(attachmentMineru.value ? [mineruAttachmentAccept] : [])].join(','));
  const pendingAttachmentCount = computed(() => attachments.value.filter((item) => item.state === 'uploading' || item.state === 'parsing').length);
  const hasPendingAttachments = computed(() => attachmentUploading.value || pendingAttachmentCount.value > 0);
  const hasReadyImage = computed(() => attachments.value.some(file => file.state === 'ready' && file.image_mime));
  watch(() => supportsAttachments.value && pendingAttachmentCount.value > 0, (pending, _, onCleanup) => {
    if (!pending) return;
    const timer = setInterval(() => { void loadAttachments(); }, 1500);
    onCleanup(() => clearInterval(timer));
  });

  function clearChatAttachments() {
    attachmentChatVersion++;
    attachments.value = [];
  }

  function switchAttachmentChat() {
    clearChatAttachments();
    attachmentListVersion = 0;
    attachmentRefreshing = false;
    attachmentError.value = '';
  }

  function resetAttachments() {
    switchAttachmentChat();
    dragDepth = 0;
    attachmentMineru.value = false;
    attachmentUploading.value = false;
    attachmentDragging.value = false;
    removingAttachment.value = '';
    previewAttachment.value = null;
  }

  function consumeReadyAttachments() {
    if (!supportsAttachments.value) return;
    attachmentListVersion++;
    attachments.value = attachments.value.filter((item) => item.state !== 'ready');
  }

  async function loadAttachments(force = false) {
    const activeProject = project.value;
    if (!activeProject || !supportsAttachments.value) return;
    if (attachmentRefreshing && !force) return;
    attachmentRefreshing = true;
    const chatVersion = attachmentChatVersion;
    const projectId = activeProject.id;
    const chatId = selectedChat.value;
    const version = attachmentListVersion;
    try {
      const result = await api<{ files: ChatAttachment[]; mineru: boolean }>(attachmentApiPath(projectId, chatId));
      if (chatVersion !== attachmentChatVersion || project.value?.id !== projectId || selectedChat.value !== chatId) return;
      attachmentMineru.value = result.mineru;
      if (version === attachmentListVersion) attachments.value = result.files;
    } catch (error) {
      if (chatVersion === attachmentChatVersion && project.value?.id === projectId && selectedChat.value === chatId) {
        attachmentError.value = message(error);
      }
    } finally {
      if (chatVersion === attachmentChatVersion) attachmentRefreshing = false;
    }
  }

  async function uploadAttachmentFiles(fileList: File[]) {
    const activeProject = project.value;
    if (!activeProject || !supportsAttachments.value || !fileList.length || attachmentUploading.value || loadingChat.value) return;
    const chatVersion = attachmentChatVersion;
    const projectId = activeProject.id;
    const chatId = selectedChat.value;
    const errors: string[] = [];
    attachmentError.value = '';
    attachmentUploading.value = true;
    try {
      for (let i = 0; i < fileList.length; i++) {
        if (chatVersion !== attachmentChatVersion || project.value?.id !== projectId || selectedChat.value !== chatId) break;
        const file = fileList[i];
        const fileName = normalizeAttachmentName(file, i);
        if (!file.size) {
          errors.push(fileName + ' 为空文件。');
          continue;
        }
        if (file.size > attachmentSizeLimit) {
          errors.push(fileName + ' 超过 20 MB 限制。');
          continue;
        }
        try {
          const thumbnail = isImageAttachment(file, fileName) ? await createImageThumbnail(file) : null;
          const saved = await api<ChatAttachment>(attachmentApiPath(projectId, chatId, fileName), 'POST', file);
          if (chatVersion !== attachmentChatVersion || project.value?.id !== projectId || selectedChat.value !== chatId) break;
          if (thumbnail) {
            saved.thumbnail = thumbnail;
            void api('projects/' + projectId + '/attachments/' + saved.id + '/thumbnail', 'PATCH', { thumbnail }).catch(() => {});
          }
          attachmentListVersion++;
          attachments.value = [...attachments.value.filter((item) => item.id !== saved.id), saved];
        } catch (error) {
          errors.push(fileName + '：' + message(error));
        }
      }
      if (chatVersion === attachmentChatVersion && project.value?.id === projectId && selectedChat.value === chatId) {
        attachmentError.value = errors.join('\n');
      }
    } finally {
      if (chatVersion === attachmentChatVersion) attachmentUploading.value = false;
    }
  }
  function onAttachmentInput(event: Event) {
    const input = event.target as HTMLInputElement;
    const picked = [...(input.files ?? [])];
    input.value = '';
    if (picked.length) void uploadAttachmentFiles(picked);
  }
  function onComposerPaste(event: ClipboardEvent) {
    if (!supportsAttachments.value || !event.clipboardData) return;
    let pasted: File[] = [];
    if (event.clipboardData.files.length) {
      pasted.push(...event.clipboardData.files);
    } else {
      for (const item of event.clipboardData.items) {
        if (item.kind === 'file') {
          const file = item.getAsFile();
          if (file) pasted.push(file);
        }
      }
    }
    if (project.value?.kind === 'knowledge') pasted = pasted.filter(file => file.type.startsWith('image/'));
    if (!pasted.length) return;
    event.preventDefault();
    void uploadAttachmentFiles(pasted);
  }
  function onComposerDragEnter(event: DragEvent) {
    if (!supportsAttachments.value || !event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    dragDepth++;
    attachmentDragging.value = true;
  }
  function onComposerDragOver(event: DragEvent) {
    if (!supportsAttachments.value || !event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  }
  function onComposerDragLeave(event: DragEvent) {
    if (!supportsAttachments.value) return;
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) attachmentDragging.value = false;
  }
  function onComposerDrop(event: DragEvent) {
    if (!supportsAttachments.value) return;
    event.preventDefault();
    dragDepth = 0;
    attachmentDragging.value = false;
    const dropped = [...(event.dataTransfer?.files ?? [])];
    if (dropped.length) void uploadAttachmentFiles(dropped);
  }
  async function openAttachmentPreview(file: ChatAttachment) {
    const activeProject = project.value;
    if (!activeProject || file.state !== 'ready') return;
    attachmentError.value = '';
    try {
      previewAttachment.value = await api<AttachmentPreview>('projects/' + activeProject.id + '/attachments/' + file.id);
      showPreviewDialog();
    } catch (error) {
      attachmentError.value = message(error);
    }
  }
  async function removeAttachment(file: ChatAttachment) {
    const activeProject = project.value;
    if (!activeProject || removingAttachment.value) return;
    removingAttachment.value = file.id;
    attachmentError.value = '';
    try {
      await api('projects/' + activeProject.id + '/attachments/' + file.id, 'DELETE');
      attachmentListVersion++;
      attachments.value = attachments.value.filter((item) => item.id !== file.id);
      if (previewAttachment.value?.id === file.id) {
        previewAttachment.value = null;
        closePreviewDialog();
      }
    } catch (error) {
      attachmentError.value = message(error);
    } finally {
      removingAttachment.value = '';
    }
  }

  return {
    attachments, attachmentPicker, attachmentAccept, attachmentMineru, attachmentUploading,
    attachmentError, attachmentDragging, removingAttachment, previewAttachment,
    supportsAttachments, hasPendingAttachments, hasReadyImage,
    loadAttachments, switchAttachmentChat, resetAttachments, clearChatAttachments, consumeReadyAttachments,
    onAttachmentInput, onComposerPaste, onComposerDragEnter, onComposerDragOver,
    onComposerDragLeave, onComposerDrop, openAttachmentPreview, removeAttachment
  };
}
