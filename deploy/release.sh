#!/usr/bin/env bash
set -euo pipefail

release=${1:?release is required}
sha256=${2:?SHA-256 is required}
[[ "$release" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]
[[ "$sha256" =~ ^[a-f0-9]{64}$ ]]

app=/srv/ai-site-builder
archive="$HOME/builder-$release.tar.gz"
stage="$app/.release-$release"
previous="$app/.rollback-$release"
runtime=/usr/local/lib/ai-site-builder/node
service=ai-site-builder
browser_image=ai-site-builder-browser:1
next_browser_image="ai-site-builder-browser:release-$release"
previous_browser_image="ai-site-builder-browser:rollback-$release"
preview_image=ai-site-builder-preview:1
next_preview_image="ai-site-builder-preview:release-$release"
previous_preview_image="ai-site-builder-preview:rollback-$release"
local_url=http://127.0.0.1:3127/builder
public_url=https://aitishici.site/builder

sync_app() {
  local source=$1 part
  for part in server src test; do
    rsync -ac --delete -- "$source/$part/" "$app/$part/" || return
  done
  rsync -ac -- "$source/deploy/backup.mjs" "$app/deploy/backup.mjs" || return
  # Keep old hashed assets available to browsers that still have the previous page open.
  rsync -ac -- "$source/dist/" "$app/dist/"
}

check_service() {
  local details
  if ! sudo -n systemctl is-active --quiet "$service"; then
    printf 'Service %s failed to reach active state.\n' "$service" >&2
    return 1
  fi
  printf 'Waiting for the local session API.\n'
  if ! details=$(curl -fsS --retry 5 --retry-connrefused --max-time 5 "$local_url/api/session" -o /dev/null 2>&1); then
    printf 'Local session API check failed after retries: %s\n' "${details##*$'\n'}" >&2
    return 1
  fi
}

check_public() {
  local expected=$1 asset
  curl -fsS --retry 3 --max-time 10 -H 'Cache-Control: no-cache' "$public_url/" -o "$stage/public-index.html" || return
  cmp "$stage/public-index.html" "$expected/index.html" || return
  local -a assets
  mapfile -t assets < <(sed -nE 's/.*(src|href)="\.\/(assets\/index-[^"]+\.(js|css))".*/\2/p' "$expected/index.html")
  [[ ${#assets[@]} -eq 2 ]] || return
  for asset in "${assets[@]}"; do
    curl -fsS --retry 3 --max-time 10 "$public_url/$asset" -o "$stage/public-asset" || return
    cmp "$stage/public-asset" "$expected/$asset" || return
  done
  curl -fsS --retry 3 --max-time 10 "$public_url/api/session" -o /dev/null
}

restore_legacy_project_files() {
  if [[ ! -f "$previous/server/project-snapshots.mjs" ]]; then
    sudo -n -u ai-site-builder "$runtime" "$stage/server/project-files-rollback.mjs" /var/lib/ai-site-builder
  fi
}

rollback() {
  printf 'Release %s failed after the code switch started. Restoring %s\n' "$release" "$previous" >&2
  if sudo -n systemctl stop "$service" &&
    restore_legacy_project_files &&
    sudo -n docker tag "$previous_browser_image" "$browser_image" &&
    sudo -n docker tag "$previous_preview_image" "$preview_image" &&
    sync_app "$previous" &&
    sudo -n systemctl start "$service" &&
    check_service &&
    check_public "$previous/dist"; then
    printf 'Previous version restored and verified.\n' >&2
  else
    printf 'Rollback could not be verified. Snapshot: %s\n' "$previous" >&2
  fi
}

write_result() {
  printf '%s %s\n' "$1" "$sha256" > "$stage/.deploy-result.tmp" &&
    mv -f -- "$stage/.deploy-result.tmp" "$stage/.deploy-result"
}

finish_failed_release() {
  local status=$?
  (( status != 0 )) || return 0
  if (( switching )); then rollback; fi
  write_result failed || printf 'Could not save the failure status for %s.\n' "$release" >&2
  exit "$status"
}

exec 9>"$app/.deploy.lock"
flock -n 9
printf '%s  %s\n' "$sha256" "$archive" | sha256sum -c
mkdir "$stage"
switching=0
trap finish_failed_release EXIT
tar -xzf "$archive" -C "$stage"
for manifest in package.json package-lock.json; do
  if ! cmp -s <(sed 's/\r$//' "$stage/$manifest") <(sed 's/\r$//' "$app/$manifest"); then
    printf 'Production dependencies differ from %s. Prepare and verify Linux dependencies before release.\n' "$manifest" >&2
    exit 1
  fi
done
test -s "$stage/dist/index.html"
test -f "$stage/deploy/backup.mjs"
test -f "$stage/deploy/prune-releases.mjs"
test -f "$app/deploy/backup.mjs"
for part in server src test; do test -d "$stage/$part"; done
ln -s "$app/node_modules" "$stage/node_modules"
"$runtime" -e 'import(process.argv[1])' "$stage/server/app.mjs"

# Keep Chromium and its installed dependencies from the current image.
mkdir -p "$stage/backend-dependencies/@esbuild"
backend_platform=$("$runtime" -p 'process.platform + "-" + process.arch')
cp -a -- "$app/node_modules/esbuild" "$app/node_modules/es-module-lexer" "$stage/backend-dependencies/"
cp -a -- "$app/node_modules/@esbuild/$backend_platform" "$stage/backend-dependencies/@esbuild/"
sudo -n docker image tag "$browser_image" "$previous_browser_image"
sudo -n docker build --network=none --pull=false -t "$next_browser_image" -f - "$stage" <<DOCKERFILE
FROM $previous_browser_image
COPY backend-dependencies/ /runner/node_modules/
COPY server/browser-runner.mjs server/candidate-workspace.mjs server/candidate-chromium.mjs server/generation-browser.mjs server/guest.mjs server/preview.mjs server/preview-requests.mjs server/models.mjs server/deepseek-tools.mjs server/tool-json.mjs server/workspace-source.mjs server/workspace-wire.mjs server/project-files.mjs server/project-backend.mjs server/native-preview.mjs /runner/server/
COPY src/preview-document.js /runner/src/
RUN command -v git && command -v curl && install -d -o pwuser -g pwuser -m 0700 /task && touch /task/.volume
DOCKERFILE

# Interactive previews run a separate guest image. Keep it in sync with acceptance.
sudo -n docker image tag "$preview_image" "$previous_preview_image"
sudo -n docker build --network=none --pull=false -t "$next_preview_image" -f - "$stage" <<DOCKERFILE
FROM $previous_preview_image
COPY server/guest.mjs server/project-files.mjs /runner/
DOCKERFILE

# Exercise the actual preview image with a backend above the old 24 KB limit.
"$runtime" --input-type=module -e 'const source = "function handle(){return {status:200,body:{ok:true}};}" + " ".repeat(30000); console.log(JSON.stringify({type:"load",source,setup:true})); console.log(JSON.stringify({type:"request",input:{method:"GET",path:"/",query:{},body:null}}));' |
  sudo -n docker run --rm -i --pull=never --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --tmpfs /state:rw,noexec,nosuid,size=16m "$next_preview_image" |
  "$runtime" -e 'let input=""; for await (const chunk of process.stdin) input+=chunk; const [loaded,result]=input.trim().split("\n").map(JSON.parse); if (!loaded?.ok || !result?.ok || result.response?.status!==200 || result.response?.body?.ok!==true) process.exit(1);'
printf 'Isolated preview backend above 24 KB verified.\n'

# Capture SQLite and its key through systemd, then snapshot the application before making changes.
sudo -n systemctl start ai-site-builder-backup.service
mkdir -m 700 "$previous" "$previous/deploy"
cp -a -- "$app/deploy/backup.mjs" "$previous/deploy/"
cp -a -- "$app/server" "$app/src" "$app/test" "$app/dist" "$previous/"
printf 'Rollback directory: %s\n' "$previous"

switching=1
sudo -n systemctl stop "$service"
sync_app "$stage"
sudo -n docker image tag "$next_browser_image" "$browser_image"
sudo -n docker image tag "$next_preview_image" "$preview_image"
printf '%s\n' '{"files":{"index.html":"<h1>Preview</h1>","server.js":"function handle() { return {status: 200, body: []}; }"},"actions":[{"action":"assert_text","value":"Preview"},{"action":"screenshot"}]}' |
  sudo -n -u ai-site-builder sudo -n /usr/local/sbin/ai-site-builder-browser-test |
  "$runtime" -e 'let input = ""; for await (const chunk of process.stdin) input += chunk; const result = JSON.parse(input); if (result.status !== "passed" || !result.screenshots?.[0]?.data) process.exit(1);'
printf 'Isolated Chromium screenshot verified.\n'
BUILDER_TEST_CANDIDATE_CONTAINER=1 "$runtime" --test "$stage/test/candidate-container.test.mjs"
BUILDER_TEST_WEB_CONTAINER=1 "$runtime" --test --test-name-pattern='production launcher' "$stage/test/web-agent.test.mjs"
sudo -n systemctl start "$service"
check_service
check_public "$stage/dist"
write_result live
trap - EXIT
printf 'Release %s is live. Public index, entry assets and session verified.\n' "$release"
if ! "$runtime" "$stage/deploy/prune-releases.mjs" "$release"; then
  printf 'Release is live, but old release directories could not be pruned.\n' >&2
fi
