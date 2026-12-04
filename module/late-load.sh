#!/system/bin/sh
# Temporary-root setups run this stage each time root is restored after a reboot. Must stay quick and never fail.
MODDIR=${0%/*}
for flag in disable remove; do
    [ ! -e "$MODDIR/$flag" ] || exit 0
done
MODDIR=$MODDIR /system/bin/sh "$MODDIR/bin/guard.sh" apply late-load >/dev/null 2>&1
exit 0
