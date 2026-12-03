export function readBrowserFiles(serialized) {
  const files = JSON.parse(serialized);
  delete files["server.js"];
  return files;
}
