export interface SourceTreeNode {
  name: string;
  path: string;
  children?: SourceTreeNode[];
}

const kb = 1024;
const mb = kb * 1024;
const gb = mb * 1024;

// 未到下一档就停在当前单位：B → KB → MB，达到 1 GB 才用 GB。
export function formatFileSize(bytes: number) {
  if (bytes < kb) return bytes + ' B';
  if (bytes < mb) return trimUnit(bytes / kb) + ' KB';
  if (bytes < gb) return trimUnit(bytes / mb) + ' MB';
  return trimUnit(bytes / gb) + ' GB';
}

function trimUnit(value: number) {
  const text = value.toFixed(1);
  return text.endsWith('.0') ? text.slice(0, -2) : text;
}

export function buildSourceTree(files: string[]): SourceTreeNode[] {
  const root: SourceTreeNode[] = [];
  const folders = new Map<string, SourceTreeNode>();
  for (const file of files) {
    const parts = file.split('/');
    let list = root;
    let parent = '';
    for (let index = 0; index < parts.length; index++) {
      const name = parts[index];
      const path = parent ? parent + '/' + name : name;
      const isFile = index === parts.length - 1;
      if (isFile) {
        list.push({ name, path });
        continue;
      }
      let folder = folders.get(path);
      if (!folder) {
        folder = { name, path, children: [] };
        folders.set(path, folder);
        list.push(folder);
      }
      list = folder.children!;
      parent = path;
    }
  }
  sortNodes(root);
  return root;
}

function sortNodes(nodes: SourceTreeNode[]) {
  nodes.sort((left, right) => {
    const folderOrder = Number(Boolean(right.children)) - Number(Boolean(left.children));
    if (folderOrder) return folderOrder;
    return left.name.localeCompare(right.name, 'zh');
  });
  for (const node of nodes) {
    if (node.children) sortNodes(node.children);
  }
}
