export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function api<T>(path: string, method = 'GET', body?: unknown, anonymous = false): Promise<T> {
  const url = new URL('./api/' + path, location.href);
  const file = body instanceof Blob;
  const response = await fetch(url, {
    method,
    credentials: anonymous ? 'omit' : 'same-origin',
    headers: body === undefined ? undefined : { 'Content-Type': file ? 'application/octet-stream' : 'application/json' },
    body: body === undefined ? undefined : file ? body : JSON.stringify(body)
  }).catch(() => { throw new ApiError(0, '暂时无法连接服务器，请检查网络后重试。'); });
  const value = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, value?.error || '网络请求失败，请稍后重试。');
  return value as T;
}

export function uploadFile<T>(path: string, file: File, onProgress: (bytes: number, sent: boolean) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.upload.addEventListener('progress', (event) => onProgress(event.loaded, false));
    request.upload.addEventListener('load', () => onProgress(file.size, true));
    request.open('POST', new URL('./api/' + path, location.href));
    request.responseType = 'json';
    request.setRequestHeader('Content-Type', 'application/octet-stream');
    request.addEventListener('load', () => {
      if (request.status >= 200 && request.status < 300) resolve(request.response as T);
      else reject(new ApiError(request.status, request.response?.error || '网络请求失败，请稍后重试。'));
    });
    request.addEventListener('error', () => reject(new ApiError(0, '暂时无法连接服务器，请检查网络后重试。')));
    request.send(file);
  });
}

export function message(error: unknown) {
  return error instanceof Error ? error.message : '操作失败，请稍后重试。';
}

export interface User { id: string; name: string }
export type ProjectKind = 'website' | 'research' | 'ppt' | 'word' | 'knowledge';
export interface Project { id: string; name: string; kind: ProjectKind; defaultKnowledge?: boolean; updated: number; revision: string | null; draftRevision?: string | null; hasSavedDraft?: boolean; preview: 'starting' | 'running' | 'stopped' }
export type ImageInputMode = 'auto' | 'native' | 'ocr';
export const imageOnlyPrompt = '请描述本轮发来的图片内容。';
export interface Model { id: string; name: string; model: string; source: 'platform' | 'custom' | 'demo'; available: boolean; baseUrl?: string; imageInput?: ImageInputMode; contextWindow?: number; deepSeekCache?: boolean }
export type AgentRole = 'central' | 'frontend' | 'backend' | 'browser' | 'direct' | 'analyze' | 'read_project' | 'edit_project';
export type AgentState = 'waiting' | 'running' | 'done' | 'failed';
export type AcceptanceStatus = 'passed' | 'failed' | 'unverified' | 'not_run';
interface LayoutMeasurement { value: number; width: number; height: number; page: string }
export interface AcceptanceItem {
  id: string;
  requirement: string;
  expected: string;
  kind: 'primary' | 'regression';
  status: AcceptanceStatus;
  detail: string;
  checks: {
    number: number; action: string; selector?: string; scope?: string; reference?: string;
    value?: string; minCount?: number; maxCount?: number; metric?: string; status: AcceptanceStatus; detail: string;
    actual?: LayoutMeasurement; baseline?: LayoutMeasurement;
  }[];
}
export type AgentEvent =
  | { kind: 'assign'; role: AgentRole; task: string; round: number; taskId?: string; title?: string; dependsOn?: string[] }
  | { kind: 'status'; role: AgentRole; state: AgentState; detail?: string; taskId?: string; title?: string }
  | { kind: 'check'; role: 'browser'; state: 'done' | 'failed'; round: number; step?: number; action?: string; selector?: string; expected?: string; detail?: string; diagnostic?: boolean }
  | { kind: 'activity'; taskId?: string; toolCallId?: string; detail: string; decision?: string; details?: string; elapsedMs?: number; execution?: { mode: 'direct' | 'hybrid'; steps: string[]; completed: number; stepDetails?: Array<{
    id: string; condition: string; status: 'pending' | 'in_progress' | 'completed' | 'blocked'; result?: string
  }> } }
  | { kind: 'progress'; detail: string; details?: string; elapsedMs?: number; taskId?: never; decision?: never }
  | { kind: 'commentary'; detail: string; elapsedMs?: number; taskId?: never }
  | { kind: 'acceptance'; taskId?: string; candidateDigest: string; round: number; items: AcceptanceItem[] };
export interface AgentQuestion {
  id: string;
  question: string;
  kind: 'choice' | 'certificate';
  mode: 'single' | 'multiple';
  options: { id: string; label: string; description?: string }[];
  allowOther: boolean;
  detail?: string;
  url?: string;
}
interface GeneratedDocumentSelection {
  artifactId: string;
  kind: 'report' | 'ppt' | 'word';
  version: number;
  text: string;
  start: number;
  end: number;
  label: string;
}
export interface WebsiteSelection { artifactId: string; kind: 'website'; page: string; text: string; label: string }
export type ArtifactSelection = GeneratedDocumentSelection | WebsiteSelection;
export interface Conversation { id: string; context_usage?: { model: string; inputTokens: number; cacheHitTokens?: number; cacheMissTokens?: number }; prompt: string; model_id: string; model_name: string; state: 'running' | 'failed' | 'complete' | 'stopped'; response: string | null; created: number; has_reasoning: 0 | 1; has_checkpoint?: 0 | 1; result_type: 'answer' | 'revision' | 'report' | 'ppt' | 'word' | null; agent_progress: string | null; agent_events?: AgentEvent[]; agent_elapsed_ms?: number | null; agent_question?: AgentQuestion; artifact_selection?: ArtifactSelection; document_selection?: KnowledgeDocumentSelection; attachments?: ChatAttachment[] }
export interface AgentToolCall {
  id: string; name: string; arguments: string; result: string | null; error: string | null;
  state: 'running' | 'complete' | 'failed' | 'stopped' | 'interrupted'; startedAt: number; elapsedMs: number | null;
  failed?: boolean; agent?: string;
}
interface WebAgentUsage {
  modelTurns?: number; modelTurnsWithUsage?: number; inputTokens?: number; outputTokens?: number;
  toolCalls?: number; toolOutputBytes?: number; historyBytesOmitted?: number; sourceLines?: number;
  repeatedSourceLines?: number; avoidedSourceLines?: number; redundantReadsSkipped?: number; redundantBackendChecksSkipped?: number;
  browserChecks?: number; browserRetries?: number;
}
export interface AgentTrace {
  message: { id: string; prompt: string; response: string | null; model_name: string; created: number;
    state: Conversation['state']; agent_started_at?: number | null; agent_elapsed_ms: number | null };
  context: (Record<string, unknown> & { webAgentUsage?: WebAgentUsage }) | null;
  reasoning: string; events: AgentEvent[]; tools: AgentToolCall[];
}
export interface AgentErrorRun {
  id: string; projectId: string; projectName: string; chatId: string | null; chatTitle: string | null;
  prompt: string; modelName: string; state: 'complete' | 'failed' | 'stopped'; created: number; failureCount: number;
}
export interface ProjectChat { id: string; title: string }
export interface ChatChange { projectId: string; chatId: string; kind: 'rename' | 'delete' | 'clear' }
export interface TurnSummary { id: string; prompt: string; preview: string; resultType: Conversation['result_type'] }
export interface ProjectWorkspace {
  clearedChat?: string;
  project: Project;
  chats: ProjectChat[];
  messages: Conversation[];
  turnIndex?: TurnSummary[];
  researchSearchAvailable: boolean;
  activeGeneration: { id: string; chat_id: string | null; agent_progress: string | null } | null;
}
export interface ResearchReport { html: string; version: number }
export interface PptTheme {
  name: string;
  primary: string;
  secondary: string;
  surface: string;
  accent: string;
  text: string;
  muted: string;
  onPrimary: string;
  fontFamily: string;
}
export type PptTransition = 'none' | 'fade' | 'push' | 'wipe' | 'zoom';
export interface PptSlide {
  index: number;
  title: string;
  layout: string;
  tone: 'dark' | 'light';
  transition?: PptTransition;
  html: string;
  notes: string;
}
export interface PptDeck {
  templateId: string;
  title: string;
  theme: PptTheme;
  slides: PptSlide[];
}
export interface PptDeckRecord { deck: PptDeck; version: number }
export interface WordTheme {
  name: string;
  primary: string;
  accent: string;
  surface: string;
  text: string;
  muted: string;
  border: string;
  fontPreset?: 'sans' | 'serif' | 'fangsong' | 'kaiti';
  fontSize?: number;
  lineHeight?: number;
  paragraphSpacing?: number;
  pageMargin?: 'narrow' | 'normal' | 'wide';
  headingStyle?: 'underline' | 'bar' | 'plain' | 'center';
  firstLineIndent?: boolean;
  tableDensity?: 'compact' | 'normal' | 'relaxed';
  fontFamily: string;
  headingFontFamily?: string;
}
export interface WordMeta {
  author: string;
  organization: string;
  date: string;
  docNo: string;
  category: string;
}
export interface WordSection {
  index: number;
  title: string;
  html: string;
  pageBreakBefore: boolean;
}
export interface WordDoc {
  templateId: string;
  title: string;
  subtitle: string;
  headerText: string;
  showCover: boolean;
  showToc: boolean;
  showHeaderFooter?: boolean;
  meta: WordMeta;
  theme: WordTheme;
  sections: WordSection[];
}
export interface WordDocRecord { doc: WordDoc; version: number }
export interface ChatAttachment {
  id: string;
  name: string;
  size: number;
  created: number;
  state: 'uploading' | 'parsing' | 'ready' | 'failed';
  error: string | null;
  thumbnail?: string | null;
  image_mime?: string | null;
}
export interface ProjectBinaryFile { bytes: number; mime: string }
export interface Revision { revision: string; version: number; files: Record<string, string>; binaryFiles?: Record<string, ProjectBinaryFile> }
export interface ProjectMaterial { path: string; fingerprint: string; bytes: number; text: 0 | 1; upload?: boolean; image?: boolean }
export type ProjectSource = Omit<Revision, 'revision' | 'version'> & { revision: string | null; version: number | null; materials: ProjectMaterial[] };
export type PreviewSite = { revision: string } & (
  { previewUrl: string; root?: never; pages?: never } |
  { root: string; pages: string[]; previewUrl?: never }
);
export type SharedRevision = PreviewSite & { name: string };
export interface ShareLink { url: string; expires: number; version: number; current: boolean }

export type KnowledgeNodeType = 'folder' | 'doc' | 'file';
export type KnowledgeNodeState = 'uploading' | 'parsing' | 'indexing' | 'ready' | 'failed';
export interface KnowledgeNode {
  id: string;
  parent_id: string | null;
  node_type: KnowledgeNodeType;
  name: string;
  ext: string | null;
  mime: string | null;
  size: number;
  state: KnowledgeNodeState;
  chunk_count: number;
  error: string | null;
  created: number;
  updated: number;
}
export interface KnowledgeNodeDetail extends KnowledgeNode {
  content_json: string | null;
  content_md: string | null;
}

export interface KnowledgeDocumentSelection {
  text: string;
  from: number;
  to: number;
  startBlock: number;
  endBlock: number;
}
export interface KnowledgeTreeResponse {
  mineru: boolean;
  embedding: boolean;
  rerank?: boolean;
  imageEmbedding?: boolean;
  nodes: KnowledgeNode[];
}
export interface KnowledgeSheetData {
  name: string;
  totalRows: number;
  truncated: boolean;
  rowStart?: number;
  columnStart?: number;
  rows: string[][];
}
export interface KnowledgeSheetPreview {
  sheets: KnowledgeSheetData[];
  location?: { sheetIndex: number; row: number; column: number };
}
export interface KnowledgeSearchMatch {
  chunkId: string;
  heading: string;
  score: number;
  reason: string;
  highlight: string;
  excerpt: string;
}
export interface KnowledgeSearchFileResult {
  nodeId: string;
  name: string;
  nodeType: KnowledgeNodeType;
  ext: string | null;
  folderPath: string;
  score: number;
  matches: KnowledgeSearchMatch[];
}
export function searchKnowledgeImage(projectId: string, folderId: string | null, image: File) {
  const scope = folderId ? '?folderId=' + encodeURIComponent(folderId) : '';
  return api<KnowledgeSearchResponse>('projects/' + projectId + '/knowledge/image-search' + scope, 'POST', image);
}

export function pastedImage(event: ClipboardEvent) {
  return Array.from(event.clipboardData?.files ?? []).find(file => file.type.startsWith('image/'));
}

export interface KnowledgeSearchResponse {
  query: string;
  scopedCount: number;
  candidateCount: number;
  results: KnowledgeSearchFileResult[];
}
export interface KnowledgeQuickSearchItem {
  nodeId: string;
  name: string;
  nodeType: KnowledgeNodeType;
  ext: string | null;
  folderPath: string;
  updated: number;
  snippet: string;
  highlight: string;
  score: number;
}
export interface KnowledgeQuickSearchResponse {
  query: string;
  scopedCount: number;
  results: KnowledgeQuickSearchItem[];
}
