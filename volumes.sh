#!/usr/bin/env bash
# Manage the Docker volumes of the ObjectStorage project.
#
# Usage:
#   ./volumes.sh save [dir]     Save each volume to dir/backup_<volume>.tar[.gz]
#   ./volumes.sh restore [dir]  Restore dir/backup_<volume>.tar[.gz] into each volume
#   ./volumes.sh open [dir]     Extract dir/backup_<volume>.tar[.gz] into dir/backup_<volume>/
#   ./volumes.sh list           List project volumes and matching archives
#
# Options via environment:
#   OUT_DIR    Default working directory (default: current directory)
#   COMPRESS=1 Save .tar.gz instead of .tar

set -euo pipefail

COMPOSE_PROJECT="objectstorage"

# Volume names as declared in compose.yml (without the project prefix).
VOLUMES=(
	object-storage-data
	object-storage-meta
	object-db-data
)

C_INFO="\033[36m"
C_WARN="\033[33m"
C_ERR="\033[31m"
C_RESET="\033[0m"

info() { printf "${C_INFO}==>${C_RESET} %s\n" "$*"; }
warn() { printf "${C_WARN}==> Warning:${C_RESET} %s\n" "$*"; }
die()  { printf "${C_ERR}==> Error:${C_RESET} %s\n" "$*" >&2; exit 1; }

usage() {
	sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'
	exit 1
}

volume_full_name() {
	printf '%s_%s' "$COMPOSE_PROJECT" "$1"
}

volume_exists() {
	docker volume inspect "$(volume_full_name "$1")" >/dev/null 2>&1
}

archive_path() {
	# $1 = out dir, $2 = volume name. Extension depends on COMPRESS.
	local ext=".tar"
	[ "${COMPRESS:-0}" = "1" ] && ext=".tar.gz"
	printf '%s/backup_%s%s' "$1" "$2" "$ext"
}

find_archive() {
	# $1 = out dir, $2 = volume name. Prefer .tar.gz, fall back to .tar.
	local gz="$1/backup_$2.tar.gz"
	local plain="$1/backup_$2.tar"
	if [ -f "$gz" ]; then
		printf '%s' "$gz"
	elif [ -f "$plain" ]; then
		printf '%s' "$plain"
	else
		return 1
	fi
}

need_docker() {
	command -v docker >/dev/null 2>&1 || die "docker is not installed or not in PATH"
}

cmd_save() {
	local out_dir="$1"
	mkdir -p "$out_dir"
	need_docker
	local tar_flags=(c f)
	[ "${COMPRESS:-0}" = "1" ] && tar_flags=(c z f)
	for volume in "${VOLUMES[@]}"; do
		volume_exists "$volume" || die "volume '$(volume_full_name "$volume")' does not exist (is the stack up?)"
		local archive
		archive="$(archive_path "$out_dir" "$volume")"
		info "Saving $(volume_full_name "$volume") -> $archive"
		docker run --rm \
			-v "$(volume_full_name "$volume"):/volume" \
			-v "$(cd "$out_dir" && pwd):/backup" \
			ubuntu tar "${tar_flags[@]}" "/backup/$(basename "$archive")" -C / volume
	done
	info "Done. Archives written to $out_dir"
	warn "Save while the stack is stopped (make stop) for a consistent snapshot."
}

cmd_restore() {
	local out_dir="$1"
	need_docker
	for volume in "${VOLUMES[@]}"; do
		volume_exists "$volume" || die "volume '$(volume_full_name "$volume")' does not exist (run 'make up' once to create it)"
		local archive
		archive="$(find_archive "$out_dir" "$volume")" || die "no archive found for '$volume' in $out_dir"
		info "Restoring $archive -> $(volume_full_name "$volume")"
		if [ "${archive##*.}" = "gz" ]; then
			tar_flags=(x z f)
		else
			tar_flags=(x f)
		fi
		docker run --rm \
			-v "$(volume_full_name "$volume"):/volume" \
			-v "$(cd "$out_dir" && pwd):/backup" \
			ubuntu tar "${tar_flags[@]}" "/backup/$(basename "$archive")" -C / --strip-components=1
	done
	info "Done. Volumes restored from $out_dir"
}

cmd_open() {
	local out_dir="$1"
	for volume in "${VOLUMES[@]}"; do
		local archive
		archive="$(find_archive "$out_dir" "$volume")" || die "no archive found for '$volume' in $out_dir"
		local dest="$out_dir/backup_$volume"
		info "Extracting $archive -> $dest"
		mkdir -p "$dest"
		if [ "${archive##*.}" = "gz" ]; then
			tar -xzf "$archive" -C "$dest" --strip-components=1
		else
			tar -xf "$archive" -C "$dest" --strip-components=1
		fi
	done
	info "Done. Extracted under $out_dir"
}

cmd_list() {
	need_docker
	info "Volumes of project '$COMPOSE_PROJECT':"
	for volume in "${VOLUMES[@]}"; do
		local full
		full="$(volume_full_name "$volume")"
		if volume_exists "$volume"; then
			printf '  [exists]  %s\n' "$full"
		else
			printf '  [missing] %s\n' "$full"
		fi
	done
	info "Archives in ${OUT_DIR:-.}:"
	local found=0 archive
	for volume in "${VOLUMES[@]}"; do
		if archive="$(find_archive "${OUT_DIR:-.}" "$volume")"; then
			printf '  %s (%s)\n' "$archive" "$(du -h "$archive" | cut -f1)"
			found=1
		fi
	done
	[ "$found" = "1" ] || printf '  (none)\n'
}

main() {
	[ $# -ge 1 ] || usage
	local cmd="$1"
	shift
	local out_dir="${OUT_DIR:-.}"
	[ $# -le 1 ] || die "at most one directory argument expected"
	[ $# -eq 1 ] && out_dir="$1"

	case "$cmd" in
		save)    cmd_save "$out_dir" ;;
		restore) cmd_restore "$out_dir" ;;
		open)    cmd_open "$out_dir" ;;
		list)    cmd_list ;;
		-h|--help|help) usage ;;
		*) usage ;;
	esac
}

main "$@"
