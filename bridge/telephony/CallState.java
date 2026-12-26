/** Signal-only state model. OFFHOOK never implies an answered call. */
final class CallState {
    static final long PENDING_DIAL_TTL_MS = 15_000L;

    int coarse, ringing = -1, foreground = -1, background = -1;
    int disconnectCause = -1, preciseDisconnectCause = -1;
    int subscriptionId = -1;
    boolean precise, observed;
    String number = "";
    long at = System.currentTimeMillis();

    // Short-lived outgoing dial metadata armed by API dial(); never applied to incoming/ringing calls.
    String pendingDialNumber = "";
    int pendingDialSubId = -1;
    long pendingDialAt = 0L;

    static String phase(int value) {
        switch (value) {
            case 0: return "idle";
            case 1: return "active";
            case 2: return "holding";
            case 3: return "dialing";
            case 4: return "alerting";
            case 5: return "incoming";
            case 6: return "waiting";
            case 7: return "disconnected";
            case 8: return "disconnecting";
            default: return "unknown";
        }
    }

    static String normalizeNumber(String raw) {
        if (raw == null) return "";
        String clean = raw.trim();
        // Android CallLog/telephony sometimes emits "-1"/"-2"/"-3" sentinel values for unknown/restricted caller ID.
        if (clean.isEmpty() || clean.startsWith("-")) return "";
        return clean;
    }

    static boolean isLivePhase(int state) {
        return state > 0 && state != 7;
    }

    String phase() {
        if (!observed) return "unknown";
        if (ringing == 5 || ringing == 6) return phase(ringing);
        if (foreground > 0) return phase(foreground);
        if (background > 0) return phase(background);
        return foreground == 0 ? "idle" : "unknown";
    }

    boolean isPreciseLive() {
        return isLivePhase(ringing) || isLivePhase(foreground) || isLivePhase(background);
    }

    boolean isLive() {
        if (observed && !phase().equals("unknown")) return isPreciseLive();
        return coarse != 0;
    }

    boolean active() { return precise && observed && foreground == 1; }

    void armPendingDial(String dialNumber, int subId, long now) {
        String clean = normalizeNumber(dialNumber);
        if (clean.isEmpty()) {
            clearPendingDial();
            return;
        }
        pendingDialNumber = clean;
        pendingDialSubId = subId > 0 ? subId : -1;
        pendingDialAt = now;
    }

    void clearPendingDial() {
        pendingDialNumber = "";
        pendingDialSubId = -1;
        pendingDialAt = 0L;
    }

    private void consumePendingDial(long now) {
        if (pendingDialNumber.isEmpty()) return;
        if (now - pendingDialAt > PENDING_DIAL_TTL_MS || now < pendingDialAt - 5_000L) {
            clearPendingDial();
            return;
        }
        if (number.isEmpty()) number = pendingDialNumber;
        if (subscriptionId <= 0 && pendingDialSubId > 0) subscriptionId = pendingDialSubId;
        clearPendingDial();
    }

    void coarse(int value, String incoming) {
        coarse(value, incoming, System.currentTimeMillis());
    }

    void coarse(int value, String incoming, long now) {
        boolean wasLive = isLive();
        int prevCoarse = coarse;
        coarse = value;
        String clean = normalizeNumber(incoming);
        if (value == 0) {
            // Never accept incomingNumber on IDLE: Android/ROMs frequently replay the ended call's number.
            if (!observed || !isPreciseLive()) {
                number = "";
                if (!observed || (ringing <= 0 && foreground <= 0 && background <= 0)) {
                    subscriptionId = -1;
                }
            }
        } else if (value == 1) {
            // Incoming/ringing calls must never inherit a pending API dial number.
            clearPendingDial();
            if (!clean.isEmpty()) {
                number = clean;
            } else if (!wasLive && prevCoarse == 0) {
                number = "";
            }
        } else {
            if (!clean.isEmpty()) {
                number = clean;
            } else if (!wasLive && prevCoarse == 0) {
                consumePendingDial(now);
            }
        }
        at = now;
    }

    /** Multi-SIM safe coarse callback; returns false when ignored as idle noise from another SIM. */
    boolean coarseForSub(int listenSubId, int value, String incoming, long now) {
        if (value == 0 && listenSubId > 0 && subscriptionId > 0 && subscriptionId != listenSubId && isLive()) {
            return false;
        }
        if (value != 0 && listenSubId > 0) {
            if (subscriptionId <= 0 || subscriptionId == listenSubId || !isLive()) {
                subscriptionId = listenSubId;
            }
        }
        coarse(value, incoming, now);
        return true;
    }

    /** High-priority ACTION_PHONE_STATE_CHANGED supplement; returns true if state/number changed. */
    boolean phoneStateBroadcast(String state, String incoming, int subId, long now) {
        boolean isRinging = "RINGING".equals(state);
        boolean isOffhook = "OFFHOOK".equals(state);
        if (!isRinging && !isOffhook) return false;
        String clean = normalizeNumber(incoming);
        if (clean.isEmpty()) return false;
        if (subId > 0 && subscriptionId > 0 && subscriptionId != subId && isLive()) {
            return false;
        }
        if (isOffhook && !isLive() && coarse == 0) {
            return false;
        }
        if (isRinging) {
            clearPendingDial();
            if (coarse == 0) coarse = 1;
        }
        boolean changed = false;
        if (subId > 0 && (subscriptionId <= 0 || (!isLive() && isRinging))) {
            if (subscriptionId != subId) {
                subscriptionId = subId;
                changed = true;
            }
        }
        if (number.isEmpty() || (isRinging && !clean.equals(number))) {
            number = clean;
            changed = true;
        }
        if (changed) at = now;
        return changed;
    }

    void precise(int[] values) {
        precise(values, System.currentTimeMillis());
    }

    void precise(int[] values, long now) {
        boolean wasPreciseLive = isPreciseLive();
        boolean hadAnyCallState = foreground > 0 || ringing > 0 || background > 0;
        ringing = values[0];
        foreground = values[1];
        background = values[2];
        observed = true;
        boolean nowLive = isPreciseLive();
        boolean nowRinging = (ringing == 5 || ringing == 6);

        if (!hadAnyCallState && (ringing > 0 || foreground > 0 || background > 0)) {
            disconnectCause = -1;
            preciseDisconnectCause = -1;
        }
        if (values[3] >= 0) disconnectCause = values[3];
        if (values[4] >= 0) preciseDisconnectCause = values[4];

        if (!nowLive) {
            if (wasPreciseLive || coarse == 0) {
                number = "";
            }
            if (ringing <= 0 && foreground <= 0 && background <= 0 && coarse == 0) {
                subscriptionId = -1;
            }
        } else if (nowRinging) {
            clearPendingDial();
        } else if (!wasPreciseLive) {
            consumePendingDial(now);
        }
        at = now;
    }

    /** Multi-SIM safe precise callback; returns false when ignored as idle noise from another SIM. */
    boolean preciseForSub(int listenSubId, int[] values, long now) {
        boolean subLive = isLivePhase(values[0]) || isLivePhase(values[1]) || isLivePhase(values[2]);
        boolean hasAnyState = values[0] > 0 || values[1] > 0 || values[2] > 0;
        if (!hasAnyState && subscriptionId > 0 && subscriptionId != listenSubId && isLive()) {
            return false;
        }
        if (subLive || subscriptionId <= 0 || subscriptionId == listenSubId || !isLive()) {
            if (listenSubId > 0) subscriptionId = listenSubId;
        }
        precise(values, now);
        return true;
    }
}
