#!/system/bin/sh
# ZeroXWare OTA Guard core: keeps vivo's system updater (com.bbk.updater) away from its servers.
#
#   guard.sh status            machine-readable state (key=value lines) for the WebUI
#   guard.sh summary           the same state as readable text (action button, adb, terminal)
#   guard.sh apply [reason]    set the server override and the updater firewall, record the result
#   guard.sh ota-clean         delete downloaded files from /data/ota_package/{OTAPackage,VGCPackage}
#   guard.sh ue-stop           cancel a running update_engine job or reset an already written slot
#   guard.sh lift --dry-run    print what lifting would do
#   guard.sh lift --yes        remove every block, then the module itself
#
# Layer 1: the updater's own debug override (UToolsUtils.getProxyValue, Updater 4.9.32.1) points its update
#          servers (checks, early access, beta) at 127.0.0.1. Stored in /data/property, works without root.
# Layer 2: iptables REJECT for the updater uid, covering everything else it sends. Runtime only; restored
#          whenever root comes back.
# Nothing here writes to system partitions.

MODID=zeroxware_ota_guard
MODDIR=${MODDIR:-/data/adb/modules/$MODID}
STATE_DIR=/data/adb/$MODID
STATE=$STATE_DIR/last_apply
LOG=$STATE_DIR/guard.log
LOCK=$STATE_DIR/.lock
PKG=com.bbk.updater
PROP_DEBUG=persist.sys.u.debug
PROP_ADDR=persist.sys.u.server.addr
DEAD_ADDR=https://127.0.0.1/
PERSIST_FILE=/data/property/persistent_properties
OTA_DIRS="/data/ota_package/OTAPackage /data/ota_package/VGCPackage"
HOOK=/data/adb/late-load.d/70-zeroxware-ota-guard.sh
CHECKED_UPDATER=4.9.32.1

now() { date '+%Y-%m-%d %H:%M:%S'; }
boot_id() { cat /proc/sys/kernel/random/boot_id 2>/dev/null; }

log() {
    mkdir -p "$STATE_DIR" 2>/dev/null || return 0
    echo "$(now) $*" >> "$LOG"
    if [ "$(wc -l < "$LOG")" -gt 400 ]; then
        tail -n 300 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
    fi
}

# apply, ota-clean and lift may be started at once by several boot hooks or the WebUI.
# The lock records its owner; a lock left by a dead process or a previous boot is taken over.
lock() {
    n=0
    while :; do
        mkdir -p "$STATE_DIR" 2>/dev/null
        if mkdir "$LOCK" 2>/dev/null; then
            echo "$$ $(boot_id)" > "$LOCK/owner"
            break
        fi
        owner=$(cat "$LOCK/owner" 2>/dev/null)
        owner_pid=${owner%% *}
        owner_boot=${owner#* }
        if [ -n "$owner_pid" ] && { [ "$owner_boot" != "$(boot_id)" ] || ! kill -0 "$owner_pid" 2>/dev/null; }; then
            rm -rf "$LOCK"
            continue
        fi
        n=$((n + 1))
        if [ "$n" -ge 300 ]; then
            rm -rf "$LOCK" # held for over a minute: assume it is stuck
            n=0
            continue
        fi
        sleep 0.2
    done
    trap 'rm -rf "$LOCK"' EXIT
    trap 'exit 1' HUP INT TERM
}

updater_uid() {
    for d in /data/user_de/0/$PKG /data/data/$PKG; do
        if [ -d "$d" ]; then
            stat -c %u "$d" 2>/dev/null
            return
        fi
    done
    pm list packages -U "$PKG" 2>/dev/null | sed -n "s/^package:$PKG uid:\([0-9]*\).*/\1/p" | head -n 1
}

valid_uid() {
    case "$1" in '' | *[!0-9]*) return 1 ;; esac
    [ "$1" -ge 10000 ]
}

fw_has() { "$1" -w -C OUTPUT -m owner --uid-owner "$2" -j REJECT 2>/dev/null; }
fw_add() { fw_has "$1" "$2" || "$1" -w -I OUTPUT 1 -m owner --uid-owner "$2" -j REJECT 2>/dev/null; }

fw_del() {
    n=0
    while fw_has "$1" "$2" && [ "$n" -lt 10 ]; do
        "$1" -w -D OUTPUT -m owner --uid-owner "$2" -j REJECT 2>/dev/null || break
        n=$((n + 1))
    done
    ! fw_has "$1" "$2"
}

fw_pkts() {
    "$1" -w -L OUTPUT -v -n -x 2>/dev/null |
        awk -v u="owner UID match $2" '$3 == "REJECT" && ($0 " ") ~ (u " ") { s += $1 } END { print s + 0 }'
}

# Property names and values are plain text inside the binary persistent_properties file.
on_disk() { [ -f "$PERSIST_FILE" ] && grep -a -q -F "$1" "$PERSIST_FILE"; }

override_on() {
    [ "$(getprop $PROP_DEBUG)" = true ] && [ "$(getprop $PROP_ADDR)" = "$DEAD_ADDR" ]
}

# Prints "<STATUS> <progress>", or nothing if update_engine did not answer within 2 s.
# --follow prints the current status right away and then waits for changes, so read the first line and stop it.
ue_status() {
    mkdir -p "$STATE_DIR" 2>/dev/null
    out=$STATE_DIR/.ue.$$
    update_engine_client --follow > "$out" 2>&1 &
    client=$!
    n=0
    while [ "$n" -lt 20 ] && ! grep -q onStatusUpdate "$out" 2>/dev/null; do
        sleep 0.1
        n=$((n + 1))
    done
    kill "$client" 2>/dev/null
    wait "$client" 2>/dev/null
    sed -n 's/.*onStatusUpdate(\([A-Z_]*\) ([0-9]*), *\([0-9.eE+-]*\)).*/\1 \2/p' "$out" | head -n 1
    rm -f "$out"
}

updater_version() {
    dumpsys package $PKG 2>/dev/null | sed -n 's/^ *versionName=//p' | head -n 1
}

root_impl() {
    if [ -x /data/adb/ksud ]; then
        /data/adb/ksud -V 2>/dev/null | head -n 1
    elif [ -x /data/adb/apd ]; then
        echo "APatch $(/data/adb/apd -V 2>/dev/null | head -n 1)"
    elif command -v magisk >/dev/null 2>&1; then
        echo "Magisk $(magisk -v 2>/dev/null)"
    else
        echo unknown
    fi
}

resetprop_bin() {
    for r in /data/adb/ksu/bin/resetprop /data/adb/ap/bin/resetprop; do
        [ -x "$r" ] && { echo "$r"; return; }
    done
    command -v resetprop 2>/dev/null
}

hook_text() {
    cat <<HOOK_EOF
#!/system/bin/sh
# ZeroXWare OTA Guard: late-load.d runs each time temporary root is restored; re-apply the updater block.
M=/data/adb/modules/$MODID
[ -f "\$M/bin/guard.sh" ] || exit 0
[ ! -e "\$M/disable" ] && [ ! -e "\$M/remove" ] || exit 0
MODDIR=\$M /system/bin/sh "\$M/bin/guard.sh" apply late-load.d >/dev/null 2>&1
exit 0
HOOK_EOF
}

ensure_hook() {
    # Temporary-root setups run /data/adb/late-load.d/* when root comes back. Not every one of them runs a
    # module's own late-load.sh, so the module keeps a small script there as well. During install the module
    # still sits in modules_update; the hook does nothing until it lands in modules.
    case "$MODDIR" in
        "/data/adb/modules/$MODID" | "/data/adb/modules_update/$MODID") ;;
        *) return 0 ;;
    esac
    [ -d "${HOOK%/*}" ] || return 0
    if [ "$(cat "$HOOK" 2>/dev/null)" != "$(hook_text)" ]; then
        hook_text > "$HOOK.tmp" && chmod 700 "$HOOK.tmp" && mv "$HOOK.tmp" "$HOOK" && log "late-load.d hook written"
    fi
    [ -x "$HOOK" ]
}

ota_files() {
    for d in $OTA_DIRS; do
        [ -d "$d" ] && find "$d" -type f 2>/dev/null
    done
}

describe() {
    prop=$MODDIR/module.prop
    [ -f "$prop" ] || return 0
    if override_on; then srv='✅'; else srv='❌'; fi
    uid=$(updater_uid)
    if valid_uid "$uid" && fw_has iptables "$uid" && fw_has ip6tables "$uid"; then net='✅'; else net='❌'; fi
    count=$(ota_files | wc -l)
    if [ "$count" -eq 0 ]; then ota='empty'; else ota="⚠ $count file(s)"; fi
    last=$(sed -n 's/^time=//p' "$STATE" 2>/dev/null)
    text="Server override: $srv | Updater network blocked: $net | OTA folder: $ota | Applied: ${last:-never}"
    awk -v t="$text" '/^description=/ { print "description=" t; next } { print }' "$prop" > "$prop.tmp" &&
        mv "$prop.tmp" "$prop"
}

apply() {
    lock
    reason=${1:-manual}
    errs=
    uid=$(updater_uid)
    valid_uid "$uid" || errs="$errs no-updater"
    [ "$(getprop $PROP_DEBUG)" = true ] || setprop $PROP_DEBUG true
    [ "$(getprop $PROP_ADDR)" = "$DEAD_ADDR" ] || setprop $PROP_ADDR "$DEAD_ADDR"
    [ "$(getprop $PROP_DEBUG)" = true ] || errs="$errs $PROP_DEBUG"
    [ "$(getprop $PROP_ADDR)" = "$DEAD_ADDR" ] || errs="$errs $PROP_ADDR"
    if valid_uid "$uid"; then
        for t in iptables ip6tables; do
            fw_add "$t" "$uid"
            fw_has "$t" "$uid" || errs="$errs $t"
        done
    fi
    ensure_hook || errs="$errs late-load.d"
    errs=${errs# }
    if [ -z "$errs" ]; then result=ok; else result=fail; fi
    {
        echo "time=$(now)"
        echo "epoch=$(date +%s)"
        echo "boot=$(boot_id)"
        echo "reason=$reason"
        echo "uid=$uid"
        echo "result=$result"
        echo "errors=$errs"
    } > "$STATE.tmp" && mv "$STATE.tmp" "$STATE"
    log "apply($reason): $result${errs:+ ($errs)}"
    describe
    [ "$result" = ok ]
}

status() {
    mkdir -p "$STATE_DIR"
    ue_tmp=$STATE_DIR/.ues.$$
    ue_status > "$ue_tmp" &
    ue_pid=$!

    echo "v=1"
    echo "time=$(now)"
    echo "boot=$(boot_id)"
    echo "uptime=$(cut -d' ' -f1 /proc/uptime | cut -d. -f1)"
    echo "root_uid=$(id -u)"
    echo "root_ctx=$(tr -d '\0' < /proc/self/attr/current 2>/dev/null)"
    echo "root_impl=$(root_impl)"
    echo "selinux=$(getenforce 2>/dev/null)"
    [ -d /data/adb/late-load.d ] && echo "late_load_d=1" || echo "late_load_d=0"
    echo "fw_version=$(getprop ro.vivo.product.version)"
    echo "slot=$(getprop ro.boot.slot_suffix)"

    uid=$(updater_uid)
    echo "upd_uid=$uid"
    echo "upd_version=$(updater_version)"
    echo "upd_checked=$CHECKED_UPDATER"
    echo "upd_pids=$(pidof $PKG $PKG:remote 2>/dev/null)"
    if pm list packages -d 2>/dev/null | grep -q -x "package:$PKG"; then echo "upd_disabled=1"; else echo "upd_disabled=0"; fi

    echo "prop_debug=$(getprop $PROP_DEBUG)"
    echo "prop_addr=$(getprop $PROP_ADDR)"
    on_disk "$PROP_DEBUG" && echo "prop_debug_disk=1" || echo "prop_debug_disk=0"
    on_disk "$PROP_ADDR" && on_disk "$DEAD_ADDR" && echo "prop_addr_disk=1" || echo "prop_addr_disk=0"
    override_on && echo "override=1" || echo "override=0"

    if valid_uid "$uid"; then
        fw_has iptables "$uid" && echo "fw4=1" || echo "fw4=0"
        fw_has ip6tables "$uid" && echo "fw6=1" || echo "fw6=0"
        echo "fw4_pkts=$(fw_pkts iptables "$uid")"
        echo "fw6_pkts=$(fw_pkts ip6tables "$uid")"
    else
        echo "fw4=0"
        echo "fw6=0"
    fi

    echo "auto_dl=$(settings get global vivo_update_auto_download 2>/dev/null)"
    echo "smart_install=$(settings get global vivo_update_intelligent_installation 2>/dev/null)"

    if [ -f "$STATE" ]; then
        sed 's/^/last_/' "$STATE"
        [ "$(sed -n 's/^boot=//p' "$STATE")" = "$(boot_id)" ] && echo "applied_this_boot=1" || echo "applied_this_boot=0"
    else
        echo "applied_this_boot=0"
    fi
    [ -f "$MODDIR/late-load.sh" ] && echo "hook_late_load=1" || echo "hook_late_load=0"
    [ -x "$HOOK" ] && echo "hook_shim=1" || echo "hook_shim=0"
    echo "module_dir=$MODDIR"
    echo "module_version=$(sed -n 's/^version=//p' "$MODDIR/module.prop" 2>/dev/null)"

    count=0
    bytes=0
    ota_files > "$STATE_DIR/.ota.$$"
    while IFS= read -r f; do
        size=$(stat -c %s "$f" 2>/dev/null)
        echo "ota_file=$f|${size:-0}|$(stat -c %Y "$f" 2>/dev/null)"
        count=$((count + 1))
        bytes=$((bytes + ${size:-0}))
    done < "$STATE_DIR/.ota.$$"
    rm -f "$STATE_DIR/.ota.$$"
    echo "ota_count=$count"
    echo "ota_bytes=$bytes"

    wait "$ue_pid" 2>/dev/null
    ue=$(cat "$ue_tmp" 2>/dev/null)
    rm -f "$ue_tmp"
    echo "ue_status=${ue%% *}"
    echo "ue_progress=${ue#* }"

    [ ! -f "$LOG" ] || tail -n 40 "$LOG" | sed 's/^/log=/'
    return 0
}

summary() {
    mkdir -p "$STATE_DIR"
    tmp=$STATE_DIR/.summary.$$
    status > "$tmp" 2>/dev/null
    get() { sed -n "s/^$1=//p" "$tmp" | head -n 1; }
    yn() { if [ "$1" = 1 ]; then echo yes; else echo NO; fi; }
    onoff() {
        case "$1" in
            '' | null) echo default ;;
            0 | -*) echo off ;;
            *) echo on ;;
        esac
    }
    echo "OTA Guard $(get module_version) - firmware $(get fw_version), slot $(get slot)"
    echo "Root: uid $(get root_uid), $(get root_impl), SELinux $(get selinux)"
    echo "Server override (debug + 127.0.0.1): $(yn "$(get override)"); on disk: debug $(yn "$(get prop_debug_disk)"), address $(yn "$(get prop_addr_disk)")"
    p4=$(get fw4_pkts)
    p6=$(get fw6_pkts)
    echo "Updater network blocked: IPv4 $(yn "$(get fw4)"), IPv6 $(yn "$(get fw6)"); packets rejected: ${p4:-?}/${p6:-?}"
    if [ -n "$(get last_time)" ]; then
        errors=$(get last_errors)
        echo "Last apply: $(get last_time) ($(get last_reason)), result $(get last_result)${errors:+ - $errors}; this boot: $(yn "$(get applied_this_boot)")"
    else
        echo "Last apply: never"
    fi
    echo "Restore hooks: late-load.d $(yn "$(get hook_shim)"), module late-load.sh $(yn "$(get hook_late_load)")"
    echo "Updater: $(get upd_version) (override verified on $(get upd_checked)), auto download $(onoff "$(get auto_dl)"), smart install $(onoff "$(get smart_install)")"
    echo "update_engine: $(get ue_status)"
    echo "OTA folder: $(get ota_count) file(s), $(get ota_bytes) bytes"
    rm -f "$tmp"
}

ota_clean() {
    lock
    ue=$(ue_status)
    case "${ue%% *}" in
        UPDATE_STATUS_IDLE) ;;
        '')
            echo "update_engine did not answer, so the files were left alone."
            return 2
            ;;
        *)
            echo "update_engine is busy (${ue%% *}). Stop the installation first."
            return 2
            ;;
    esac
    before=$(ota_files | wc -l)
    for d in $OTA_DIRS; do
        [ -d "$d" ] && find "$d" -type f -delete >/dev/null 2>&1
    done
    left=$(ota_files | wc -l)
    log "ota-clean: deleted $((before - left)), left $left"
    describe
    echo "Deleted $((before - left)) file(s), $left left."
    [ "$left" -eq 0 ]
}

ue_stop() {
    lock
    ue=$(ue_status)
    case "${ue%% *}" in
        UPDATE_STATUS_IDLE)
            echo "update_engine is idle, nothing to stop."
            return 0
            ;;
        UPDATE_STATUS_UPDATED_NEED_REBOOT)
            update_engine_client --reset_status 2>&1 | tail -n 3
            ;;
        UPDATE_STATUS_CHECKING_FOR_UPDATE | UPDATE_STATUS_UPDATE_AVAILABLE | UPDATE_STATUS_DOWNLOADING | UPDATE_STATUS_VERIFYING | UPDATE_STATUS_FINALIZING)
            update_engine_client --cancel 2>&1 | tail -n 3
            ;;
        '')
            echo "update_engine did not answer."
            return 2
            ;;
        *)
            echo "Not touching update_engine in state ${ue%% *}."
            return 2
            ;;
    esac
    n=0
    while :; do
        sleep 0.5
        after=$(ue_status)
        [ "${after%% *}" != UPDATE_STATUS_IDLE ] || break
        n=$((n + 1))
        [ "$n" -lt 8 ] || break
    done
    a=${after%% *}
    log "ue-stop: ${ue%% *} -> ${a:-no answer}"
    echo "update_engine: ${ue%% *} -> ${a:-no answer}"
    [ "${after%% *}" = UPDATE_STATUS_IDLE ]
}

lift() {
    case "$1" in
        --dry-run) dry=1 ;;
        --yes) dry=0 ;;
        *)
            echo "Refusing to lift without --yes. Use --dry-run to see the plan." >&2
            return 64
            ;;
    esac
    [ "$dry" = 1 ] || lock
    step() {
        if [ "$dry" = 1 ]; then
            echo "• $*"
        else
            echo "> $*"
            "$@" 2>&1
        fi
    }

    # 1. The blocks themselves.
    uid=$(updater_uid)
    old_uid=$(sed -n 's/^uid=//p' "$STATE" 2>/dev/null)
    uids=$uid
    [ "$old_uid" = "$uid" ] || uids="$uids $old_uid"
    for u in $uids; do
        valid_uid "$u" || continue
        for t in iptables ip6tables; do
            fw_has "$t" "$u" || continue
            if [ "$dry" = 1 ]; then
                echo "• $t: remove REJECT for uid $u"
            else
                fw_del "$t" "$u" && echo "> $t: REJECT for uid $u removed"
            fi
        done
    done
    rp=$(resetprop_bin)
    for p in $PROP_ADDR $PROP_DEBUG; do
        [ -n "$(getprop $p)" ] || on_disk "$p" || continue
        if [ -n "$rp" ]; then step "$rp" -p -d "$p"; else step setprop "$p" ""; fi
    done

    # 2. Check them, in memory and on disk, before the module that could retry is gone.
    if [ "$dry" = 0 ]; then
        failed=
        for u in $uids; do
            valid_uid "$u" || continue
            fw_has iptables "$u" && failed="$failed iptables"
            fw_has ip6tables "$u" && failed="$failed ip6tables"
        done
        [ "$(getprop $PROP_DEBUG)" != true ] || failed="$failed $PROP_DEBUG"
        [ "$(getprop $PROP_ADDR)" != "$DEAD_ADDR" ] || failed="$failed $PROP_ADDR"
        if [ -n "$rp" ]; then
            on_disk "$PROP_DEBUG" && failed="$failed $PROP_DEBUG(disk)"
            on_disk "$PROP_ADDR" && failed="$failed $PROP_ADDR(disk)"
        else
            on_disk "$DEAD_ADDR" && failed="$failed $PROP_ADDR(disk)"
        fi
        if [ -n "$failed" ]; then
            log "lift: failed:$failed"
            echo "Still in place:$failed. The module was kept so you can try again."
            return 1
        fi
    fi

    # 3. The module, its boot hook and its state.
    [ -f "$HOOK" ] && step rm -f "$HOOK"
    [ -d "/data/adb/modules_update/$MODID" ] && step rm -rf "/data/adb/modules_update/$MODID"
    [ -d "/data/adb/modules/$MODID" ] && step rm -rf "/data/adb/modules/$MODID"
    [ -d "$STATE_DIR" ] && step rm -rf "$STATE_DIR"
    [ "$dry" = 1 ] && return 0
    if [ -d "/data/adb/modules/$MODID" ]; then
        echo "The blocks are lifted, but the module folder could not be removed."
        return 1
    fi
    echo "Done: the updater can reach its servers again."
}

case "$1" in
    status) status ;;
    summary) summary ;;
    apply) apply "$2" ;;
    ota-clean) ota_clean ;;
    ue-stop) ue_stop ;;
    lift) lift "$2" ;;
    *)
        echo "usage: guard.sh status | summary | apply [reason] | ota-clean | ue-stop | lift --dry-run | lift --yes" >&2
        exit 64
        ;;
esac
