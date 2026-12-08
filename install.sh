#!/bin/sh
# Liquid installer for macOS and Linux.
#
#   curl -fsSL https://suhaanm.github.io/liquid/install.sh | sh
#
# It checks for Node.js 22.13+, installs the `useliquid` npm package into ~/.useliquid (no sudo), puts the `liquid`
# command on your PATH and tells you what to run next. Run it again to upgrade. Settings, as environment variables:
#
#   USELIQUID_VERSION=0.1.0       install this version instead of the latest
#   USELIQUID_HOME=~/.useliquid   where to install
#   USELIQUID_FULL=1              also install the Claude Code binary that can ship with the Claude Agent SDK (a 190 MB
#                                 download). Not needed when Claude Code is installed or you use an API key.
#   USELIQUID_CLOUD=bedrock,vertex also install the client for Claude on that cloud: bedrock (Amazon Bedrock), vertex
#                                 (Google Vertex AI), foundry (Microsoft Foundry), aws (Claude Platform on AWS)
#   USELIQUID_NO_MODIFY_PATH=1    don't add Liquid to PATH in your shell profile
#   USELIQUID_PACKAGE=<spec>      install this npm spec or tarball instead (for testing)
#
# Uninstall:  curl -fsSL https://suhaanm.github.io/liquid/install.sh | sh -s -- --uninstall

set -eu

main() {
  if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
    B=$(printf '\033[1m'); D=$(printf '\033[2m'); G=$(printf '\033[32m'); Y=$(printf '\033[33m'); R=$(printf '\033[31m'); X=$(printf '\033[0m')
  else
    B=''; D=''; G=''; Y=''; R=''; X=''
  fi
  home_dir="${USELIQUID_HOME:-$HOME/.useliquid}"
  bin_dir="$home_dir/bin"

  case "${1:-}" in
    --uninstall) uninstall; return ;;
    -h|--help) say "Usage: install.sh [--uninstall]   Settings: USELIQUID_VERSION, USELIQUID_HOME, USELIQUID_FULL=1, USELIQUID_CLOUD=bedrock,vertex,foundry,aws, USELIQUID_NO_MODIFY_PATH=1"; return ;;
    "") ;;
    *) fail "unknown option $1 (use --uninstall, or no option to install)" ;;
  esac

  say ""
  say "  ${B}Liquid${X} ${D}installer${X}"
  say ""

  case "$(uname -s 2>/dev/null || echo unknown)" in
    Darwin|Linux) ;;
    MINGW*|MSYS*|CYGWIN*|Windows_NT) fail "this installer is for macOS and Linux. On Windows run: npm install -g useliquid" ;;
    *) say "  ${Y}!${X} Untested system $(uname -s); trying anyway." ;;
  esac

  # Node.js 22.13 or newer: Liquid stores its data with Node's built-in SQLite.
  command -v node >/dev/null 2>&1 || node_help "none"
  node_version=$(node -p 'process.versions.node' 2>/dev/null || echo 0.0.0)
  major=$(printf '%s' "$node_version" | cut -d. -f1)
  minor=$(printf '%s' "$node_version" | cut -d. -f2)
  if [ "$major" -lt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -lt 13 ]; }; then node_help "v$node_version"; fi
  command -v npm >/dev/null 2>&1 || fail "npm was not found next to Node.js $node_version. Reinstall Node.js from https://nodejs.org"
  say "  ${G}✓${X} Node.js $node_version"

  spec="${USELIQUID_PACKAGE:-useliquid@${USELIQUID_VERSION:-latest}}"
  omit="--omit=optional"
  [ "${USELIQUID_FULL:-}" = "1" ] && omit=""
  extras=""
  for c in $(printf '%s' "${USELIQUID_CLOUD:-}" | tr ',' ' '); do
    case "$c" in
      bedrock) extras="$extras @anthropic-ai/bedrock-sdk" ;;
      vertex) extras="$extras @anthropic-ai/vertex-sdk" ;;
      foundry) extras="$extras @anthropic-ai/foundry-sdk" ;;
      aws) extras="$extras @anthropic-ai/aws-sdk" ;;
      *) fail "USELIQUID_CLOUD: unknown cloud \"$c\" (use bedrock, vertex, foundry or aws)" ;;
    esac
  done

  # A small private npm project of its own in ~/.useliquid/lib, so nothing needs sudo and optional dependencies can be
  # left out (npm ignores --omit for global installs).
  mkdir -p "$home_dir/lib" "$bin_dir" || fail "could not create $home_dir"
  [ -f "$home_dir/lib/package.json" ] || printf '{\n  "name": "useliquid-install",\n  "private": true,\n  "description": "Liquid, installed by https://suhaanm.github.io/liquid/install.sh"\n}\n' > "$home_dir/lib/package.json"

  say "  ${D}Installing $spec into $home_dir …${X}"
  log=$(mktemp "${TMPDIR:-/tmp}/useliquid-install.XXXXXX")
  # shellcheck disable=SC2086
  if ! npm install --prefix "$home_dir/lib" --no-audit --no-fund --no-update-notifier --loglevel=error $omit "$spec" $extras >"$log" 2>&1; then
    cat "$log" >&2
    rm -f "$log"
    fail "npm could not install $spec (output above)."
  fi
  rm -f "$log"

  for cmd in liquid useliquid; do
    [ -e "$home_dir/lib/node_modules/.bin/$cmd" ] || fail "the install finished but the $cmd command is missing."
    ln -sf "$home_dir/lib/node_modules/.bin/$cmd" "$bin_dir/$cmd"
  done
  version=$("$bin_dir/liquid" --version 2>/dev/null) || fail "Liquid is installed but did not run. Try: $bin_dir/liquid --help"
  say "  ${G}✓${X} Liquid $version  ${D}$bin_dir/liquid${X}"

  # Make `liquid` reachable from new shells.
  on_path=1
  case ":$PATH:" in *":$bin_dir:"*) ;; *) on_path=0 ;; esac
  other=$(command -v liquid 2>/dev/null || true)
  if [ "$on_path" -eq 0 ]; then
    if [ "${USELIQUID_NO_MODIFY_PATH:-}" = "1" ]; then
      say "  ${Y}!${X} $bin_dir is not on your PATH. Add it: export PATH=\"$bin_dir:\$PATH\""
    else
      add_to_path "$bin_dir"
    fi
  elif [ -n "$other" ] && [ "$other" != "$bin_dir/liquid" ]; then
    say "  ${Y}!${X} Another \`liquid\` comes first on your PATH: $other"
  fi

  say ""
  say "  ${B}Next${X}"
  say ""
  say "    cd path/to/your-app"
  say "    liquid init     ${D}# adds the script tag, writes liquid.config.json (shows the plan first)${X}"
  say "    liquid dev      ${D}# starts Liquid; open your app and press Alt+L${X}"
  say ""
  if command -v claude >/dev/null 2>&1; then
    say "  ${D}AI: Claude Code is installed here, so Liquid will use its sign-in. To use another model, open the${X}"
    say "  ${D}dashboard (the link \`liquid dev\` prints) → Settings → AI provider.${X}"
  else
    say "  ${D}AI: open the dashboard (the link \`liquid dev\` prints) → Settings → AI provider, and paste an API key${X}"
    say "  ${D}for Anthropic, OpenAI, Gemini, OpenRouter or another provider. Local models work too (Ollama, LM Studio).${X}"
  fi
  say "  ${D}Docs: https://github.com/suhaanm/liquid#readme${X}"
  if [ "$on_path" -eq 0 ] && [ "${USELIQUID_NO_MODIFY_PATH:-}" != "1" ]; then
    say ""
    say "  ${Y}Open a new terminal${X} (or run: export PATH=\"$bin_dir:\$PATH\") so the \`liquid\` command is found."
  fi
  say ""
}

say() { printf '%s\n' "$*"; }
fail() { printf '%s\n' "${R}error${X}: $*" >&2; exit 1; }

node_help() {
  say "  ${R}✕${X} Liquid needs Node.js 22.13 or newer (found: $1)."
  say ""
  say "    macOS with Homebrew:   brew install node"
  say "    With nvm:              nvm install 22"
  say "    Anything else:         https://nodejs.org/en/download"
  say ""
  say "  Then run this installer again."
  say ""
  exit 1
}

profile_file() {
  case "$(basename "${SHELL:-sh}")" in
    zsh) echo "${ZDOTDIR:-$HOME}/.zshrc" ;;
    bash) if [ "$(uname -s)" = "Darwin" ]; then echo "$HOME/.bash_profile"; else echo "$HOME/.bashrc"; fi ;;
    fish) echo "$HOME/.config/fish/config.fish" ;;
    *) echo "$HOME/.profile" ;;
  esac
}

add_to_path() {
  dir="$1"
  profile=$(profile_file)
  line="export PATH=\"$dir:\$PATH\""
  case "$profile" in *config.fish) line="fish_add_path $dir" ;; esac
  if [ -f "$profile" ] && grep -F "$dir" "$profile" >/dev/null 2>&1; then return 0; fi
  mkdir -p "$(dirname "$profile")"
  printf '\n# Added by the Liquid installer\n%s\n' "$line" >> "$profile"
  say "  ${G}✓${X} Added $dir to PATH in $profile"
}

uninstall() {
  if [ -d "$home_dir" ]; then rm -rf "$home_dir"; say "  ${G}✓${X} Removed $home_dir"; else say "  Nothing to remove at $home_dir"; fi
  for f in "${ZDOTDIR:-$HOME}/.zshrc" "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile" "$HOME/.config/fish/config.fish"; do
    if [ ! -f "$f" ] || ! grep -F "$bin_dir" "$f" >/dev/null 2>&1; then continue; fi
    tmp=$(mktemp "${TMPDIR:-/tmp}/useliquid-profile.XXXXXX")
    grep -v -F -e "$bin_dir" -e "# Added by the Liquid installer" "$f" > "$tmp" || true
    cat "$tmp" > "$f"; rm -f "$tmp"
    say "  ${G}✓${X} Removed Liquid from PATH in $f"
  done
  say "  Each project's data stays in its .liquid/ folder."
}

main "$@"
