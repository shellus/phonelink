#!/system/bin/sh
# Lifecycle only; no business parameters. Instrumentation runs in a zygote child.
dumpsys deviceidle whitelist +app.phonelink.host && appops set app.phonelink.host RUN_ANY_IN_BACKGROUND allow && (content call --uri content://app.phonelink.host.bridge --method status | grep -q activated=true || (am startservice -n app.phonelink.host/.PrivilegeAnchor && nohup am instrument --no-restart -w app.phonelink.host/.HostInstrumentation </dev/null >>/data/local/tmp/phonelink-host.log 2>&1 &))
