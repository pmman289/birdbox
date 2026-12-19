export function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

// POSIX sh on Linux and OpenWrt. Download fully before starting the shell so
// an interrupted transfer cannot execute the first half of an installer.
export function setupCommand(url: string): string {
  return [
    "( umask 077",
    'file=$(mktemp /tmp/birdbox-setup.XXXXXX) || exit 1',
    `trap 'rm -f "$file"' 0`,
    "trap 'exit 1' 1 2 15",
    `url=${shellSingleQuote(url)}`,
    'if command -v curl >/dev/null 2>&1; then curl -fgsSL "$url" -o "$file"',
    'elif command -v wget >/dev/null 2>&1; then wget -q -O "$file" "$url"',
    "else echo '缺少 curl 或 wget' >&2; exit 1",
    'fi && sh -n "$file" && sh "$file" )',
  ].join("; ");
}
