#!/system/bin/sh
# Removing the module from the manager list deliberately keeps the blocks: the server override stays in
# /data/property and keeps working. Only the WebUI button (guard.sh lift --yes) lifts them.
echo "$(date '+%Y-%m-%d %H:%M:%S') module removed by the manager; blocks kept" \
    >> /data/adb/zeroxware_ota_guard/guard.log 2>/dev/null
exit 0
