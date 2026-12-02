<script setup lang="ts">
import { ChevronLeft, ChevronRight, Database, LoaderCircle, RotateCw } from 'lucide-vue-next';
import { onScopeDispose, ref, watch } from 'vue';
import { api, message } from './api';

interface DataCollection { name: string; recordCount: number }
interface DataField { name: string; types: string[] }
interface DataPage {
  totalRecords: number;
  fields: DataField[];
  fieldsTruncated: boolean;
  records: Array<{ id: string; [key: string]: unknown }>;
  nextOffset: number | null;
}

const props = defineProps<{ projectId: string; revision: string | null }>();
const collections = ref<DataCollection[]>([]);
const selected = ref('');
const page = ref<DataPage>();
const offset = ref(0);
const previousOffsets = ref<number[]>([]);
const loading = ref(false);
const error = ref('');
let requestId = 0;

async function loadData({ reloadCollections = false, start = 0, back = [] as number[] } = {}) {
  const id = ++requestId;
  page.value = undefined;
  error.value = '';
  loading.value = Boolean(props.revision);
  if (!props.revision) {
    collections.value = [];
    selected.value = '';
    return;
  }
  const path = 'projects/' + props.projectId + '/data?';
  const query = new URLSearchParams({ revision: props.revision });
  try {
    if (reloadCollections) {
      const result = await api<{ collections: DataCollection[] }>(path + query);
      if (id !== requestId) return;
      collections.value = result.collections;
      if (!result.collections.some(item => item.name === selected.value)) {
        selected.value = result.collections[0]?.name ?? '';
      }
    }
    if (!selected.value) return;
    query.set('collection', selected.value);
    query.set('offset', String(start));
    const result = await api<DataPage>(path + query);
    if (id !== requestId) return;
    page.value = result;
    offset.value = start;
    previousOffsets.value = back;
  } catch (cause) {
    if (id === requestId) error.value = message(cause);
  } finally {
    if (id === requestId) loading.value = false;
  }
}

watch(() => props.revision, () => void loadData({ reloadCollections: true }), { immediate: true });
onScopeDispose(() => { requestId++; });

function selectCollection(event: Event) {
  selected.value = (event.target as HTMLSelectElement).value;
  void loadData();
}

function nextPage() {
  const next = page.value?.nextOffset;
  if (next != null) void loadData({ start: next, back: [...previousOffsets.value, offset.value] });
}

function previousPage() {
  const previous = previousOffsets.value.at(-1);
  if (previous !== undefined) void loadData({ start: previous, back: previousOffsets.value.slice(0, -1) });
}

function displayValue(value: unknown) {
  return typeof value === 'string' && value.length ? value : JSON.stringify(value);
}
</script>

<template>
  <section v-if="!revision" class="empty-preview" aria-label="数据表">
    <span class="large-icon"><Database :size="25" aria-hidden="true" /></span>
    <h2>还没有数据表</h2>
    <p>生成网站并保存数据后，可以在这里查看。</p>
  </section>
  <section v-else class="data-stage" aria-label="数据表">
    <div class="data-panel">
      <header class="data-toolbar">
        <label v-if="collections.length" class="data-picker">
          <span>选择表</span>
          <select :value="selected" @change="selectCollection">
            <option v-for="item in collections" :key="item.name" :value="item.name">
              {{ item.name }}（{{ item.recordCount }} 条）
            </option>
          </select>
        </label>
        <button type="button" class="data-refresh" :disabled="loading" @click="loadData({ reloadCollections: true })">
          <RotateCw :size="14" aria-hidden="true" /> 刷新数据
        </button>
      </header>

      <div v-if="loading" class="data-state" role="status">
        <LoaderCircle class="spin" :size="18" aria-hidden="true" /> 正在读取数据…
      </div>
      <p v-else-if="error" class="data-state data-error" role="alert">{{ error }}</p>
      <div v-else-if="!collections.length" class="empty-preview data-empty">
        <span class="large-icon"><Database :size="25" aria-hidden="true" /></span>
        <h2>还没有已保存的记录</h2>
        <p>在网站里保存数据后，刷新这里即可查看。</p>
      </div>
      <template v-else-if="page">
        <div v-if="page.records.length" class="data-scroll" tabindex="0" :aria-label="selected + '的记录'">
          <table class="data-table" :aria-label="selected">
            <thead>
              <tr>
                <th v-for="field in page.fields" :key="field.name" scope="col">
                  <code>{{ field.name }}</code>
                  <span>{{ field.types.join(' / ') }}</span>
                </th>
                <th v-if="page.fieldsTruncated" scope="col">完整记录</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="record in page.records" :key="record.id">
                <td v-for="field in page.fields" :key="field.name">
                  <span v-if="Object.hasOwn(record, field.name)" class="data-value">{{ displayValue(record[field.name]) }}</span>
                  <span v-else class="data-missing" title="未设置" aria-label="未设置">—</span>
                </td>
                <td v-if="page.fieldsTruncated">
                  <details>
                    <summary>查看 JSON</summary>
                    <pre class="data-value">{{ JSON.stringify(record, null, 2) }}</pre>
                  </details>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else class="data-state">当前页没有记录。可以刷新数据。</p>
        <footer class="data-footer">
          <span aria-live="polite">
            <template v-if="page.records.length">{{ offset + 1 }}–{{ offset + page.records.length }} / </template>
            共 {{ page.totalRecords }} 条
          </span>
          <div class="data-pagination" aria-label="记录分页">
            <button type="button" :disabled="!previousOffsets.length" @click="previousPage">
              <ChevronLeft :size="14" aria-hidden="true" /> 上一页
            </button>
            <button type="button" :disabled="page.nextOffset === null" @click="nextPage">
              下一页 <ChevronRight :size="14" aria-hidden="true" />
            </button>
          </div>
        </footer>
      </template>
    </div>
  </section>
</template>

<style scoped>
.data-stage {
  display: flex; flex: 1; min-width: 0; min-height: 0;
  padding: clamp(9px, 1.5vw, 18px); background: var(--canvas);
}
.data-panel {
  display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0;
  border: 1px solid var(--line); border-radius: 9px; background: var(--surface);
}
.data-toolbar, .data-footer {
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px; flex-shrink: 0;
  padding: 9px 11px;
}
.data-toolbar { border-bottom: 1px solid var(--line); }
.data-picker { display: flex; align-items: center; gap: 8px; min-width: 0; color: var(--muted); font-size: .8125rem; }
.data-picker span { flex-shrink: 0; }
.data-picker select { max-inline-size: min(20rem, 100%); color: var(--ink); font-family: var(--mono); }
.data-refresh { margin-inline-start: auto; }
.data-scroll { flex: 1; min-height: 0; max-height: 65dvh; overflow: auto; overscroll-behavior: contain; }
.data-scroll:focus-visible { outline: 2px solid #7460c9; outline-offset: -2px; }
.data-table { width: 100%; border-collapse: separate; border-spacing: 0; text-align: left; }
.data-table :is(th, td) {
  padding: 8px 12px; vertical-align: top; border-bottom: 1px solid var(--line);
  border-inline-end: 1px solid var(--line);
}
.data-table :is(th, td):last-child { border-inline-end: 0; }
.data-table th {
  position: sticky; top: 0; z-index: 1; min-width: 7rem; max-width: 22rem;
  background: var(--sidebar); overflow-wrap: anywhere;
}
.data-table th code { font: 600 .8125rem/1.5 var(--mono); }
.data-table th span { display: block; font: .6875rem/1.5 var(--mono); color: var(--muted); }
.data-table tbody tr:hover { background: var(--canvas); }
.data-value {
  display: block; max-inline-size: 22rem; margin: 0; font: inherit;
  white-space: pre-wrap; overflow-wrap: anywhere;
}
.data-table details summary { white-space: nowrap; color: var(--accent); }
.data-table details pre { min-inline-size: 13ch; margin-top: 5px; font-family: var(--mono); }
.data-missing, .data-footer, .data-state { color: var(--muted); }
.data-footer { justify-content: space-between; border-top: 1px solid var(--line); font-size: .8125rem; }
.data-pagination { display: flex; gap: 4px; }
.data-state {
  display: flex; flex: 1; align-items: center; justify-content: center; gap: 8px;
  min-height: 145px; padding: 16px; text-align: center;
}
.data-empty { border-radius: 0 0 9px 9px; background: var(--surface); }
.data-error { color: var(--danger); }
@media (min-width: 621px) and (min-height: 480px) {
  .data-scroll { max-height: none; }
}
</style>
