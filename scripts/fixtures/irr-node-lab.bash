#!/usr/bin/env bash
# Sent over an already authenticated SSH connection to the disposable IRR lab.
set -euo pipefail
umask 077

id=${1:?run ID required}
operation=${2:?operation required}
argument=${3:-}
[[ $id =~ ^[0-9a-f]{16}$ ]] || exit 2
account="bbirr$id"
root="/var/lib/birdbox-irr-$id"
owner="/run/birdbox-irr-$id"
runtime="$owner/bird"

owns_lab() {
  [[ -d $owner && ! -L $owner && -f $owner/created ]] && [[ $(cat "$owner/created") == "$id" ]]
}

case "$operation" in
  create)
    [[ $argument =~ ^[A-Za-z0-9+/]+=*$ ]] || exit 2
    if id "$account" >/dev/null 2>&1 || getent group "$account" >/dev/null || [[ -e $root || -L $root ]]; then
      echo 'Lab resource already exists' >&2
      exit 1
    fi
    mkdir -m 0711 "$owner"
    mkdir -m 0750 "$root"
    printf '%s\n' "$id" > "$owner/created"
    useradd -M -U -d "$root/home" -s /bin/sh -G bird "$account"
    touch "$owner/account"
    chown "$account:bird" "$root"
    install -d -o "$account" -g bird -m 0750 "$root/versions" "$root/resources" "$root/resources/versions"
    install -d -o bird -g bird -m 0750 "$runtime"
    install -d -o "$account" -g "$account" -m 0700 "$root/home" "$root/home/.ssh"
    printf 'restrict ssh-ed25519 %s\n' "$argument" > "$root/home/.ssh/authorized_keys"
    chown "$account:$account" "$root/home/.ssh/authorized_keys"
    printf '%s\n' '# initial generated config' > "$root/versions/generated.conf.initial.conf"
    chown "$account:bird" "$root/versions/generated.conf.initial.conf"
    chmod 0640 "$root/versions/generated.conf.initial.conf"
    ln -s 'versions/generated.conf.initial.conf' "$root/generated.conf"
    printf '%s\n' 'router id 192.0.2.20;' 'protocol device {}' "include \"$root/generated.conf\";" > "$root/main.conf"
    chown "$account:bird" "$root/main.conf"
    chmod 0640 "$root/main.conf"
    /usr/sbin/bird -c "$root/main.conf" -s "$runtime/bird.ctl" -P "$runtime/bird.pid" -u bird -g bird
    for _ in $(seq 1 50); do [[ -S $runtime/bird.ctl ]] && break; sleep .1; done
    test -S "$runtime/bird.ctl"
    # Return public keys over the authenticated control channel.
    for key in /etc/ssh/ssh_host_*_key.pub; do
      if [[ -f $key ]]; then awk '{print $1, $2}' "$key"; fi
    done
    ;;
  destroy)
    owns_lab || exit 0
    if [[ -f $runtime/bird.pid && ! -L $runtime/bird.pid ]]; then
      pid=$(cat "$runtime/bird.pid")
      if [[ $pid =~ ^[1-9][0-9]*$ && -r /proc/$pid/cmdline ]] &&
          grep -Fzxq -- "$runtime/bird.ctl" "/proc/$pid/cmdline"; then
        kill -TERM "$pid"
        for _ in $(seq 1 50); do [[ -S $runtime/bird.ctl ]] || break; sleep .1; done
      fi
    fi
    if [[ -f $owner/account ]] && id "$account" >/dev/null 2>&1; then
      [[ $(getent passwd "$account" | cut -d: -f6) == "$root/home" ]] || exit 1
      userdel "$account"
    fi
    rm -rf -- "$root" "$owner"
    ;;
  check)
    owns_lab
    birdc -s "$runtime/bird.ctl" 'configure check'
    ;;
  link|before|after)
    owns_lab
    [[ $argument =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || exit 2
    link="$root/resources/define_${argument}.conf"
    case "$operation" in
      link) readlink "$link" ;;
      before) test "$(grep -Fc '192.0.2.0/24' "$link")" -eq 1 ;;
      after) grep -Fq '198.51.100.0/24' "$link" ;;
    esac
    ;;
  *) exit 2 ;;
esac
