import { describeProjectFiles } from './project-files.mjs';

export function readBrowserFiles(serialized) {
  return describeProjectFiles(JSON.parse(serialized)).files;
}
