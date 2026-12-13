#!/usr/bin/env bash
# Install the okf-runtime Agent Skill (https://github.com/spomytkin/OKF-Runtime).
#
# What it does:
#   1. Checks for Python 3.10+ and git.
#   2. Clones (or updates) the OKF-Runtime repository to a managed location,
#      unless run from inside an existing checkout, which is used as-is.
#   3. Symlinks the checkout into your agent's skills directory as
#      "okf-runtime" (the folder name must match the skill's frontmatter name).
#   4. Verifies the install by running the CLI the way SKILL.md invokes it.
#
# No sudo, no Node, no pip install: the runtime is Python 3.10+ standard
# library only. Safe to re-run: re-running updates the managed clone.
#
# Usage:
#   ./install.sh [options]
#   curl -fsSL https://raw.githubusercontent.com/spomytkin/OKF-Runtime/main/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/spomytkin/OKF-Runtime/main/install.sh | bash -s -- --agent codex
#
# Options:
#   --agent NAME     Skills directory to install into:
#                      claude  ~/.claude/skills/okf-runtime   (default)
#                      codex   ${CODEX_HOME:-~/.codex}/skills/okf-runtime
#                      agents  ~/.agents/skills/okf-runtime
#   --dest DIR       Install to this exact directory instead of --agent's.
#   --source-dir DIR Clone/update the repository here instead of the default
#                    ${XDG_DATA_HOME:-~/.local/share}/okf-runtime.
#   --repo-url URL   Repository to clone (default: the GitHub repo above).
#   --ref REF        Branch or tag to install (default: main).
#   --copy           Copy the skill instead of symlinking it.
#   --force          Replace an existing symlink that points elsewhere.
#                    Never deletes a real directory.
#   -h, --help       Show this help.
#
# Environment variables (flags take precedence):
#   OKF_RUNTIME_AGENT, OKF_RUNTIME_DEST, OKF_RUNTIME_SRC_DIR,
#   OKF_RUNTIME_REPO_URL, OKF_RUNTIME_REF, OKF_RUNTIME_PYTHON
#
# Uninstall: remove the symlink (or copy) from the skills directory, and
# optionally delete the managed clone. The script prints both paths.

set -euo pipefail

SKILL_NAME="okf-runtime"
REPO_URL="${OKF_RUNTIME_REPO_URL:-https://github.com/spomytkin/OKF-Runtime.git}"
REF="${OKF_RUNTIME_REF:-main}"
AGENT="${OKF_RUNTIME_AGENT:-claude}"
DEST="${OKF_RUNTIME_DEST:-}"
SRC_DIR="${OKF_RUNTIME_SRC_DIR:-}"
COPY=0
FORCE=0

info() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die()  { printf 'error: %s\n' "$*" >&2; exit 1; }

usage() {
    if [ -f "$0" ]; then
        awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"
    else
        info "Usage: install.sh [--agent claude|codex|agents] [--dest DIR]"
        info "       [--source-dir DIR] [--repo-url URL] [--ref REF] [--copy] [--force]"
        info "See https://github.com/spomytkin/OKF-Runtime/blob/main/INSTALL.md"
    fi
}

while [ $# -gt 0 ]; do
    case "$1" in
        --agent)      [ $# -ge 2 ] || die "--agent needs a value"; AGENT="$2"; shift 2 ;;
        --dest)       [ $# -ge 2 ] || die "--dest needs a value"; DEST="$2"; shift 2 ;;
        --source-dir) [ $# -ge 2 ] || die "--source-dir needs a value"; SRC_DIR="$2"; shift 2 ;;
        --repo-url)   [ $# -ge 2 ] || die "--repo-url needs a value"; REPO_URL="$2"; shift 2 ;;
        --ref)        [ $# -ge 2 ] || die "--ref needs a value"; REF="$2"; shift 2 ;;
        --copy)       COPY=1; shift ;;
        --force)      FORCE=1; shift ;;
        -h|--help)    usage; exit 0 ;;
        *)            die "unknown option: $1 (try --help)" ;;
    esac
done

[ -n "${HOME:-}" ] || die "HOME is not set; cannot determine install locations."

# --- Python 3.10+ ------------------------------------------------------------
PYTHON=""
if [ -n "${OKF_RUNTIME_PYTHON:-}" ]; then
    PYTHON="$OKF_RUNTIME_PYTHON"
else
    for cand in python3 python; do
        if command -v "$cand" >/dev/null 2>&1; then PYTHON="$cand"; break; fi
    done
fi
[ -n "$PYTHON" ] || die "Python not found. OKF Runtime needs Python 3.10 or newer.
Install it from https://www.python.org/downloads/ (or your package manager:
'brew install python3', 'sudo apt install python3', 'sudo dnf install python3'),
then re-run this installer."
if ! "$PYTHON" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
    FOUND="$("$PYTHON" --version 2>&1 | head -n 1 || echo unknown)"
    die "Python 3.10 or newer is required, but '$PYTHON' is: $FOUND
Install a newer Python from https://www.python.org/downloads/ and re-run,
or point OKF_RUNTIME_PYTHON at a Python 3.10+ interpreter."
fi
info "Python: $("$PYTHON" --version 2>&1) ($PYTHON)"

HAVE_GIT=0
command -v git >/dev/null 2>&1 && HAVE_GIT=1

canon() { (cd "$1" 2>/dev/null && pwd -P) || printf '%s\n' "$1"; }

is_skill_dir() {
    [ -f "$1/SKILL.md" ] && [ -d "$1/okf_runtime" ] && \
        grep -Eq "^name:[[:space:]]*${SKILL_NAME}[[:space:]]*$" "$1/SKILL.md"
}

# --- Destination -------------------------------------------------------------
if [ -z "$DEST" ]; then
    case "$AGENT" in
        claude) DEST="$HOME/.claude/skills/$SKILL_NAME" ;;
        codex)  DEST="${CODEX_HOME:-$HOME/.codex}/skills/$SKILL_NAME" ;;
        agents) DEST="$HOME/.agents/skills/$SKILL_NAME" ;;
        *) die "unknown --agent '$AGENT' (expected: claude, codex, agents; or use --dest DIR)" ;;
    esac
fi
if [ "$(basename "$DEST")" != "$SKILL_NAME" ]; then
    warn "destination folder is not named '$SKILL_NAME'; some agents require the folder name to match the skill name."
fi

# --- Source ------------------------------------------------------------------
# Run from inside a checkout? Use it as-is and never modify it.
SCRIPT_PATH="${BASH_SOURCE[0]:-}"
LOCAL_CHECKOUT=""
if [ -n "$SCRIPT_PATH" ] && [ -f "$SCRIPT_PATH" ]; then
    SCRIPT_DIR="$(canon "$(dirname "$SCRIPT_PATH")")"
    if is_skill_dir "$SCRIPT_DIR"; then LOCAL_CHECKOUT="$SCRIPT_DIR"; fi
fi

MANAGED=0
if [ -n "$SRC_DIR" ]; then
    MANAGED=1
elif [ -n "$LOCAL_CHECKOUT" ]; then
    SRC_DIR="$LOCAL_CHECKOUT"
    info "Using existing checkout: $SRC_DIR (left unmodified)"
elif [ ! -L "$DEST" ] && [ -d "$DEST/.git" ] && is_skill_dir "$DEST"; then
    # Previously cloned straight into the skills directory: update in place.
    SRC_DIR="$DEST"
    MANAGED=1
    info "Found existing install (checkout) at: $DEST"
else
    SRC_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/$SKILL_NAME"
    MANAGED=1
fi

if [ "$MANAGED" -eq 1 ]; then
    [ "$HAVE_GIT" -eq 1 ] || die "git not found. Install git from https://git-scm.com/downloads
(or your package manager), then re-run this installer."
    if [ -d "$SRC_DIR/.git" ]; then
        is_skill_dir "$SRC_DIR" || die "$SRC_DIR is a git checkout but not the okf-runtime skill; refusing to touch it. Use --source-dir to pick another location."
        info "Updating $SRC_DIR ..."
        if [ -n "$(git -C "$SRC_DIR" status --porcelain 2>/dev/null)" ]; then
            warn "$SRC_DIR has local changes; skipping update and installing the current state."
        elif ! git -C "$SRC_DIR" fetch --quiet origin "$REF" 2>/dev/null; then
            warn "could not fetch from origin (offline?); installing the current state of $SRC_DIR."
        else
            git -C "$SRC_DIR" checkout --quiet "$REF" 2>/dev/null || \
                warn "could not check out '$REF' in $SRC_DIR; installing the current state."
            git -C "$SRC_DIR" pull --quiet --ff-only origin "$REF" 2>/dev/null || \
                warn "could not fast-forward $SRC_DIR to origin/$REF; installing the current state."
        fi
    elif [ -e "$SRC_DIR" ] && [ -n "$(ls -A "$SRC_DIR" 2>/dev/null)" ]; then
        die "$SRC_DIR already exists and is not a git checkout; refusing to overwrite it. Move it aside or use --source-dir DIR."
    else
        info "Cloning $REPO_URL ($REF) to $SRC_DIR ..."
        mkdir -p "$(dirname "$SRC_DIR")"
        git clone --quiet --branch "$REF" "$REPO_URL" "$SRC_DIR" || \
            die "git clone failed. Check the repository URL/ref and your network connection."
    fi
fi

is_skill_dir "$SRC_DIR" || die "$SRC_DIR does not look like the okf-runtime skill (SKILL.md with name: $SKILL_NAME plus okf_runtime/ expected)."

# --- Install into the skills directory ---------------------------------------
copy_skill() {
    mkdir -p "$DEST"
    (cd "$SRC_DIR" && tar --exclude='./.git' --exclude='./.cache' \
        --exclude='*/__pycache__' -cf - .) | (cd "$DEST" && tar -xf -)
}

if [ "$(canon "$DEST")" = "$(canon "$SRC_DIR")" ] && [ -d "$DEST" ]; then
    info "Skill already in place at: $DEST"
elif [ -L "$DEST" ]; then
    if [ "$(canon "$DEST")" = "$(canon "$SRC_DIR")" ]; then
        info "Symlink already in place: $DEST -> $SRC_DIR"
    elif [ "$FORCE" -eq 1 ]; then
        info "Replacing symlink $DEST (was -> $(readlink "$DEST"))"
        rm "$DEST"
        if [ "$COPY" -eq 1 ]; then copy_skill; else ln -s "$SRC_DIR" "$DEST"; fi
    else
        die "$DEST is a symlink to $(readlink "$DEST"), not to $SRC_DIR.
Re-run with --force to replace the symlink, or use --dest DIR."
    fi
elif [ -d "$DEST" ]; then
    if [ -z "$(ls -A "$DEST")" ]; then
        rmdir "$DEST"
        mkdir -p "$(dirname "$DEST")"
        if [ "$COPY" -eq 1 ]; then copy_skill; else ln -s "$SRC_DIR" "$DEST"; fi
    elif [ "$COPY" -eq 1 ] && is_skill_dir "$DEST"; then
        info "Refreshing copied skill at: $DEST"
        copy_skill
    else
        die "$DEST already exists and is not empty; refusing to overwrite it.
Move it aside, or install elsewhere with --dest DIR."
    fi
elif [ -e "$DEST" ]; then
    die "$DEST already exists and is not a directory; refusing to overwrite it."
else
    mkdir -p "$(dirname "$DEST")"
    if [ "$COPY" -eq 1 ]; then
        copy_skill
        info "Copied skill to: $DEST"
    else
        ln -s "$SRC_DIR" "$DEST"
        info "Linked skill: $DEST -> $SRC_DIR"
    fi
fi

# --- Verify, exactly the way SKILL.md invokes the CLI -------------------------
info "Verifying: (cd $DEST && $PYTHON -B -m okf_runtime.cli --root tests/fixtures/samples bundle-info)"
if ! VERIFY_OUT="$(cd "$DEST" && "$PYTHON" -B -m okf_runtime.cli --root tests/fixtures/samples bundle-info 2>&1)"; then
    printf '%s\n' "$VERIFY_OUT" >&2
    die "verification failed: the CLI did not run from $DEST. See INSTALL.md troubleshooting."
fi
printf '%s\n' "$VERIFY_OUT" | head -n 8
info "Verification OK."

cat <<EOF

okf-runtime skill installed:
  Skill directory: $DEST
  Source checkout: $SRC_DIR

Next steps:
  1. Restart your agent (or start a new session) so it discovers the skill.
  2. Ask it to use OKF Runtime on a bundle, e.g. "catalog the OKF bundle in ./my-bundle".

Update later by re-running this installer.
Uninstall:
  rm "$DEST"$([ "$COPY" -eq 1 ] && printf '  # (a copy: use rm -rf)' || true)
EOF
if [ "$MANAGED" -eq 1 ]; then
    info "  rm -rf \"$SRC_DIR\"   # optional: remove the managed clone"
else
    info "  (your checkout at $SRC_DIR is yours; the installer never modifies it)"
fi
