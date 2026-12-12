<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  ArrowLeft, Blocks, BookOpen, BookText, Check, ChevronDown, CircleAlert, Code2, Database, Ellipsis, ExternalLink, FileCode2, FileText, Image as ImageIcon, LayoutGrid,
  Copy, Globe2, Link2, LoaderCircle, LockKeyhole, LogOut, Monitor, Paperclip, Pencil, Play, Plus, Presentation, RotateCw, Send, Settings2,
  Sparkles, Square, Trash2, X
} from 'lucide-vue-next';
import { ApiError, api, imageOnlyPrompt, message, type ChatChange, type Conversation, type Model, type Project, type ProjectChat, type ProjectKind, type ProjectWorkspace, type ShareLink, type User, type KnowledgeDocumentSelection, type ArtifactSelection, type ImageInputMode } from './api';
import PreviewFrame from './PreviewFrame.vue';
import ProjectDataPane from './ProjectDataPane.vue';
import ComposerContext from './ComposerContext.vue';
import AgentRunDetails from './AgentRunDetails.vue';
import AgentErrors from './AgentErrors.vue';
import ChatSwitcher from './ChatSwitcher.vue';
import QuoteReference from './QuoteReference.vue';
import ChatAttachmentChips from './ChatAttachmentChips.vue';
import SaveGeneratedFile from './knowledge/SaveGeneratedFile.vue';
import ReportPane from './ReportPane.vue';
import PptPane from './PptPane.vue';
import WordPane from './WordPane.vue';
import { useChatAttachments } from './workspace/useChatAttachments';
import { useConversationDivider } from './workspace/useConversationDivider';
import { useWebsitePreview } from './workspace/useWebsitePreview';
import { formatFileSize } from './workspace/sourceFiles';
import SourceFileTree from './workspace/SourceFileTree.vue';
import KnowledgeImagePreview from './knowledge/KnowledgeImagePreview.vue';
import KnowledgeViewStatus from './knowledge/KnowledgeViewStatus.vue';

const KnowledgeWorkspace = defineAsyncComponent({
  loader: () => import('./KnowledgeWorkspace.vue'),
  loadingComponent: KnowledgeViewStatus,
  errorComponent: KnowledgeViewStatus
});

const {
  conversationPane, conversationWidth, actualConversationWidth, draggingDivider,
  minimumConversationWidth, maximumConversationWidth,
  startDividerDrag, moveDivider, endDividerDrag, resizeDividerByKey
} = useConversationDivider();

const user = ref<User | null>(null);
const initialized = ref(false);
const authMode = ref<'login' | 'register'>('register');
const username = ref('');
const password = ref('');
const pageError = ref('');

const projects = ref<Project[]>([]);
const projectCategory = ref<ProjectKind | 'all'>('all');
const currentProject = ref<Project | null>(null);
const workspaceError = ref('');
const streamError = ref('');

const chats = ref<ProjectChat[]>([]);
const selectedChat = ref('');
let knowledgeDocumentChat: string | null = null;
let generalKnowledgeChat = '';
const creatingChat = ref(false);
const loadingChat = ref(false);
const conversation = ref<Conversation[]>([]);
const turnIndex = ref<NonNullable<ProjectWorkspace['turnIndex']>>([]);
const turnPositions = computed(() => new Map(turnIndex.value.map(({ id }, index) => [id, index])));
const historyBusy = ref(false);
const historyError = ref('');
const activeTurn = ref('');
const historyTooltip = ref<NonNullable<ProjectWorkspace['turnIndex']>[number]>();
const historyTooltipTop = ref(0);
let historyVersion = 0;
const thread = ref<HTMLElement | null>(null);
const threadContent = ref<HTMLElement | null>(null);
let followThread = true;
let threadLayout = { height: 0, scrollHeight: 0 };

const prompt = ref('');
const thinkingLevels = [
  { value: 'low', label: '低' },
  { value: 'high', label: '高' },
  { value: 'max', label: '最高' },
] as const;
const thinkingLevel = ref(0);
const thinkingPopoverOpen = ref(false);
const selectedThinkingLevel = computed(() => thinkingLevels[thinkingLevel.value]);
const chatDrafts = new Map<string, string>();
const composerText = ref<HTMLTextAreaElement>();
const artifactReference = ref<ArtifactSelection>();
const activeGeneration = ref<ProjectWorkspace['activeGeneration']>(null);
const sending = ref(false);
const stopping = ref(false);

const selectedArtifactId = ref('');
const copyGeneratedMessage = ref('');
const copyGeneratedNotice = ref('');
const researchSearchAvailable = ref(false);

const models = ref<Model[]>([]);
const platform = ref<Model | null>(null);
const selectedModel = ref('platform');
const modelDraft = ref({ id: '', name: '', baseUrl: '', model: '', key: '', imageInput: 'auto' as ImageInputMode });
const modelEditorOpen = ref(false);
const modelFeedback = ref('');

const modal = ref<'create' | 'rename' | 'delete' | 'models' | 'share' | 'attachment' | null>(null);
const modalError = ref('');
const busy = ref(false);
const target = ref<Project | null>(null);
const newProjectKind = ref<ProjectKind>('website');
const name = ref('');
const nameInput = ref<HTMLInputElement | null>(null);
const shareInput = ref<HTMLInputElement | null>(null);

const {
  attachments, attachmentPicker, attachmentAccept, attachmentMineru, attachmentUploading,
  attachmentError, attachmentDragging, removingAttachment, previewAttachment,
  supportsAttachments, hasPendingAttachments, hasReadyImage,
  loadAttachments, switchAttachmentChat, resetAttachments, clearChatAttachments, consumeReadyAttachments,
  onAttachmentInput, onComposerPaste, onComposerDragEnter, onComposerDragOver,
  onComposerDragLeave, onComposerDrop, openAttachmentPreview, removeAttachment
} = useChatAttachments({
  project: currentProject, selectedChat, loadingChat,
  isDocumentChat: (chatId) => chatId === knowledgeDocumentChat,
  showPreviewDialog: () => { modal.value = 'attachment'; },
  closePreviewDialog: () => { if (modal.value === 'attachment') modal.value = null; }
});

const {
  tab, source, sourceFile, fileNames, fileSizes, sourceText, sourceLineNumbers, binaryFile, binaryFileUrl,
  material, materialText, materialError, materialDownloadUrl, materialPage, materialHasNext,
  preview, activePreviewRevision, previewError, starting, dataOpened,
  loadPreview, loadSource, resetWebsitePreview, setTab, startPreview, stopPreview
} = useWebsitePreview(currentProject, workspaceError);
const mobileWebsitePanel = ref<'chat' | 'result'>('chat');
function selectMobileWebsiteTab(view: 'chat' | typeof tab.value) {
  mobileWebsitePanel.value = view === 'chat' ? 'chat' : 'result';
  if (view !== 'chat') setTab(view);
  else scrollThread();
}
const previewImage = computed(() => binaryFile.value?.mime.startsWith('image/') === true);
const sourceDownloadName = computed(() => sourceFile.value.split('/').at(-1) || sourceFile.value);

const agentErrorsPage = ref(new URL(location.href).searchParams.get('view') === 'agent-errors');
const shareLink = ref<ShareLink | null>(null);
const shareDays = ref(1);
const shareFeedback = ref('');
let workspaceStream: EventSource | undefined;
let workspaceReconnect: ReturnType<typeof setTimeout> | undefined;
let streamRetries = 0;
let workspaceRequest: symbol | undefined;
let streamRevision = 0;
let workspaceVersion = 0;

const running = computed(() => Boolean(activeGeneration.value));
const runningInAnotherChat = computed(() => activeGeneration.value !== null && (activeGeneration.value.chat_id ?? '') !== selectedChat.value);
const research = computed(() => currentProject.value?.kind === 'research');
const ppt = computed(() => currentProject.value?.kind === 'ppt');
const word = computed(() => currentProject.value?.kind === 'word');
const knowledge = computed(() => currentProject.value?.kind === 'knowledge');
const projectCategories = [
  { kind: 'website', title: '网站项目', icon: Globe2, createLabel: '新建项目', emptyLabel: '还没有网站项目' },
  { kind: 'research', title: '调研报告', icon: FileText, createLabel: '新建调研', emptyLabel: '还没有调研报告' },
  { kind: 'ppt', title: 'PPT 演示文稿', icon: Presentation, createLabel: '新建 PPT', emptyLabel: '还没有演示文稿' },
  { kind: 'word', title: 'Word 文档', icon: BookText, createLabel: '新建 Word 文档', emptyLabel: '还没有 Word 文档' },
  { kind: 'knowledge', title: '个人知识库', icon: BookOpen, createLabel: '新建知识库', emptyLabel: '还没有个人知识库' }
] as const;
const projectGroups = computed(() => projectCategories.map((category) => ({
  ...category, items: projects.value.filter((item) => item.kind === category.kind)
})));
const visibleProjectGroups = computed(() => projectGroups.value.filter((group) =>
  projectCategory.value === 'all' || projectCategory.value === group.kind));
const activeModel = computed(() => models.value.find((model) => model.id === selectedModel.value) ?? platform.value);
function supportsThinking(model: Model | undefined | null) {
  return model?.source === 'platform' || Boolean(model?.baseUrl && /^https?:\/\/api\.deepseek\.com\.?(?=[:/]|$)/i.test(model.baseUrl));
}
const showThinkingControls = computed(() => currentProject.value?.kind === 'website' && supportsThinking(activeModel.value));

function addArtifactReference(reference: ArtifactSelection) {
  artifactReference.value = reference;
  if (reference.kind === 'website') mobileWebsitePanel.value = 'chat';
  void nextTick(() => composerText.value?.focus());
}

function formatDate(value: number) {
  return new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(value);
}
function stateLabel(item: Project) {
  if (item.draftRevision) return '候选预览';
  if (item.hasSavedDraft && !item.revision) return '候选已保存';
  if (item.preview === 'running') return '运行中';
  if (item.preview === 'starting') return '启动中';
  return item.revision ? '预览已停止' : '草稿';
}
function modelLabel(model: Model) {
  if (model.source === 'platform') return model.name + ' · 平台额度' + (model.available ? '' : '（未配置）');
  return model.name + ' · 自带 Key';
}
function scrollThread() {
  followThread = true;
  void nextTick(() => {
    if (followThread && thread.value) thread.value.scrollTop = thread.value.scrollHeight;
  });
}
function onThreadScroll() {
  const element = thread.value;
  // Let the resize observer handle scroll changes caused by layout.
  if (!element?.clientHeight || element.clientHeight !== threadLayout.height ||
      element.scrollHeight !== threadLayout.scrollHeight) return;
  followThread = element.scrollHeight - element.scrollTop - element.clientHeight < 36;
  if (element.scrollTop <= 64 && !followThread && !historyError.value) {
    const first = conversation.value[0];
    if (first && hasHistoryGap(first.id)) void loadHistory(first.id);
  }
}
function resetChatHistory() {
  historyVersion++;
  conversation.value = [];
  turnIndex.value = [];
  activeTurn.value = '';
  historyTooltip.value = undefined;
  historyBusy.value = false;
  historyError.value = '';
}
function hasHistoryGap(id: string, previousId?: string) {
  const index = turnPositions.value.get(id) ?? 0;
  const previous = previousId ? turnPositions.value.get(previousId) ?? -1 : -1;
  return index > previous + 1;
}
function turnElement(id: string) {
  return threadContent.value?.querySelector<HTMLElement>('#turn-' + CSS.escape(id));
}
function scrollToTurn(id: string) {
  const target = turnElement(id);
  const container = thread.value;
  if (!target || !container) return;
  activeTurn.value = id;
  historyTooltip.value = undefined;
  container.scrollTop += target.getBoundingClientRect().top - container.getBoundingClientRect().top - 12;
}
function showHistoryTooltip(event: Event, item: NonNullable<ProjectWorkspace['turnIndex']>[number]) {
  const button = event.currentTarget as HTMLElement;
  const area = button.closest('.thread-area')?.getBoundingClientRect();
  if (!area) return;
  historyTooltipTop.value = Math.max(0, Math.min(button.getBoundingClientRect().top - area.top, area.height - 110));
  historyTooltip.value = item;
}
async function loadHistory(id: string, jump = false) {
  const projectId = currentProject.value?.id;
  if (!projectId || loadingChat.value || historyBusy.value) return;
  const version = historyVersion;
  followThread = false;
  historyError.value = '';
  if (jump && turnElement(id)) {
    scrollToTurn(id);
    return;
  }
  historyBusy.value = true;
  try {
    const params = new URLSearchParams({ [jump ? 'through' : 'before']: id });
    if (selectedChat.value) params.set('chat', selectedChat.value);
    const { messages } = await api<Pick<ProjectWorkspace, 'messages'>>('projects/' + projectId + '/history?' + params);
    if (version !== historyVersion) return;
    const anchor = turnElement(id);
    const offset = anchor?.getBoundingClientRect().top;
    const loaded = new Map(messages.map(item => [item.id, item]));
    for (const item of conversation.value) loaded.set(item.id, item);
    followThread = false;
    conversation.value = turnIndex.value.flatMap(({ id }) => {
      const item = loaded.get(id);
      return item ? [item] : [];
    });
    await nextTick();
    if (version !== historyVersion) return;
    if (jump) {
      scrollToTurn(id);
    } else if (thread.value && anchor && offset !== undefined) {
      thread.value.scrollTop += anchor.getBoundingClientRect().top - offset;
    }
  } catch (error) {
    if (version === historyVersion) historyError.value = message(error);
  } finally {
    if (version === historyVersion) historyBusy.value = false;
  }
}
watch([thread, threadContent], ([element, content], _, onCleanup) => {
  if (!element || !content) return;
  const observer = new ResizeObserver(() => {
    threadLayout = { height: element.clientHeight, scrollHeight: element.scrollHeight };
    if (followThread && element.clientHeight) element.scrollTop = element.scrollHeight;
  });
  observer.observe(element);
  observer.observe(content);
  onCleanup(() => observer.disconnect());
}, { flush: 'post' });
function workspaceUrl(id?: string, chat = '', artifactId = '') {
  const url = new URL(location.href);
  if (id) url.searchParams.set('project', id);
  else url.searchParams.delete('project');
  if (id && chat) url.searchParams.set('chat', chat);
  else url.searchParams.delete('chat');
  if (id && artifactId) url.searchParams.set('report', artifactId);
  else url.searchParams.delete('report');
  return url;
}
function setUrl(id?: string, replace = false, chat = '', artifactId = '') {
  const url = workspaceUrl(id, chat, artifactId);
  url.searchParams.delete('view');
  agentErrorsPage.value = false;
  if (url.href !== location.href) window.history[replace ? 'replaceState' : 'pushState'](null, '', url);
}
function openArtifact(id: string) {
  if (!currentProject.value) return;
  selectedArtifactId.value = id;
  setUrl(currentProject.value.id, false, selectedChat.value, id);
  void nextTick(() => document.getElementById(ppt.value ? 'ppt-pane-heading' : word.value ? 'word-pane-heading' : 'report-pane-heading')?.focus());
}
function resetWorkspace() {
  closeWorkspaceStream();
  artifactReference.value = undefined;
  workspaceVersion++;
  resetAttachments();
  resetWebsitePreview();
  mobileWebsitePanel.value = 'chat';
  currentProject.value = null;
  selectedArtifactId.value = '';
  copyGeneratedMessage.value = '';
  copyGeneratedNotice.value = '';
  selectedChat.value = '';
  knowledgeDocumentChat = null;
  generalKnowledgeChat = '';
  chats.value = [];
  activeGeneration.value = null;
  creatingChat.value = false;
  loadingChat.value = false;
  chatDrafts.clear();
  resetChatHistory();
  workspaceError.value = '';
  prompt.value = '';
  sending.value = false;
  stopping.value = false;
}
async function initialize() {
  try {
    const snapshot = await api<{ user: User | null; platform: Model }>('session');
    platform.value = snapshot.platform;
    user.value = snapshot.user;
    if (user.value) await enterAccount();
  } catch (error) {
    pageError.value = message(error);
  } finally {
    initialized.value = true;
  }
}
async function manageShare(action: 'open' | 'create' | 'extend' | 'revoke') {
  if (!currentProject.value || busy.value) return;
  const path = 'projects/' + currentProject.value.id + '/share';
  if (action === 'open') {
    shareLink.value = null;
    shareDays.value = 1;
    modal.value = 'share';
  }
  busy.value = true;
  modalError.value = '';
  shareFeedback.value = '';
  try {
    if (action === 'revoke') {
      await api(path, 'DELETE');
      shareLink.value = null;
      shareFeedback.value = '分享链接已撤销。';
    } else {
      const updating = action === 'create' && shareLink.value && !shareLink.value.current;
      const data = action === 'open'
        ? await api<{ share: ShareLink | null }>(path)
        : action === 'extend'
          ? await api<{ share: ShareLink }>(path, 'PATCH', { days: shareDays.value })
          : await api<{ share: ShareLink }>(path, 'POST', updating ? {} : { days: shareDays.value });
      shareLink.value = data.share;
      if (action === 'extend') shareFeedback.value = '原链接的有效期已延长。';
      if (updating && data.share?.current) shareFeedback.value = '原链接已更新为最新版本，访客刷新即可查看。';
    }
  } catch (error) {
    modalError.value = message(error);
  } finally {
    busy.value = false;
  }
}
async function copyShare() {
  if (!shareLink.value) return;
  try {
    await navigator.clipboard.writeText(shareLink.value.url);
    shareFeedback.value = '链接已复制。';
  } catch {
    shareInput.value?.focus();
    shareInput.value?.select();
    shareFeedback.value = '链接已选中，可以手动复制。';
  }
}

async function enterAccount() {
  await Promise.all([loadProjects(), loadModels()]);
  await restoreRoute();
}
async function loadProjects() { projects.value = await api<Project[]>('projects'); }
async function loadModels() {
  models.value = (await api<Model[]>('models')).filter((model) => model.source === 'platform' || model.source === 'custom');
  platform.value = models.value.find((model) => model.source === 'platform') ?? null;
  if (!models.value.some((model) => model.id === selectedModel.value && model.available)) {
    selectedModel.value = models.value.find((model) => model.available)?.id ?? 'platform';
  }
}
async function authenticate() {
  busy.value = true;
  pageError.value = '';
  try {
    const result = await api<{ user: User }>(authMode.value, 'POST', { name: username.value, password: password.value });
    user.value = result.user;
    password.value = '';
    selectedModel.value = 'platform';
    await enterAccount();
  } catch (error) {
    password.value = '';
    pageError.value = message(error);
  } finally {
    busy.value = false;
  }
}
async function signOut() {
  try {
    await api('logout', 'POST', {});
    user.value = null;
    authMode.value = 'login';
    resetWorkspace();
    projects.value = [];
    projectCategory.value = 'all';
    models.value = [];
    setUrl(undefined, true);
  } catch (error) {
    (currentProject.value ? workspaceError : pageError).value = message(error);
  }
}
async function restoreRoute() {
  if (!user.value) return;
  const route = new URL(location.href).searchParams;
  agentErrorsPage.value = route.get('view') === 'agent-errors';
  if (agentErrorsPage.value) return;
  const id = route.get('project');
  const chat = route.get('chat') ?? '';
  const artifactId = route.get('report') ?? '';
  if (id && currentProject.value?.id === id) {
    if (chat && !chats.value.some((item) => item.id === chat)) setUrl(id, true, selectedChat.value);
    else {
      await selectChat(chat, false);
      selectLinkedArtifact(artifactId);
    }
  } else if (id) await openProject(id, false, chat, artifactId);
  else {
    resetWorkspace();
    await loadProjects();
  }
}
function workspaceData(id: string, chat: string) {
  const params = new URLSearchParams({ history: 'paged' });
  if (chat) params.set('chat', chat);
  return api<ProjectWorkspace>('projects/' + id + '?' + params);
}
function updateWorkspace(result: ProjectWorkspace) {
  currentProject.value = result.project;
  researchSearchAvailable.value = result.researchSearchAvailable;
  chats.value = result.chats;
  activeGeneration.value = result.activeGeneration;
  if (result.turnIndex) turnIndex.value = result.turnIndex;
  conversation.value = result.messages;
}
function selectLinkedArtifact(id: string) {
  const targetType = research.value ? 'report' : ppt.value ? 'ppt' : word.value ? 'word' : null;
  const items = targetType ? turnIndex.value.filter(item => item.resultType === targetType) : [];
  selectedArtifactId.value = items.find(item => item.id === id)?.id ?? items.at(-1)?.id ?? '';
}
async function openProject(id: string, updateUrl = true, chat = '', artifactId = '') {
  if (currentProject.value?.id === id) return;
  resetWorkspace();
  pageError.value = '';
  const token = workspaceVersion;
  try {
    const result = await workspaceData(id, chat).catch((error) => {
      if (!chat || !(error instanceof ApiError) || error.status !== 404) throw error;
      chat = '';
      return workspaceData(id, chat);
    });
    if (workspaceVersion !== token || !user.value) return;
    selectedChat.value = chat;
    updateWorkspace(result);
    if (result.project.kind === 'website' &&
        (result.project.revision || result.project.draftRevision || result.project.hasSavedDraft)) {
      mobileWebsitePanel.value = 'result';
    }
    selectLinkedArtifact(artifactId);
    setUrl(id, !updateUrl, chat, selectedArtifactId.value);
    connectWorkspaceStream();
    if (result.project.kind !== 'knowledge') void loadAttachments(true);
    scrollThread();
  } catch (error) {
    if (workspaceVersion !== token) return;
    pageError.value = message(error);
    setUrl(undefined, true);
  }
}
async function selectChat(chat: string, updateUrl = true, force = false) {
  const id = currentProject.value?.id;
  if (!id || (!force && selectedChat.value === chat)) return;
  closeWorkspaceStream();
  const token = workspaceVersion;
  if (selectedChat.value !== chat || force) artifactReference.value = undefined;
  if (!force) chatDrafts.set(selectedChat.value, prompt.value);
  selectedChat.value = chat;
  followThread = true;
  selectedArtifactId.value = '';
  prompt.value = chatDrafts.get(chat) ?? '';
  resetChatHistory();
  workspaceError.value = '';
  switchAttachmentChat();
  loadingChat.value = true;
  if (updateUrl) setUrl(id, false, chat);
  void loadAttachments(true);
  await refreshWorkspace();
  if (token === workspaceVersion && selectedChat.value === chat && !workspaceStream) connectWorkspaceStream();
}
function selectDocumentChat(documentId: string | null) {
  if (!knowledge.value || knowledgeDocumentChat === documentId) return;
  if (!knowledgeDocumentChat) generalKnowledgeChat = selectedChat.value;
  knowledgeDocumentChat = documentId;
  void selectChat(documentId ?? generalKnowledgeChat, false);
}
async function createChat() {
  const id = currentProject.value?.id;
  if (!id || creatingChat.value) return;
  const token = workspaceVersion;
  creatingChat.value = true;
  workspaceError.value = '';
  try {
    const chat = await api<ProjectChat>('projects/' + id + '/chats', 'POST', {});
    if (token !== workspaceVersion) return;
    if (!chats.value.some((item) => item.id === chat.id)) chats.value = [chat, ...chats.value];
    await selectChat(chat.id);
  } catch (error) {
    if (token === workspaceVersion) workspaceError.value = message(error);
  } finally {
    if (token === workspaceVersion) creatingChat.value = false;
  }
}
async function onChatChanged(change: ChatChange) {
  if (currentProject.value?.id !== change.projectId) return;
  if (change.kind === 'rename') { await refreshWorkspace(); return; }
  chatDrafts.delete(change.chatId);
  if (selectedChat.value === change.chatId) {
    const documentChat = knowledgeDocumentChat === change.chatId;
    await selectChat(documentChat ? change.chatId : '', !documentChat, true);
  } else await refreshWorkspace();
}
async function back() {
  resetWorkspace();
  setUrl();
  try { await loadProjects(); } catch (error) { pageError.value = message(error); }
}
function closeWorkspaceStream() {
  workspaceStream?.close();
  clearTimeout(workspaceReconnect);
  workspaceStream = undefined;
  workspaceRequest = undefined;
  streamRetries = 0;
  streamError.value = '';
}

function connectWorkspaceStream() {
  const id = currentProject.value?.id;
  if (!id) return;
  const chat = selectedChat.value;
  const params = new URLSearchParams({ history: 'paged' });
  if (chat) params.set('chat', chat);
  const path = './api/projects/' + id + '/events?' + params;
  const stream = new EventSource(new URL(path, location.href));
  workspaceStream = stream;
  const receive = (event: MessageEvent<string>, partial: boolean) => {
    if (workspaceStream !== stream) return;
    const result: ProjectWorkspace = JSON.parse(event.data);
    streamRevision++;
    streamRetries = 0;
    streamError.value = '';
    applyWorkspaceUpdate(result, id, chat, partial);
  };
  stream.addEventListener('snapshot', (event: MessageEvent<string>) => receive(event, false));
  stream.addEventListener('update', (event: MessageEvent<string>) => receive(event, true));
  stream.addEventListener('unavailable', (event: MessageEvent<string>) => {
    if (workspaceStream !== stream) return;
    stream.close();
    streamError.value = JSON.parse(event.data).error;
  });
  stream.onerror = () => {
    if (workspaceStream !== stream) return;
    if (stream.readyState === EventSource.CLOSED) {
      if (streamRetries >= 5) {
        streamError.value = '无法连接对话更新，请刷新页面后重试。';
        return;
      }
      workspaceReconnect = setTimeout(() => {
        if (workspaceStream === stream) connectWorkspaceStream();
      }, 1500 * 2 ** streamRetries++);
    }
    streamError.value = '对话更新已断开，正在自动重连。';
  };
}

async function refreshWorkspace() {
  const id = currentProject.value?.id;
  if (!id) return;
  const token = workspaceVersion;
  const chat = selectedChat.value;
  const observedRevision = streamRevision;
  const request = Symbol();
  workspaceRequest = request;
  try {
    const result = await workspaceData(id, chat);
    if (token === workspaceVersion && workspaceRequest === request && streamRevision === observedRevision) {
      applyWorkspaceUpdate(result, id, chat, false);
    }
  } catch (error) {
    if (token === workspaceVersion && workspaceRequest === request && streamRevision === observedRevision) workspaceError.value = message(error);
  } finally {
    if (workspaceRequest === request) {
      workspaceRequest = undefined;
      if (token === workspaceVersion) loadingChat.value = false;
    }
  }
}

function applyWorkspaceUpdate(result: ProjectWorkspace, id: string, chat: string, partial: boolean) {
  if (chat && !result.chats.some(item => item.id === chat)) {
    chatDrafts.delete(chat);
    void selectChat('', true, true);
    return;
  }
  if (result.clearedChat === chat) {
    resetChatHistory();
    chatDrafts.delete(chat);
    prompt.value = '';
    artifactReference.value = undefined;
    clearChatAttachments();
    selectedArtifactId.value = '';
    if (chat !== knowledgeDocumentChat) setUrl(id, true, chat);
    void loadAttachments(true);
  }
  const changed = result.project.revision !== currentProject.value?.revision;
  const generationFinished = activeGeneration.value !== null && result.activeGeneration === null;
  if (result.turnIndex || (partial && !knowledge.value)) {
    const index = new Map((result.turnIndex ?? turnIndex.value).map(item => [item.id, item]));
    if (!result.turnIndex) {
      for (const item of result.messages) index.set(item.id, {
        id: item.id, prompt: item.prompt.slice(0, 120), preview: item.response?.slice(0, 180) ?? '', resultType: item.result_type,
      });
    }
    const loaded = new Map(conversation.value.map(item => [
      item.id, changed && item.has_checkpoint ? { ...item, has_checkpoint: 0 } : item,
    ]));
    for (const item of result.messages) loaded.set(item.id, item);
    result.turnIndex = [...index.values()];
    result.messages = result.turnIndex.flatMap(({ id }) => {
      const item = loaded.get(id);
      return item ? [item] : [];
    });
  } else if (partial) {
    if (!result.messages.length && !changed) result.messages = conversation.value;
    else {
      const messages = new Map<string, Conversation>(conversation.value.map(item => [
        item.id, changed && item.has_checkpoint ? { ...item, has_checkpoint: 0 } : item
      ]));
      for (const item of result.messages) messages.set(item.id, item);
      result.messages = [...messages.values()];
    }
  }
  const latest = result.messages.at(-1);
  const previous = conversation.value.at(-1);
  const changedHistory = result.messages.length !== conversation.value.length || latest?.state !== previous?.state;
  const changedAgentEvents = latest?.agent_events?.length !== previous?.agent_events?.length;
  const previousLastDoc = (ppt.value || word.value)
    ? turnIndex.value.findLast(item => item.resultType === (ppt.value ? 'ppt' : 'word'))?.id
    : '';
  updateWorkspace(result);
  if (selectedArtifactId.value && !turnPositions.value.has(selectedArtifactId.value)) {
    selectedArtifactId.value = ''; setUrl(id, true, chat);
  }
  if (research.value && latest?.result_type === 'report' && latest.artifact_selection?.artifactId === selectedArtifactId.value) {
    selectedArtifactId.value = latest.id;
    setUrl(id, true, chat, latest.id);
  }
  if (research.value && !selectedArtifactId.value) {
    selectLinkedArtifact('');
    if (selectedArtifactId.value) setUrl(id, true, chat, selectedArtifactId.value);
  }
  if (ppt.value || word.value) {
    const latestDoc = turnIndex.value.findLast(item => item.resultType === (ppt.value ? 'ppt' : 'word'))?.id ?? '';
    if (latestDoc && (!selectedArtifactId.value || latestDoc !== previousLastDoc)) {
      selectedArtifactId.value = latestDoc;
      setUrl(id, true, chat, latestDoc);
    }
  }
  if (followThread && (changedHistory || changedAgentEvents)) scrollThread();
  if (generationFinished && (tab.value === 'source' || source.value)) void loadSource(true);
  else if (changed && tab.value === 'source') void loadSource();
}
function sendOnEnter(event: KeyboardEvent) {
  if (event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!event.repeat && activeModel.value?.available && !hasPendingAttachments.value) void generate();
}

async function generate(value = prompt.value, retryModel?: string, resumeMessageId?: string, folderId?: string | null, documentId?: string, selection?: KnowledgeDocumentSelection, retryReference?: ArtifactSelection) {
  const requestText = value.trim() || (hasReadyImage.value ? imageOnlyPrompt : '');
  if (!currentProject.value || running.value || sending.value || loadingChat.value || hasPendingAttachments.value || !requestText) return;
  const token = workspaceVersion;
  const chatId = selectedChat.value;
  const reference = retryModel ? retryReference : artifactReference.value;
  if (knowledge.value && (documentId ?? null) !== knowledgeDocumentChat) return;
  sending.value = true;
  workspaceError.value = '';
  const requestModel = models.value.find((model) => model.id === retryModel && model.available) ?? activeModel.value;
  const modelId = requestModel?.id;
  const thinking = currentProject.value.kind === 'website' && supportsThinking(requestModel)
    ? { thinking: true, reasoningEffort: selectedThinkingLevel.value.value }
    : {};
  try {
    const supplement = resumeMessageId && prompt.value.trim() !== requestText ? prompt.value.trim() : '';
    await api('projects/' + currentProject.value.id + '/generate', 'POST', {
      prompt: supplement || requestText,
      modelId,
      ...thinking,
      chatId: chatId || null,
      resumeMessageId,
      ...(folderId ? { folderId } : {}),
      ...(reference ? { artifactSelection: reference } : {}),
      ...(documentId ? { documentId, ...(selection ? { selection } : {}) } : {})
    });
    if (token !== workspaceVersion) return;
    if (supplement && chatId === selectedChat.value && prompt.value.trim() === supplement) {
      prompt.value = '';
      chatDrafts.delete(chatId);
    }
    if (!retryModel) {
      if (artifactReference.value === reference) artifactReference.value = undefined;
      chatDrafts.delete(chatId);
      if (chatId === selectedChat.value) {
        prompt.value = '';
        consumeReadyAttachments();
      }
    }
    if (chatId === selectedChat.value) scrollThread();
    await refreshWorkspace();
  } catch (error) {
    if (token === workspaceVersion) workspaceError.value = message(error);
  } finally {
    if (token === workspaceVersion) sending.value = false;
  }
}
async function stopGeneration() {
  const item = activeGeneration.value;
  if (!currentProject.value || !item || stopping.value) return;
  const token = workspaceVersion;
  stopping.value = true;
  workspaceError.value = '';
  try {
    await api('projects/' + currentProject.value.id + '/messages/' + item.id + '/stop', 'POST', {});
    if (token === workspaceVersion) await refreshWorkspace();
  } catch (error) {
    if (token === workspaceVersion) workspaceError.value = message(error);
  } finally {
    if (token === workspaceVersion) stopping.value = false;
  }
}
function projectModal(kind: 'create' | 'rename' | 'delete', item?: Project, projectKind: ProjectKind = 'website') {
  modalError.value = '';
  modal.value = kind;
  target.value = item ?? null;
  newProjectKind.value = projectKind;
  name.value = item?.name ?? '';
  if (kind !== 'delete') void nextTick(() => nameInput.value?.focus());
}
function closeModal() {
  if (busy.value) return;
  modal.value = null;
  modelDraft.value.key = '';
  previewAttachment.value = null;
}
async function saveProject() {
  busy.value = true;
  modalError.value = '';
  const targetId = target.value?.id;
  try {
    if (modal.value === 'delete' && targetId) {
      await api('projects/' + targetId, 'DELETE');
      if (currentProject.value?.id === targetId) await back();
      else await loadProjects();
    } else if (modal.value === 'rename' && targetId) {
      const result = await api<Project>('projects/' + targetId, 'PATCH', { name: name.value });
      if (currentProject.value?.id === targetId) currentProject.value = result;
      else await loadProjects();
    } else {
      const result = await api<Project>('projects', 'POST', { name: name.value, kind: newProjectKind.value });
      await openProject(result.id);
    }
    modal.value = null;
  } catch (error) {
    modalError.value = message(error);
  } finally {
    busy.value = false;
  }
}
function resetModelEditor() {
  modelEditorOpen.value = false;
  modelDraft.value.key = '';
  modalError.value = '';
  modelFeedback.value = '';
}
function editModel(model?: Model) {
  resetModelEditor();
  modelDraft.value = model
    ? { id: model.id, name: model.name, baseUrl: model.baseUrl || '', model: model.model, key: '', imageInput: model.imageInput ?? 'auto' }
    : { id: '', name: '', baseUrl: '', model: '', key: '', imageInput: 'auto' };
  modelEditorOpen.value = true;
}
function showModels() {
  resetModelEditor();
  modal.value = 'models';
}
function openAgentErrors() {
  window.location.assign('?view=agent-errors');
}
async function modelAction(action: 'test' | 'save' | 'delete') {
  busy.value = true;
  modalError.value = '';
  modelFeedback.value = '';
  const { id, ...fields } = modelDraft.value;
  try {
    if (action === 'test') {
      await api('models/test', 'POST', { id, ...fields });
      modelFeedback.value = '连接成功。';
    } else if (action === 'delete' && id) {
      await api('models/' + id, 'DELETE');
      await loadModels();
      resetModelEditor();
      modelFeedback.value = '模型配置已删除。';
    } else {
      const result = await api<Model>('models' + (id ? '/' + id : ''), id ? 'PUT' : 'POST', fields);
      await loadModels();
      editModel(result);
      selectedModel.value = result.id;
      modelFeedback.value = '已保存并选用该模型。';
    }
  } catch (error) {
    modalError.value = message(error);
  } finally {
    busy.value = false;
  }
}
function routeChanged() { void restoreRoute().catch((error) => { pageError.value = message(error); }); }
onMounted(() => {
  void initialize();
  window.addEventListener('popstate', routeChanged);
});
onUnmounted(() => {
  closeWorkspaceStream();
  window.removeEventListener('popstate', routeChanged);
});
</script>

<template>
  <div class="app-shell" :class="{ 'has-workspace': currentProject, 'has-website': currentProject?.kind === 'website' }">
    <header class="topbar">
      <div v-if="currentProject" class="breadcrumbs">
        <button class="quiet back" type="button" @click="back"><ArrowLeft :size="17" /> 我的项目</button>
        <span class="slash">/</span><strong>{{ currentProject.name }}</strong>
        <details class="menu project-menu">
          <summary class="icon" aria-label="项目操作"><Ellipsis :size="19" /></summary>
          <div class="menu-items">
            <button @click="projectModal('rename', currentProject); ($event.currentTarget as HTMLElement).closest('details')?.removeAttribute('open')"><Pencil :size="15" /> 重命名</button>
            <button v-if="!currentProject.defaultKnowledge" class="danger-text" @click="projectModal('delete', currentProject); ($event.currentTarget as HTMLElement).closest('details')?.removeAttribute('open')"><Trash2 :size="15" /> 删除项目</button>
          </div>
        </details>
      </div>
      <a v-else class="brand brand-home" href="./" aria-label="建站工作台首页"><span class="brand-icon"><Blocks :size="20" /></span> 建站工作台</a>
      <div v-if="user" class="top-actions">
        <span v-if="currentProject" class="private"><LockKeyhole :size="14" /> 工作区仅自己可见</span>
        <details class="menu user-menu">
          <summary class="account" aria-label="账号菜单"><span class="avatar">{{ user.name.slice(0, 1).toUpperCase() }}</span><ChevronDown :size="14" /></summary>
          <div class="menu-items">
            <strong>{{ user.name }}</strong>
            <button @click="showModels(); ($event.currentTarget as HTMLElement).closest('details')?.removeAttribute('open')"><Settings2 :size="16" /> 模型设置</button>
            <button type="button" @click="openAgentErrors"><CircleAlert :size="16" /> Agent 调用错误</button>
            <button @click="signOut"><LogOut :size="16" /> 退出登录</button>
          </div>
        </details>
      </div>
    </header>

    <div v-if="!initialized" class="loading"><LoaderCircle class="spin" :size="24" /> 正在打开工作台</div>
    <main v-else-if="!user" class="auth-wrap">
      <div class="auth-card">
        <span class="large-icon"><Sparkles :size="24" /></span>
        <h1>{{ authMode === 'register' ? '创建账号' : '登录工作台' }}</h1>
        <p>用对话生成、修改和预览你的网站。</p>
        <form class="stack" @submit.prevent="authenticate">
          <label>用户名<input v-model="username" autocomplete="username" required minlength="2" maxlength="24" placeholder="输入用户名"></label>
          <label>密码<input v-model="password" type="password" :autocomplete="authMode === 'register' ? 'new-password' : 'current-password'" required :minlength="authMode === 'register' ? 6 : 1" maxlength="128" :placeholder="authMode === 'register' ? '至少 6 个字符' : '输入密码'"></label>
          <p v-if="pageError" class="error" role="alert">{{ pageError }}</p>
          <button class="primary" :disabled="busy" type="submit">{{ busy ? '请稍候…' : authMode === 'register' ? '注册并进入' : '登录' }}</button>
        </form>
        <div class="auth-switch">
          {{ authMode === 'register' ? '已有账号？' : '还没有账号？' }}
          <button class="link" @click="authMode = authMode === 'register' ? 'login' : 'register'; pageError = ''">{{ authMode === 'register' ? '去登录' : '去注册' }}</button>
        </div>
      </div>
    </main>

    <AgentErrors v-else-if="agentErrorsPage" />
    <main v-else-if="!currentProject" class="projects">
      <aside class="project-sidebar">
        <h2 id="project-categories">项目分类</h2>
        <nav aria-labelledby="project-categories">
          <button type="button" :aria-pressed="projectCategory === 'all'" @click="projectCategory = 'all'">
            <LayoutGrid :size="17" /> 全部项目 <span>{{ projects.length }}</span>
          </button>
          <button v-for="group in projectGroups" :key="group.kind" type="button"
            :aria-pressed="projectCategory === group.kind" @click="projectCategory = group.kind">
            <component :is="group.icon" :size="17" /> {{ group.title }} <span>{{ group.items.length }}</span>
          </button>
        </nav>
      </aside>
      <div class="project-content">
        <header class="project-heading"><h1>我的项目</h1></header>
        <p v-if="pageError" class="error notice" role="alert">{{ pageError }}</p>
        <div class="project-grid" :class="{ 'single-category': projectCategory !== 'all' }">
          <section v-for="group in visibleProjectGroups" :key="group.kind" class="project-category"
            :data-kind="group.kind" :aria-labelledby="'category-' + group.kind">
            <header class="project-category-header">
              <span class="project-icon"><component :is="group.icon" :size="20" /></span>
              <h2 :id="'category-' + group.kind">{{ group.title }}</h2>
              <button :class="{ primary: group.kind === 'website' }" type="button" @click="projectModal('create', undefined, group.kind)">
                <Plus :size="16" /> {{ group.createLabel }}
              </button>
            </header>
            <div v-if="group.items.length" class="project-list">
              <article v-for="item in group.items" :key="item.id" class="project-row">
                <button class="project-entry" @click="openProject(item.id)"><strong>{{ item.name }}</strong><span>{{ formatDate(item.updated) }} 更新</span></button>
                <span v-if="item.kind === 'website'" class="status" :class="item.preview"><i></i>{{ stateLabel(item) }}</span>
                <details class="menu row-menu">
                  <summary class="icon" :aria-label="item.name + ' 项目操作'"><Ellipsis :size="19" /></summary>
                  <div class="menu-items">
                    <button @click="projectModal('rename', item); ($event.currentTarget as HTMLElement).closest('details')?.removeAttribute('open')"><Pencil :size="15" /> 重命名</button>
                    <button v-if="!item.defaultKnowledge" class="danger-text" @click="projectModal('delete', item); ($event.currentTarget as HTMLElement).closest('details')?.removeAttribute('open')"><Trash2 :size="15" /> 删除项目</button>
                  </div>
                </details>
              </article>
            </div>
            <p v-else class="empty-projects">{{ group.emptyLabel }}</p>
          </section>
        </div>
      </div>
    </main>

    <KnowledgeWorkspace
      v-else-if="knowledge"
      :key="currentProject.id"
      :project-id="currentProject.id"
      :project-name="currentProject.name"
      :models="models"
      :selected-model="selectedModel"
      :chats="chats"
      :selected-chat="selectedChat"
      :history="conversation"
      :loading-chat="loadingChat"
      :sending="sending"
      :stopping="stopping"
      :creating-chat="creatingChat"
      :active-generation="activeGeneration"
      :workspace-error="workspaceError || streamError"
      :attachment-pending="hasPendingAttachments"
      :has-ready-image="hasReadyImage"
      @select-chat="selectChat($event)"
      @document-chat="selectDocumentChat"
      @create-chat="createChat"
      @chat-changed="onChatChanged"
      @send-question="(q, fid, rm, docId, selection) => generate(q, rm, undefined, fid, docId, selection)"
      @stop-generation="stopGeneration"
      @show-models="showModels"
      @paste-attachments="onComposerPaste"
      @open-attachment="openAttachmentPreview"
    >
      <template #document-attachments>
        <p v-if="attachmentError" class="error notice" role="alert">{{ attachmentError }}</p>
        <ChatAttachmentChips :files="attachments" removable :removing="removingAttachment"
          @open="openAttachmentPreview" @remove="removeAttachment" />
      </template>
    </KnowledgeWorkspace>

    <main v-else class="workspace" :class="{ 'resizing-workspace': draggingDivider,
      'website-workspace': currentProject.kind === 'website',
      'website-show-result': currentProject.kind === 'website' && mobileWebsitePanel === 'result' }"
      :style="{ '--conversation-width': conversationWidth === undefined ? undefined : conversationWidth + 'px' }">
      <nav v-if="currentProject.kind === 'website'" class="website-mobile-tabs" aria-label="建站工作区视图">
        <button type="button" :aria-pressed="mobileWebsitePanel === 'chat'" aria-controls="conversation-pane" @click="selectMobileWebsiteTab('chat')">对话</button>
        <button type="button" :aria-pressed="mobileWebsitePanel === 'result' && tab === 'preview'" aria-controls="website-result" @click="selectMobileWebsiteTab('preview')">预览</button>
        <button type="button" :aria-pressed="mobileWebsitePanel === 'result' && tab === 'source'" aria-controls="website-result" @click="selectMobileWebsiteTab('source')">源码</button>
        <button type="button" :aria-pressed="mobileWebsitePanel === 'result' && tab === 'data'" aria-controls="website-result" @click="selectMobileWebsiteTab('data')">数据表</button>
      </nav>
      <aside id="conversation-pane" ref="conversationPane" class="conversation">
        <header class="pane-head chat-head">
          <strong>{{ knowledge ? '知识库问答' : research ? '调研对话' : ppt ? 'PPT 对话' : word ? 'Word 对话' : '建站对话' }}</strong>
          <ChatSwitcher :project-id="currentProject.id" :chats="chats" :selected-chat="selectedChat"
            :has-generated-files="conversation.some(item => item.result_type === 'report' || item.result_type === 'ppt' || item.result_type === 'word')"
            :creating-chat="creatingChat" :blocked="loadingChat || sending || hasPendingAttachments" :active-generation="activeGeneration"
            @select-chat="selectChat($event)" @create-chat="createChat" @changed="onChatChanged" />
        </header>
        <div class="thread-area" :class="{ 'has-history-rail': turnIndex.length > 3 }">
          <nav v-if="turnIndex.length > 3" class="history-rail" aria-label="对话轮次导航"
            @mouseleave="historyTooltip = undefined" @scroll.passive="historyTooltip = undefined">
            <button v-for="(item, index) in turnIndex" :key="item.id" type="button"
              :aria-label="'第 ' + (index + 1) + ' 轮：' + item.prompt"
              :aria-current="(activeTurn || conversation.at(-1)?.id) === item.id ? 'true' : undefined"
              @mouseenter="showHistoryTooltip($event, item)" @focus="showHistoryTooltip($event, item)"
              @blur="historyTooltip = undefined" @click="loadHistory(item.id, true)"></button>
          </nav>
          <div v-if="historyTooltip" class="history-tooltip" aria-hidden="true" :style="{ top: historyTooltipTop + 'px' }">
            <strong>{{ historyTooltip.prompt }}</strong>
            <span v-if="historyTooltip.preview">{{ historyTooltip.preview }}</span>
          </div>
        <div ref="thread" class="thread" aria-live="polite" @scroll.passive="onThreadScroll">
          <div ref="threadContent" class="thread-content">
          <p v-if="loadingChat" class="meta">正在加载对话…</p>
          <p v-if="historyError" class="error" role="alert">{{ historyError }}</p>
          <div v-else-if="!conversation.length" class="empty-thread">
            <span class="large-icon"><Sparkles :size="22" /></span>
            <h2>{{ knowledge ? '想从资料中了解什么？' : research ? '你想了解什么？' : ppt ? '想做什么主题的 PPT？' : word ? '想撰写什么 Word 文档？' : currentProject.revision ? '这次想做什么？' : '你想做什么网站？' }}</h2>
            <p>{{ knowledge ? '文件解析完成后，可以提问并查看答案引用的原文。' : research ? '可以直接提问，也可以让助手调研并生成带来源的报告。' : ppt ? '描述主题、受众、页数或风格要求，Agent 会先在浏览器完成排版检查再输出。' : word ? '描述文档主题、用途、章节或内容要求，Agent 会先完成 A4 排版检查再输出。' : currentProject.revision ? '可以提问，也可以继续修改当前网站。' : '说说要实现的功能，生成后可以继续在这里修改。' }}</p>
          </div>
          <template v-for="(item, index) in conversation" :key="item.id">
          <button v-if="hasHistoryGap(item.id, conversation[index - 1]?.id)" class="quiet history-more"
            type="button" :disabled="historyBusy" @click="loadHistory(item.id)">
            {{ historyBusy ? '正在加载历史…' : '加载更早的 3 轮' }}
          </button>
          <div :id="'turn-' + item.id" class="message-pair">
            <div class="user-turn">
              <div v-if="item.attachments?.length" class="message-attachments" aria-label="本轮附带文件">
                <button v-for="file in item.attachments" :key="file.id" type="button"
                  class="message-attachment" :class="{ 'is-image': Boolean(file.thumbnail) }"
                  :title="file.name + '（点击查看解析内容）'" @click="openAttachmentPreview(file)">
                  <img v-if="file.thumbnail" :src="file.thumbnail" :alt="file.name" class="message-attachment-thumb">
                  <template v-else>
                    <FileText :size="15" />
                    <span class="message-attachment-name">{{ file.name }}</span>
                  </template>
                </button>
              </div>
              <div class="user-message">
                <QuoteReference v-if="item.artifact_selection" class="message-reference"
                  :label="item.artifact_selection.label" :text="item.artifact_selection.text" />
                {{ item.prompt }}
              </div>
            </div>
            <div class="ai-message">
              <span class="ai-icon"><Sparkles :size="15" /></span>
              <div>
                <span class="meta">{{ item.model_name }} · {{ item.state === 'running' ? '处理中' : item.state === 'failed' ? '处理失败' : item.state === 'stopped' ? '已停止' : item.result_type === 'answer' ? '已回复' : '已生成' }}</span>
                <a v-if="item.result_type === 'report'" class="report-link"
                  :href="workspaceUrl(currentProject.id, selectedChat, item.id).href"
                  :aria-current="selectedArtifactId === item.id ? 'true' : undefined"
                  @click.left.exact.prevent="openArtifact(item.id)"><FileText :size="16" /> 查看调研报告</a>
                <a v-else-if="item.result_type === 'ppt'" class="report-link"
                  :href="workspaceUrl(currentProject.id, selectedChat, item.id).href"
                  :aria-current="selectedArtifactId === item.id ? 'true' : undefined"
                  @click.left.exact.prevent="openArtifact(item.id)"><Presentation :size="16" /> 查看 PPT</a>
                <a v-else-if="item.result_type === 'word'" class="report-link"
                  :href="workspaceUrl(currentProject.id, selectedChat, item.id).href"
                  :aria-current="selectedArtifactId === item.id ? 'true' : undefined"
                  @click.left.exact.prevent="openArtifact(item.id)"><BookText :size="16" /> 查看 Word 文档</a>
                <button v-if="item.result_type === 'report' || item.result_type === 'ppt' || item.result_type === 'word'"
                  type="button" class="quiet" @click="copyGeneratedNotice = ''; copyGeneratedMessage = item.id"><BookOpen :size="15" /> 加入个人知识库</button>
                <div v-if="item.state === 'failed'" class="generation-error">
                  <p class="danger-text" role="alert"><CircleAlert :size="16" aria-hidden="true" /><span>{{ item.response }}</span></p>
                  <button class="quiet retry" :disabled="running || sending" @click="generate(item.prompt, item.model_id, item.has_checkpoint ? item.id : undefined, undefined, undefined, undefined, item.artifact_selection)"><RotateCw :size="14" /> {{ item.has_checkpoint ? '继续任务' : '重试' }}</button>
                </div>
                <AgentRunDetails v-if="item.state === 'running' || item.agent_elapsed_ms != null || item.agent_events?.length"
                  :project-id="currentProject.id" :item="item" :web-timeline="currentProject.kind === 'website'" />
                <p v-if="item.state === 'running'" v-show="!item.agent_question" class="in-progress"><LoaderCircle class="spin" :size="16" /> {{ item.agent_progress || '正在处理你的请求…' }}</p>
                <p v-else-if="item.state !== 'failed' && item.response">{{ item.response }}</p>
                <button v-if="item.state === 'stopped'"
                  class="quiet retry" :disabled="running || sending" @click="generate(item.prompt, item.model_id, item.has_checkpoint ? item.id : undefined, undefined, undefined, undefined, item.artifact_selection)"><RotateCw :size="14" /> {{ item.has_checkpoint ? '继续任务' : '重试' }}</button>
              </div>
            </div>
          </div>
          </template>
        </div>
        </div>
        </div>
        <div class="editor-area">
          <div v-if="activeModel?.source === 'platform' && !activeModel.available" class="model-note">
            <CircleAlert :size="15" /><span>平台 DeepSeek 尚未配置。<button class="link" @click="showModels(); editModel()">添加自己的 Key</button></span>
          </div>
          <div v-else-if="research && !researchSearchAvailable" class="model-note">
            <CircleAlert :size="15" /><span>网页搜索尚未配置，可提供公开 HTTPS 链接或 API 地址。</span>
          </div>
          <p v-if="workspaceError || streamError" class="error" role="alert">{{ workspaceError || streamError }}</p>
          <p v-if="supportsAttachments && attachmentError" class="error notice" role="alert">{{ attachmentError }}</p>
          <p v-if="supportsAttachments && hasPendingAttachments" class="meta attachment-status-tip">
            <LoaderCircle class="spin" :size="14" /> 附件正在上传或经 MinerU 解析，完成后可发送…
          </p>
          <form class="composer" :class="{ dragging: supportsAttachments && attachmentDragging }"
            @submit.prevent="generate()"
            @dragenter="onComposerDragEnter" @dragover="onComposerDragOver"
            @dragleave="onComposerDragLeave" @drop="onComposerDrop">
            <input v-if="supportsAttachments" ref="attachmentPicker" type="file" :accept="attachmentAccept" multiple hidden @change="onAttachmentInput">
            <div v-if="supportsAttachments && attachmentDragging" class="composer-drop-hint">松开以上传文件到当前对话（单文件最大 20 MB）</div>
            <ChatAttachmentChips v-if="supportsAttachments" :files="attachments" removable :removing="removingAttachment"
              @open="openAttachmentPreview" @remove="removeAttachment" />
            <QuoteReference v-if="artifactReference" class="artifact-selection-reference"
              :label="artifactReference.label" :text="artifactReference.text" removable
              @remove="artifactReference = undefined" />
            <textarea ref="composerText" v-model="prompt" @keydown.enter="sendOnEnter" @paste="onComposerPaste"
              :aria-label="knowledge ? '知识库问题' : research ? '调研主题' : ppt ? 'PPT 需求' : word ? 'Word 文档需求' : '建站需求'"
              :placeholder="knowledge ? '根据上传的资料提问…' : research ? '提问、继续讨论，或粘贴/上传文件生成调研报告…' : ppt ? '描述 PPT 主题、页数、风格，或粘贴/上传参考文件…' : word ? '描述 Word 文档主题、章节、受众，或粘贴/上传参考文件…' : currentProject.revision ? '提问、粘贴/上传文件，或描述你想修改的地方…' : '提问、粘贴/上传参考文件，或描述你想生成的网站…'" rows="3" maxlength="6000"></textarea>
            <div class="composer-actions">
              <div v-if="showThinkingControls" class="thinking-popover">
                <button class="quiet thinking-trigger" type="button" aria-haspopup="dialog" :aria-expanded="thinkingPopoverOpen"
                  @click="thinkingPopoverOpen = !thinkingPopoverOpen">
                  <Sparkles :size="15" /> 思考：{{ selectedThinkingLevel.label }}
                </button>
                <div v-if="thinkingPopoverOpen" class="thinking-popover-panel" role="dialog" aria-label="思考强度设置" @click.stop>
                  <div class="thinking-popover-heading"><strong>思考强度</strong><span>{{ selectedThinkingLevel.label }}</span></div>
                  <div class="thinking-slider" :style="{ '--thinking-progress': (thinkingLevel * 50) + '%' }">
                    <div class="thinking-track" aria-hidden="true">
                      <span v-for="(level, index) in thinkingLevels" :key="level.value" :class="{ reached: index <= thinkingLevel }"></span>
                    </div>
                    <input id="thinking-effort" v-model.number="thinkingLevel" type="range" min="0" :max="thinkingLevels.length - 1"
                      step="1" :aria-valuetext="selectedThinkingLevel.label" />
                  </div>
                  <div class="thinking-level-labels" aria-hidden="true"><span v-for="level in thinkingLevels" :key="level.value">{{ level.label }}</span></div>
                </div>
              </div>
              <div class="model-choice">
                <button class="icon" aria-label="打开模型设置" title="模型设置" type="button" @click="showModels"><Settings2 :size="17" /></button>
                <button v-if="supportsAttachments" class="icon" type="button"
                  :disabled="attachmentUploading || loadingChat"
                  :aria-label="attachmentUploading ? '正在上传文件' : '上传文件'"
                  :title="attachmentMineru ? '上传或直接粘贴文件（Excel/Word/PPT/PDF/图片/文本，单文件最大 20 MB）' : '上传或粘贴图片和文本文件（单文件最大 20 MB）'"
                  @click="attachmentPicker?.click()">
                  <LoaderCircle v-if="attachmentUploading" class="spin" :size="17" aria-hidden="true" />
                  <Paperclip v-else :size="17" aria-hidden="true" />
                </button>
              </div>
              <button v-if="activeGeneration && runningInAnotherChat" class="quiet" type="button" @click="selectChat(activeGeneration.chat_id ?? '')"><LoaderCircle class="spin" :size="14" /> 查看正在生成的对话</button>
              <button v-else-if="activeGeneration" class="stop-generation" type="button" :disabled="stopping || activeGeneration.agent_progress === '正在停止生成…'" @click="stopGeneration"><Square :size="14" /> {{ stopping || activeGeneration.agent_progress === '正在停止生成…' ? '正在停止…' : '停止生成' }}</button>
              <button v-else class="primary send" type="submit" :disabled="(!prompt.trim() && !hasReadyImage) || !activeModel?.available || sending || loadingChat || hasPendingAttachments"><Send :size="15" /> 发送</button>
            </div>
          </form>
          <ComposerContext :model="activeModel" :history="conversation" />
        </div>
      </aside>
      <div class="workspace-divider" role="separator" tabindex="0" aria-orientation="vertical"
        aria-label="调整对话和预览宽度" aria-controls="conversation-pane"
        :aria-valuemin="minimumConversationWidth" :aria-valuemax="maximumConversationWidth"
        :aria-valuenow="actualConversationWidth" @pointerdown="startDividerDrag" @pointermove="moveDivider"
        @pointerup="endDividerDrag" @pointercancel="endDividerDrag" @lostpointercapture="endDividerDrag"
        @keydown="resizeDividerByKey"></div>
      <ReportPane v-if="research" :project-id="currentProject.id" :report-id="selectedArtifactId" @reference="addArtifactReference" />
      <PptPane v-else-if="ppt" :project-id="currentProject.id" :deck-id="selectedArtifactId" @reference="addArtifactReference" />
      <WordPane v-else-if="word" :project-id="currentProject.id" :doc-id="selectedArtifactId" @reference="addArtifactReference" />
      <section v-else id="website-result" :key="currentProject.id" class="result">
        <header class="pane-head result-head">
          <div class="tabs" aria-label="结果视图">
            <button :aria-pressed="tab === 'preview'" @click="setTab('preview')"><Monitor :size="17" /> 预览</button>
            <button :aria-pressed="tab === 'source'" @click="setTab('source')"><Code2 :size="18" /> 源码</button>
            <button :aria-pressed="tab === 'data'" @click="setTab('data')"><Database :size="16" /> 数据表</button>
          </div>
          <div v-show="tab === 'preview'" class="preview-actions">
            <span class="status" :class="currentProject.draftRevision ? 'starting' : currentProject.preview"><i></i>{{ starting ? '处理中' : currentProject.revision || currentProject.draftRevision || currentProject.hasSavedDraft ? stateLabel(currentProject) : '未生成' }}</span>
            <a v-if="currentProject.revision || currentProject.draftRevision || currentProject.hasSavedDraft"
              class="independent-preview" :href="'./preview/' + currentProject.id + (currentProject.draftRevision || !currentProject.revision ? '?draft=1' : '')"
              target="_blank" rel="noopener noreferrer"><ExternalLink :size="15" /> 独立预览</a>
            <button v-if="currentProject.revision" type="button" @click="manageShare('open')"><Link2 :size="16" /> 分享预览</button>
            <template v-if="activePreviewRevision">
              <button class="icon" type="button" aria-label="刷新预览" title="刷新预览" @click="loadPreview"><RotateCw :size="16" /></button>
              <button class="quiet" type="button" :disabled="starting" @click="stopPreview()"><Square :size="14" /> 停止</button>
            </template>
            <button v-if="currentProject.hasSavedDraft && !currentProject.draftRevision"
              type="button" :disabled="starting" @click="startPreview(true)"><Play :size="15" /> 预览候选</button>
          </div>
          <span v-if="source" v-show="tab === 'source'" class="source-label"><LockKeyhole :size="14" /> 只读 · 版本 {{ source.version }}</span>
          <span v-if="currentProject.revision" v-show="tab === 'data'" class="source-label"><LockKeyhole :size="14" /> 正式数据 · 只读</span>
        </header>
        <div v-show="tab === 'preview'" class="result-stage">
          <p v-if="previewError" class="error notice" role="alert">{{ previewError }}</p>
          <PreviewFrame v-if="preview" :src="preview.previewUrl" :revision="preview.revision"
            @reference="addArtifactReference" />
          <div v-else class="empty-preview">
            <span class="large-icon"><Monitor :size="27" /></span>
            <h2>{{ previewError ? '预览暂不可用' : starting || activePreviewRevision || currentProject.preview === 'starting' ? '正在准备预览' : currentProject.revision ? '预览已停止' : running ? '正在生成首版' : '还没有预览' }}</h2>
            <button v-if="currentProject.revision && !activePreviewRevision" class="primary" type="button"
              :disabled="starting || currentProject.preview === 'starting'" @click="startPreview()"><Play :size="16" /> 启动预览</button>
          </div>
        </div>
        <ProjectDataPane v-if="dataOpened" v-show="tab === 'data'" :project-id="currentProject.id" :revision="currentProject.revision" />
        <div v-if="source && fileNames.length" v-show="tab === 'source'" class="source-stage">
          <nav aria-label="项目文件">
            <span class="source-nav-label">文件</span>
            <SourceFileTree :files="fileNames" :file-sizes="fileSizes" :selected="sourceFile" @select="sourceFile = $event" />
          </nav>
          <section class="source-editor" aria-label="源码查看器">
            <header class="source-file-heading">
              <ImageIcon v-if="previewImage" :size="15" aria-hidden="true" />
              <FileCode2 v-else :size="15" aria-hidden="true" />
              <span>{{ sourceFile }}</span>
              <span v-if="fileSizes[sourceFile]" class="source-file-size">· {{ fileSizes[sourceFile] }}</span>
            </header>
            <div v-if="material" class="source-file-meta">
              <span>{{ material.upload ? '上传原件' : 'Agent 资料' }}</span>
              <a :href="materialDownloadUrl" :download="sourceDownloadName">下载文件</a>
              <template v-if="material.upload && material.text && (materialPage > 1 || materialHasNext)">
                <button type="button" :disabled="materialPage === 1 || materialText === null" @click="materialPage--">上一页</button>
                <span>第 {{ materialPage }} 页</span>
                <button type="button" :disabled="!materialHasNext" @click="materialPage++">下一页</button>
              </template>
            </div>
            <p v-if="materialError" class="error notice" role="alert">{{ materialError }}</p>
            <div v-else-if="material?.image && materialDownloadUrl" class="source-image-pane">
              <KnowledgeImagePreview :key="materialDownloadUrl" :src="materialDownloadUrl + '&image=1'" :name="sourceFile" />
            </div>
            <div v-else-if="material && (!material.text || materialText === null)" class="source-file-meta">
              <span>{{ material.text ? '正在读取资料…' : '下载查看文件内容' }}</span>
            </div>
            <div v-else-if="previewImage && binaryFileUrl" class="source-image-pane">
              <div class="source-file-meta">
                <span>{{ binaryFile?.mime }} · {{ formatFileSize(binaryFile?.bytes ?? 0) }}</span>
                <a :href="binaryFileUrl" :download="sourceDownloadName">下载文件</a>
              </div>
              <KnowledgeImagePreview :key="binaryFileUrl" :src="binaryFileUrl" :name="sourceFile" />
            </div>
            <div v-else-if="binaryFile" class="source-file-meta">
              <span>{{ binaryFile.mime }} · {{ formatFileSize(binaryFile.bytes) }}</span>
              <a :href="binaryFileUrl" :download="sourceDownloadName">下载文件</a>
            </div>
            <div v-else :key="sourceFile" class="source-scroll" tabindex="0" aria-label="只读源码">
              <span class="source-gutter" aria-hidden="true">{{ sourceLineNumbers }}</span>
              <pre><code>{{ sourceText }}</code></pre>
            </div>
          </section>
        </div>
        <div v-else v-show="tab === 'source'" class="empty-preview">
          <span class="large-icon"><Code2 :size="26" /></span><h2>{{ source ? '还没有文件' : '正在读取文件' }}</h2>
        </div>
      </section>
    </main>
  </div>

  <div v-if="modal" class="modal-overlay" @click.self="closeModal" @keydown.esc="closeModal">
    <section class="dialog" :class="{ 'model-dialog': modal === 'models', 'attachment-dialog': modal === 'attachment' }" role="dialog" aria-modal="true" aria-labelledby="dialog-title">
      <header class="dialog-heading">
        <h2 id="dialog-title">{{ { create: projectCategories.find(category => category.kind === newProjectKind)?.createLabel, rename: '重命名项目', delete: '删除项目', models: '模型设置', share: '分享预览', attachment: previewAttachment?.name || '附件解析内容' }[modal] }}</h2>
        <button class="icon" aria-label="关闭" @click="closeModal"><X :size="20" /></button>
      </header>
      <template v-if="modal === 'attachment' && previewAttachment">
        <img v-if="previewAttachment.image_mime && currentProject" :src="'./api/projects/' + currentProject.id + '/attachments/' + previewAttachment.id + '/image'"
          :alt="previewAttachment.name" class="attachment-preview-image">
        <img v-else-if="previewAttachment.thumbnail" :src="previewAttachment.thumbnail" :alt="previewAttachment.name" class="attachment-preview-image">
        <template v-if="previewAttachment.text">
          <p class="meta">共 {{ previewAttachment.text.length }} 字符</p>
          <pre class="attachment-preview-text">{{ previewAttachment.text }}</pre>
        </template>
      </template>
      <template v-else-if="modal === 'share'">
        <p class="description">知道链接的人可以打开并操作预览，无需登录。访客使用独立数据。</p>
        <div v-if="shareLink" class="stack">
          <label>分享链接
            <span class="share-copy">
              <input ref="shareInput" :value="shareLink.url" readonly @focus="shareInput?.select()">
              <button type="button" @click="copyShare"><Copy :size="15" /> 复制</button>
            </span>
          </label>
          <p class="meta">正在分享版本 {{ shareLink.version }} · {{ formatDate(shareLink.expires) }} 到期</p>
          <p v-if="!shareLink.current" class="description">项目已有新版本。更新后，访客仍可使用这条链接。</p>
        </div>
        <label>{{ shareLink ? '新的有效期（从现在起）' : '分享有效期' }}
          <select v-model.number="shareDays" :disabled="busy">
            <option v-for="day in 7" :key="day" :value="day">{{ day }} 天</option>
          </select>
        </label>
        <p v-if="modalError" class="error" role="alert">{{ modalError }}</p>
        <p v-if="shareFeedback" class="success" role="status">{{ shareFeedback }}</p>
        <div class="dialog-actions wrap">
          <button v-if="shareLink" class="quiet danger-text" :disabled="busy" @click="manageShare('revoke')">撤销链接</button>
          <button v-if="shareLink" :disabled="busy" @click="manageShare('extend')">延长有效期</button>
          <button v-if="shareLink && !shareLink.current" class="primary" :disabled="busy" @click="manageShare('create')">{{ busy ? '正在更新…' : '更新到最新版本' }}</button>
          <button v-if="!shareLink" class="primary" :disabled="busy" @click="manageShare('create')">{{ busy ? '请稍候…' : '创建分享链接' }}</button>
        </div>
      </template>
      <template v-else-if="modal === 'models'">
        <div class="stack">
          <label>调用模型
            <select v-model="selectedModel" :disabled="busy" @change="resetModelEditor">
              <option v-for="model in models" :key="model.id" :value="model.id" :disabled="!model.available">{{ modelLabel(model) }}</option>
            </select>
          </label>
          <div class="dialog-actions wrap">
            <button v-if="activeModel?.source === 'custom'" type="button" :disabled="busy" @click="editModel(activeModel)">编辑当前模型</button>
            <button type="button" :disabled="busy" @click="editModel()"><Plus :size="15" /> 添加自定义模型</button>
          </div>
        </div>
        <form v-if="modelEditorOpen" class="stack" @submit.prevent="modelAction('save')">
          <label>配置名称<input v-model.trim="modelDraft.name" required maxlength="48" placeholder="例如：我的 DeepSeek"></label>
          <label>接口地址（Base URL）<input v-model.trim="modelDraft.baseUrl" type="url" required maxlength="500" placeholder="https://api.example.com/v1"></label>
          <label>模型名<input v-model.trim="modelDraft.model" required maxlength="160" placeholder="例如 deepseek-flash"></label>
          <label>图片输入
            <select v-model="modelDraft.imageInput">
              <option value="auto">按模型识别</option>
              <option value="native">直接发送图片</option>
              <option value="ocr">使用 MinerU 识别</option>
            </select>
          </label>
          <label>API Key<input v-model.trim="modelDraft.key" type="password" autocomplete="new-password" :required="!modelDraft.id" maxlength="1024" :placeholder="modelDraft.id ? '留空保留现有 Key' : '输入 API Key'"></label>
          <div class="dialog-actions wrap">
            <button v-if="modelDraft.id" type="button" class="quiet danger-text" :disabled="busy" @click="modelAction('delete')"><Trash2 :size="15" /> 删除配置</button>
            <button type="button" :disabled="busy" @click="modelAction('test')">测试连接</button>
            <button class="primary" :disabled="busy" type="submit">{{ busy ? '处理中…' : '保存并选用' }}</button>
          </div>
        </form>
        <p v-if="modalError" class="error" role="alert">{{ modalError }}</p>
        <p v-if="modelFeedback" class="success" role="status"><Check :size="16" /> {{ modelFeedback }}</p>
      </template>
      <form v-else class="stack" @submit.prevent="saveProject">
        <p v-if="modal === 'delete'">确定删除「{{ target?.name }}」吗？{{ target?.kind === 'knowledge' ? '该知识库的对话和文件解析内容将一起删除。' : target?.kind === 'research' ? '该项目的对话和报告将一起删除。' : target?.kind === 'ppt' ? '该项目的对话和所有 PPT 版本将一起删除。' : target?.kind === 'word' ? '该项目的对话和所有 Word 文档版本将一起删除。' : '该项目的对话、源码和预览数据将一起删除。' }}</p>
        <label v-else>项目名称<input ref="nameInput" v-model.trim="name" required maxlength="60" :placeholder="newProjectKind === 'knowledge' ? '例如：公司制度' : newProjectKind === 'research' ? '例如：行业趋势调研' : newProjectKind === 'ppt' ? '例如：Q3 产品战略汇报' : newProjectKind === 'word' ? '例如：2026 年度数字化实施方案' : '例如：每日待办'"></label>
        <p v-if="modalError" class="error" role="alert">{{ modalError }}</p>
        <div class="dialog-actions">
          <button type="button" @click="closeModal">取消</button>
          <button v-if="modal === 'delete'" class="danger" :disabled="busy" type="submit">删除项目</button>
          <button v-else class="primary" :disabled="busy" type="submit">{{ modal === 'create' ? newProjectKind === 'knowledge' ? '创建知识库' : newProjectKind === 'research' ? '创建调研' : newProjectKind === 'ppt' ? '创建 PPT' : newProjectKind === 'word' ? '创建 Word' : '创建项目' : '保存' }}</button>
        </div>
      </form>
    </section>
  </div>
  <SaveGeneratedFile v-if="currentProject && copyGeneratedMessage"
    :project-id="currentProject.id" :message-id="copyGeneratedMessage"
    @close="copyGeneratedMessage = ''"
    @saved="copyGeneratedMessage = ''; copyGeneratedNotice = $event"
  />
  <div v-if="copyGeneratedNotice" class="knowledge-copy-notice success" role="status">
    {{ copyGeneratedNotice }}
    <button type="button" class="icon" aria-label="关闭提示" @click="copyGeneratedNotice = ''"><X :size="15" /></button>
  </div>
</template>
