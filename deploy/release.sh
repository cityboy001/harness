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
  # Keep old hashed assets available to browsers that still have the previous page open.
  rsync -ac -- "$source/dist/" "$app/dist/"
}

check_service() {
  sudo -n systemctl is-active "$service" &&
    curl -fsS --retry 5 --retry-connrefused --max-time 5 "$local_url/api/session" -o /dev/null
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

rollback() {
  local status=$?
  (( status != 0 )) || return 0
  printf 'Release %s failed after the code switch started. Restoring %s\n' "$release" "$previous" >&2
  if sudo -n systemctl stop "$service" &&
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
  return "$status"
}

exec 9>"$app/.deploy.lock"
flock -n 9
printf '%s  %s\n' "$sha256" "$archive" | sha256sum -c
mkdir "$stage"
tar -xzf "$archive" -C "$stage"
for manifest in package.json package-lock.json; do
  if ! cmp -s <(sed 's/\r$//' "$stage/$manifest") <(sed 's/\r$//' "$app/$manifest"); then
    printf 'Production dependencies differ from %s. Prepare and verify Linux dependencies before release.\n' "$manifest" >&2
    exit 1
  fi
done
test -s "$stage/dist/index.html"
for part in server src test; do test -d "$stage/$part"; done
ln -s "$app/node_modules" "$stage/node_modules"
"$runtime" -e 'import(process.argv[1])' "$stage/server/app.mjs"

# Keep Chromium and its installed dependencies from the current image.
sudo -n docker image tag "$browser_image" "$previous_browser_image"
sudo -n docker build --network=none --pull=false -t "$next_browser_image" -f - "$stage" <<DOCKERFILE
FROM $previous_browser_image
COPY server/browser-runner.mjs server/generation-browser.mjs server/guest.mjs server/preview.mjs server/preview-requests.mjs server/models.mjs /runner/server/
COPY src/preview-document.js /runner/src/
DOCKERFILE

# Interactive previews run a separate guest image. Keep it in sync with acceptance.
sudo -n docker image tag "$preview_image" "$previous_preview_image"
sudo -n docker build --network=none --pull=false -t "$next_preview_image" -f - "$stage" <<DOCKERFILE
FROM $previous_preview_image
COPY server/guest.mjs /runner/guest.mjs
DOCKERFILE

# Exercise the actual preview image with a backend above the old 24 KB limit.
"$runtime" --input-type=module -e 'const source = "function handle(){return {status:200,body:{ok:true}};}" + " ".repeat(30000); console.log(JSON.stringify({type:"load",source,setup:true})); console.log(JSON.stringify({type:"request",input:{method:"GET",path:"/",query:{},body:null}}));' |
  sudo -n docker run --rm -i --pull=never --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --tmpfs /state:rw,noexec,nosuid,size=16m "$next_preview_image" |
  "$runtime" -e 'let input=""; for await (const chunk of process.stdin) input+=chunk; const [loaded,result]=input.trim().split("\n").map(JSON.parse); if (!loaded?.ok || !result?.ok || result.response?.status!==200 || result.response?.body?.ok!==true) process.exit(1);'
printf 'Isolated preview backend above 24 KB verified.\n'

# Capture SQLite and its key through systemd, then snapshot the application before making changes.
sudo -n systemctl start ai-site-builder-backup.service
mkdir -m 700 "$previous"
cp -a -- "$app/server" "$app/src" "$app/test" "$app/dist" "$previous/"
printf 'Rollback directory: %s\n' "$previous"

trap rollback EXIT
sudo -n systemctl stop "$service"
sync_app "$stage"
sudo -n docker image tag "$next_browser_image" "$browser_image"
sudo -n docker image tag "$next_preview_image" "$preview_image"
printf '%s\n' '{"files":{"index.html":"<h1>Preview</h1>","server.js":"function handle() { return {status: 200, body: []}; }"},"actions":[{"action":"assert_text","value":"Preview"},{"action":"screenshot"}]}' |
  sudo -n -u ai-site-builder sudo -n /usr/local/sbin/ai-site-builder-browser-test |
  "$runtime" -e 'let input = ""; for await (const chunk of process.stdin) input += chunk; const result = JSON.parse(input); if (result.status !== "passed" || !result.screenshots?.[0]?.data) process.exit(1);'
printf 'Isolated Chromium screenshot verified.\n'
printf '%s\n' \
  '{"mode":"playwright","files":{"index.html":"<input aria-label=\"Session\">","server.js":"function handle() { return {status: 200, body: []}; }"}}' \
  '{"source":"await frame.getByRole(\"textbox\").fill(\"retained\");"}' \
  '{"source":"return await frame.getByRole(\"textbox\").inputValue();"}' |
  sudo -n -u ai-site-builder sudo -n /usr/local/sbin/ai-site-builder-browser-test |
  "$runtime" -e 'let input = ""; for await (const chunk of process.stdin) input += chunk; const [first, second] = input.trim().split("\n").map(JSON.parse); if (first?.status !== "passed" || second?.status !== "passed" || second.value !== "retained") process.exit(1);'
printf 'Isolated Playwright session verified.\n'
sudo -n systemctl start "$service"
check_service
check_public "$stage/dist"
trap - EXIT
printf 'Release %s is live. Public index, entry assets and session verified.\n' "$release"
