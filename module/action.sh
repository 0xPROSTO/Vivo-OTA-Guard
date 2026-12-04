#!/system/bin/sh
# Manager "Action" button: re-apply the blocks and print the state.
MODDIR=${0%/*}
MODDIR=$MODDIR /system/bin/sh "$MODDIR/bin/guard.sh" apply action >/dev/null 2>&1
MODDIR=$MODDIR /system/bin/sh "$MODDIR/bin/guard.sh" summary
