#!/system/bin/sh
# Regular (non-late-load) root: apply once the system has booted. Idempotent with late-load.sh.
MODDIR=${0%/*}
(
    n=0
    until [ "$(getprop sys.boot_completed)" = 1 ] || [ "$n" -ge 150 ]; do
        sleep 2
        n=$((n + 1))
    done
    MODDIR=$MODDIR /system/bin/sh "$MODDIR/bin/guard.sh" apply service >/dev/null 2>&1
) </dev/null >/dev/null 2>&1 &
exit 0
