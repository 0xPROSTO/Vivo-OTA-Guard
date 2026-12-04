#!/system/bin/sh
# Installer. Nothing is mounted over partitions: skip_mount, no system/ and no system.prop.

if [ "$BOOTMODE" != true ]; then
    abort "! Install from a root manager (KernelSU / Magisk / APatch), not from recovery"
fi
if [ ! -d /data/user_de/0/com.bbk.updater ] && ! pm list packages com.bbk.updater 2>/dev/null | grep -q -x package:com.bbk.updater; then
    abort "! vivo system updater (com.bbk.updater) not found: this module is for vivo phones only"
fi

rm -rf "$MODPATH/system" "$MODPATH/system.prop"
touch "$MODPATH/skip_mount"
set_perm_recursive "$MODPATH" 0 0 0755 0644
for f in bin/guard.sh late-load.sh service.sh action.sh uninstall.sh; do
    [ -f "$MODPATH/$f" ] && set_perm "$MODPATH/$f" 0 0 0755
done

ui_print "- ZeroXWare OTA Guard"
ui_print "- Firmware: $(getprop ro.vivo.product.version)"
if MODDIR="$MODPATH" /system/bin/sh "$MODPATH/bin/guard.sh" apply install >/dev/null 2>&1; then
    applied=1
else
    applied=0
fi
MODDIR="$MODPATH" /system/bin/sh "$MODPATH/bin/guard.sh" summary 2>/dev/null | while IFS= read -r line; do
    ui_print "  $line"
done
if [ "$applied" = 1 ]; then
    ui_print "- Protection is on. The server override survives reboots even without root;"
    ui_print "  the network block comes back whenever root does."
else
    ui_print "! Some blocks failed (see above). Open the WebUI and tap Apply again."
fi
ui_print "- Protection can only be lifted from the module's WebUI."
ui_print "- Lift it before removing root for good: without root the server override cannot be undone."
