const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const originalPreviewExtensions = new Set(['.pdf', '.docx', '.pptx', '.xlsx']);

export function isImagePreview(ext: string) {
  return imageExtensions.has(ext);
}

export function canPreviewWithoutDetail(ext: string | null) {
  const normalized = ext?.toLowerCase() ?? '';
  return isImagePreview(normalized) || originalPreviewExtensions.has(normalized);
}
