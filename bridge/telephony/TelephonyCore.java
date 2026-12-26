import android.app.PendingIntent;
import android.content.*;
import android.database.Cursor;
import android.net.Uri;
import android.os.*;
import android.provider.Telephony;
import android.telecom.PhoneAccountHandle;
import android.telecom.TelecomManager;
import android.telephony.*;
import org.json.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import java.util.concurrent.*;

/** Shell-only domain core; transport is supplied by the host APK over Binder. */
public final class TelephonyCore {
    public interface Events { void event(JSONObject value); void pcm(byte[] value); }
    volatile Events events;
    public interface AttemptJournal { boolean mark(String id) throws Exception; }
    final AttemptJournal journal;
    final ShellPlatform platform;
    final Handler main = new Handler(Looper.getMainLooper());
    final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor();
    final List<Object> receivers = new ArrayList<>();
    final Map<Integer, Object> preciseListeners = new ConcurrentHashMap<>();
    final Map<Integer, CoarseListenerEntry> coarseListeners = new ConcurrentHashMap<>();
    final TelephonyManager phone;
    final TelecomManager telecom;
    final SubscriptionManager subscriptionManager;
    volatile JSONObject call;
    final CallState signals = new CallState();
    final Object audioLock = new Object();
    boolean audioHadCall;
    boolean callWasLive;
    static final class CoarseListenerEntry {
        final TelephonyManager tm;
        @SuppressWarnings("deprecation")
        final PhoneStateListener listener;
        @SuppressWarnings("deprecation")
        CoarseListenerEntry(TelephonyManager tm, PhoneStateListener listener) {
            this.tm = tm;
            this.listener = listener;
        }
    }
    static final String ACTION_OPPO_SPEECH_SMS_RECEIVED = "android.provider.OppoSpeechAssist.SMS_RECEIVED";
    static final int SMS_RECENT_WINDOW = 30;
    static final int SMS_SEEN_CACHE_MAX = 512;
    static final long SMS_LOOKBACK_WINDOW_MS = 10L * 60L * 1000L;
    static final long BROADCAST_DEDUP_WINDOW_MS = 15_000L;
    static final int BROADCAST_DEDUP_CACHE_MAX = 64;

    volatile JSONObject imsDisconnectCause;
    volatile long lastSms;
    long lastSmsDate;
    final LinkedHashSet<String> seenSmsFingerprints = new LinkedHashSet<>();
    final LinkedHashMap<String, Long> recentBroadcasts = new LinkedHashMap<>();
    final String epoch = UUID.randomUUID().toString();
    final String sentAction = "phone.telephony.SENT." + UUID.randomUUID();
    final String deliveredAction = "phone.telephony.DELIVERED." + UUID.randomUUID();
    long sequence;
    volatile CallAudio audio;

    public TelephonyCore(Events events, AttemptJournal journal) throws Exception {
        this.events = events;
        this.journal = journal;
        platform = new ShellPlatform();
        phone = platform.context.getSystemService(TelephonyManager.class);
        telecom = platform.context.getSystemService(TelecomManager.class);
        subscriptionManager = platform.context.getSystemService(SubscriptionManager.class);
        signals.coarse(currentAggregatedCallState(), "");
        call = callSnapshot();
        seedSmsState();
        IntentFilter incoming = new IntentFilter(Telephony.Sms.Intents.SMS_RECEIVED_ACTION);
        incoming.addAction(ACTION_OPPO_SPEECH_SMS_RECEIVED);
        incoming.setPriority(Integer.MAX_VALUE);
        receivers.add(platform.receive(incoming, (intent, result) -> {
            final Intent receivedIntent = intent != null ? new Intent(intent) : null;
            worker.execute(() -> handleIncomingSmsIntent(receivedIntent));
            worker.schedule(this::pollSms, 500, TimeUnit.MILLISECONDS);
        }));
        IntentFilter phoneStateFilter = new IntentFilter(TelephonyManager.ACTION_PHONE_STATE_CHANGED);
        phoneStateFilter.setPriority(Integer.MAX_VALUE);
        receivers.add(platform.receive(phoneStateFilter, (intent, result) -> {
            final Intent receivedIntent = intent != null ? new Intent(intent) : null;
            main.post(() -> handlePhoneStateIntent(receivedIntent));
        }));
        syncPreciseListeners();
        worker.scheduleWithFixedDelay(this::pollSms, 2, 2, TimeUnit.SECONDS);
        worker.scheduleWithFixedDelay(this::audioDiagnostics, 1, 1, TimeUnit.SECONDS);
    }

    /** Ensure every active subscription has its own precise and coarse call state listeners (multi-SIM safe). */
    synchronized void syncPreciseListeners() {
        Set<Integer> activeIds = new LinkedHashSet<>();
        try {
            List<SubscriptionInfo> active = subscriptionManager.getActiveSubscriptionInfoList();
            if (active != null) {
                for (SubscriptionInfo s : active) {
                    if (s.getSubscriptionId() > 0) activeIds.add(s.getSubscriptionId());
                }
            }
        } catch (Throwable ignored) {}
        int defVoice = SubscriptionManager.getDefaultVoiceSubscriptionId();
        if (activeIds.isEmpty() && defVoice > 0) activeIds.add(defVoice);

        // Remove stale listeners for deactivated subscriptions
        for (Iterator<Map.Entry<Integer, Object>> it = preciseListeners.entrySet().iterator(); it.hasNext(); ) {
            Map.Entry<Integer, Object> entry = it.next();
            if (!activeIds.contains(entry.getKey())) {
                platform.unlistenPreciseForSub(entry.getKey(), entry.getValue());
                it.remove();
            }
        }
        for (Iterator<Map.Entry<Integer, CoarseListenerEntry>> it = coarseListeners.entrySet().iterator(); it.hasNext(); ) {
            Map.Entry<Integer, CoarseListenerEntry> entry = it.next();
            if (!activeIds.contains(entry.getKey())) {
                try {
                    entry.getValue().tm.listen(entry.getValue().listener, PhoneStateListener.LISTEN_NONE);
                } catch (Throwable ignored) {}
                it.remove();
            }
        }

        // Register per-SIM coarse LISTEN_CALL_STATE listeners (caller ID arrives per phoneId/subId)
        for (int subId : activeIds) {
            if (coarseListeners.containsKey(subId)) continue;
            try {
                final int listenSubId = subId;
                TelephonyManager subTm = phone.createForSubscriptionId(listenSubId);
                @SuppressWarnings("deprecation")
                PhoneStateListener listener = new PhoneStateListener(main::post) {
                    @Override public void onCallStateChanged(int value, String number) {
                        boolean shouldPublish;
                        synchronized (signals) {
                            boolean wasLive = signals.isLive();
                            int prevCoarse = signals.coarse;
                            String prevNumber = signals.number;
                            if (!signals.coarseForSub(listenSubId, value, number, System.currentTimeMillis())) {
                                return;
                            }
                            call = callSnapshot();
                            shouldPublish = wasLive
                                || value != TelephonyManager.CALL_STATE_IDLE
                                || prevCoarse != value
                                || !prevNumber.equals(signals.number);
                        }
                        if (shouldPublish) callChanged();
                    }
                };
                subTm.listen(listener, PhoneStateListener.LISTEN_CALL_STATE);
                coarseListeners.put(listenSubId, new CoarseListenerEntry(subTm, listener));
            } catch (Exception error) {
                System.err.println("Coarse call listener unavailable for subId " + subId + ": " + error(error));
            }
        }

        // Register precise call state listeners for any newly active subscription
        for (int subId : activeIds) {
            if (preciseListeners.containsKey(subId)) continue;
            try {
                final int listenSubId = subId;
                Object listener = platform.listenPreciseForSub(listenSubId, values -> {
                    synchronized (this) {
                        synchronized (signals) {
                            boolean wasIdleForIms = signals.foreground <= 0 && signals.ringing <= 0;
                            if (!signals.preciseForSub(listenSubId, values, System.currentTimeMillis())) {
                                return;
                            }
                            if (wasIdleForIms && (values[0] > 0 || values[1] > 0)) {
                                imsDisconnectCause = null;
                            }
                            call = callSnapshot();
                        }
                        emit("call", call);
                    }
                    callChanged(false);
                }, (cause, precise) -> {
                    synchronized (signals) {
                        if (signals.subscriptionId <= 0 || signals.subscriptionId == listenSubId) {
                            signals.subscriptionId = listenSubId;
                            signals.disconnectCause = cause;
                            signals.preciseDisconnectCause = precise;
                            signals.at = System.currentTimeMillis();
                            call = callSnapshot();
                        }
                    }
                    emit("call", call);
                }, reason -> {
                    synchronized (signals) {
                        if (signals.subscriptionId <= 0 || signals.subscriptionId == listenSubId) {
                            signals.subscriptionId = listenSubId;
                            imsDisconnectCause = json("code", reason.getCode(), "extraCode", reason.getExtraCode(), "message", reason.getExtraMessage());
                            call = callSnapshot();
                        }
                    }
                    emit("call", call);
                });
                preciseListeners.put(listenSubId, listener);
                synchronized (signals) {
                    signals.precise = true;
                    call = callSnapshot();
                }
            } catch (Exception error) {
                System.err.println("Precise call signals unavailable for subId " + subId + ": " + error(error));
            }
        }
    }

    int currentAggregatedCallState() {
        int state = TelephonyManager.CALL_STATE_IDLE;
        try {
            List<SubscriptionInfo> active = subscriptionManager.getActiveSubscriptionInfoList();
            if (active != null && !active.isEmpty()) {
                for (SubscriptionInfo s : active) {
                    int subId = s.getSubscriptionId();
                    if (subId <= 0) continue;
                    int subState = phone.createForSubscriptionId(subId).getCallStateForSubscription();
                    if (subState == TelephonyManager.CALL_STATE_RINGING) return TelephonyManager.CALL_STATE_RINGING;
                    if (subState == TelephonyManager.CALL_STATE_OFFHOOK) state = TelephonyManager.CALL_STATE_OFFHOOK;
                }
                return state;
            }
        } catch (Throwable ignored) {}
        @SuppressWarnings("deprecation")
        int fallback = phone.getCallState();
        return fallback;
    }

    void handlePhoneStateIntent(Intent intent) {
        if (intent == null) return;
        String state = intent.getStringExtra(TelephonyManager.EXTRA_STATE);
        @SuppressWarnings("deprecation")
        String incoming = intent.getStringExtra(TelephonyManager.EXTRA_INCOMING_NUMBER);
        int subId = extractSubscriptionId(intent);
        boolean changed;
        synchronized (signals) {
            changed = signals.phoneStateBroadcast(state, incoming, subId, System.currentTimeMillis());
            if (changed) call = callSnapshot();
        }
        if (changed) callChanged();
    }

    JSONArray queryRecentCallLog(int limit) {
        JSONArray fallback = new JSONArray();
        try {
            Bundle query = new Bundle();
            query.putStringArray(ContentResolver.QUERY_ARG_SORT_COLUMNS, new String[]{"date"});
            query.putInt(ContentResolver.QUERY_ARG_SORT_DIRECTION, ContentResolver.QUERY_SORT_DIRECTION_DESCENDING);
            query.putInt(ContentResolver.QUERY_ARG_LIMIT, limit);
            String[] cols = new String[]{"number", "type", "date", "duration", "subscription_id"};
            return platform.queryCallLog(cols, query, cursor -> {
                JSONArray out = new JSONArray();
                while (cursor.moveToNext() && out.length() < limit) {
                    String num = CallState.normalizeNumber(cursor.isNull(0) ? "" : cursor.getString(0));
                    if (num.isEmpty()) continue;
                    int type = cursor.isNull(1) ? 0 : cursor.getInt(1);
                    long date = cursor.isNull(2) ? 0L : cursor.getLong(2);
                    long duration = cursor.isNull(3) ? 0L : cursor.getLong(3);
                    Integer subId = null;
                    if (!cursor.isNull(4)) {
                        String rawSub = cursor.getString(4);
                        if (rawSub != null) {
                            try {
                                int parsed = Integer.parseInt(rawSub.trim());
                                if (parsed > 0) subId = parsed;
                            } catch (NumberFormatException ignored) {}
                        }
                    }
                    out.put(json(
                        "number", num,
                        "type", type,
                        "date", date,
                        "duration", duration,
                        "subscriptionId", subId
                    ));
                }
                return out;
            });
        } catch (Throwable ignored) {
            return fallback;
        }
    }

    void scheduleCallLogRefresh() {
        Runnable emitRecent = () -> {
            try {
                JSONArray entries = queryRecentCallLog(5);
                if (entries.length() > 0) {
                    emit("call_log", json("entries", entries));
                }
            } catch (Throwable ignored) {}
        };
        worker.schedule(emitRecent, 800, TimeUnit.MILLISECONDS);
        worker.schedule(emitRecent, 2000, TimeUnit.MILLISECONDS);
    }

    static JSONObject json(Object... pairs) {
        JSONObject object = new JSONObject();
        try { for (int i = 0; i < pairs.length; i += 2) object.put((String) pairs[i], pairs[i + 1] == null ? JSONObject.NULL : pairs[i + 1]); }
        catch (JSONException e) { throw new IllegalArgumentException(e); }
        return object;
    }

    JSONObject callSnapshot() {
        String phase = signals.phase();
        String coarse = signals.observed && !phase.equals("unknown")
            ? (phase.equals("incoming") || phase.equals("waiting") ? "ringing" : Arrays.asList("idle", "disconnected").contains(phase) ? "idle" : "offhook")
            : (signals.coarse == 0 ? "idle" : signals.coarse == 1 ? "ringing" : "offhook");
        return json(
            "state", coarse,
            "number", signals.number,
            "at", signals.at,
            "subscriptionId", signals.subscriptionId > 0 ? signals.subscriptionId : null,
            "phase", signals.phase(),
            "precise", signals.precise,
            "foreground", CallState.phase(signals.foreground),
            "background", CallState.phase(signals.background),
            "ringing", CallState.phase(signals.ringing),
            "disconnectCause", signals.disconnectCause < 0 ? null : signals.disconnectCause,
            "preciseDisconnectCause", signals.preciseDisconnectCause < 0 ? null : signals.preciseDisconnectCause,
            "imsDisconnectCause", imsDisconnectCause
        );
    }

    void callChanged() { callChanged(true); }
    void callChanged(boolean publish) {
        if (publish) emit("call", call);
        boolean live = !Arrays.asList("idle", "unknown", "disconnected", "disconnecting").contains(call.optString("phase")) || !call.optString("state").equals("idle");
        boolean prepare = false, stop = false, ended = false;
        synchronized (audioLock) {
            if (live && !audioHadCall) { audioHadCall = true; prepare = events != null; }
            if (!live && audioHadCall) { audioHadCall = false; stop = true; }
            if (live) {
                callWasLive = true;
            } else if (callWasLive) {
                callWasLive = false;
                ended = true;
            }
        }
        if (prepare) worker.execute(() -> {
            if (!call.optString("state").equals("idle")) {
                try { prepareAudio(); } catch (Exception error) { emit("media", json("active", false, "error", error(error))); }
            }
        });
        if (stop) stopAudio();
        if (ended) scheduleCallLogRefresh();
    }

    void prepareAudio() throws Exception {
        synchronized (audioLock) {
            if (audio != null && audio.running) return;
            CallAudio stream = new CallAudio(platform.context, this::pcm, reason -> { stopAudio(); emit("media", json("active", false, "error", reason)); }, () -> call.optString("foreground").equals("active"));
            audio = stream;
            try { stream.start(); } catch (Exception error) { stopAudio(); throw error; }
        }
    }

    synchronized void emit(String event, JSONObject data) {
        send(json("v", 1, "t", "event", "event", event, "eventId", epoch + ":" + (++sequence), "data", data));
    }

    synchronized void send(JSONObject message) {
        Events target = events;
        if (target != null) target.event(message);
    }

    long highestSms() throws Exception {
        Bundle query = new Bundle();
        query.putString(ContentResolver.QUERY_ARG_SQL_SORT_ORDER, "_id DESC LIMIT 1");
        return platform.querySms(new String[]{"_id"}, query, cursor -> cursor.moveToFirst() ? cursor.getLong(0) : 0L);
    }

    JSONObject history(JSONObject args) throws Exception {
        Wire.fields(args, "limit", "beforeId", "afterId");
        int limit = (int) Wire.integer(args, "limit", 50, 1, 100);
        long before = Wire.integer(args, "beforeId", Long.MAX_VALUE, 1, Long.MAX_VALUE);
        long after = Wire.integer(args, "afterId", 0, 0, Long.MAX_VALUE);
        if (args.has("beforeId") && args.has("afterId")) throw new IllegalArgumentException("Choose beforeId or afterId");
        Bundle query = new Bundle();
        query.putString(ContentResolver.QUERY_ARG_SQL_SELECTION, "_id < ? AND _id > ?");
        query.putStringArray(ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS, new String[]{Long.toString(before), Long.toString(after)});
        query.putString(ContentResolver.QUERY_ARG_SQL_SORT_ORDER, "_id " + (args.has("afterId") ? "ASC" : "DESC") + " LIMIT " + (limit + 1));
        return platform.querySms(new String[]{"_id", "address", "body", "date", "type", "sub_id"}, query, cursor -> {
            JSONArray rows = new JSONArray();
            long next = 0;
            while (cursor.moveToNext()) {
                if (rows.length() == limit) { next = rows.getJSONObject(rows.length() - 1).getLong("id"); break; }
                rows.put(json("id", cursor.getLong(0), "number", cursor.isNull(1) ? "" : cursor.getString(1), "body", cursor.isNull(2) ? "" : cursor.getString(2), "date", cursor.getLong(3), "type", cursor.getInt(4), "subscriptionId", cursor.getInt(5)));
            }
            return json("messages", rows, "nextId", next);
        });
    }

    static String sha256Hex(String value) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest((value == null ? "" : value).getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(digest.length * 2);
            for (byte b : digest) {
                sb.append(Character.forDigit((b >> 4) & 0xF, 16));
                sb.append(Character.forDigit(b & 0xF, 16));
            }
            return sb.toString();
        } catch (Exception e) {
            return Integer.toHexString(value == null ? 0 : value.hashCode());
        }
    }

    static String smsFingerprint(JSONObject row) {
        long id = row.optLong("id", 0L);
        long date = row.optLong("date", 0L);
        int type = row.optInt("type", 0);
        String number = row.optString("number", "");
        String body = row.optString("body", "");
        return id + "|" + date + "|" + type + "|" + sha256Hex(number + "\0" + body);
    }

    boolean rememberSeenSms(String fingerprint) {
        if (!seenSmsFingerprints.add(fingerprint)) return false;
        while (seenSmsFingerprints.size() > SMS_SEEN_CACHE_MAX) {
            Iterator<String> it = seenSmsFingerprints.iterator();
            if (!it.hasNext()) break;
            it.next();
            it.remove();
        }
        return true;
    }

    void seedSmsState() throws Exception {
        lastSms = highestSms();
        lastSmsDate = System.currentTimeMillis();
        JSONObject recent = history(json("limit", 50));
        JSONArray rows = recent.getJSONArray("messages");
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.getJSONObject(i);
            rememberSeenSms(smsFingerprint(row));
            long rowId = row.optLong("id", 0L);
            if (rowId > lastSms) lastSms = rowId;
            long rowDate = row.optLong("date", 0L);
            if (rowDate > lastSmsDate) lastSmsDate = rowDate;
        }
    }

    static SmsMessage[] extractSmsMessages(Intent intent) {
        if (intent == null) return null;
        try {
            SmsMessage[] messages = Telephony.Sms.Intents.getMessagesFromIntent(intent);
            if (messages != null && messages.length > 0) return messages;
        } catch (Throwable ignored) {}
        Bundle extras = intent.getExtras();
        if (extras == null) return null;
        Object raw = extras.get("pdus");
        if (!(raw instanceof Object[])) return null;
        Object[] pdus = (Object[]) raw;
        if (pdus.length == 0) return null;
        String format = intent.getStringExtra("format");
        List<SmsMessage> parsed = new ArrayList<>(pdus.length);
        for (Object item : pdus) {
            if (!(item instanceof byte[])) continue;
            byte[] pdu = (byte[]) item;
            SmsMessage msg = null;
            if (format != null && !format.isEmpty()) {
                try { msg = SmsMessage.createFromPdu(pdu, format); } catch (Throwable ignored) {}
            }
            if (msg == null) {
                try { msg = SmsMessage.createFromPdu(pdu, "3gpp"); } catch (Throwable ignored) {}
            }
            if (msg == null) {
                try { msg = SmsMessage.createFromPdu(pdu, "3gpp2"); } catch (Throwable ignored) {}
            }
            if (msg != null) parsed.add(msg);
        }
        return parsed.isEmpty() ? null : parsed.toArray(new SmsMessage[0]);
    }

    static Integer readIntExtra(Bundle extras, String key) {
        if (extras == null || !extras.containsKey(key)) return null;
        Object raw = extras.get(key);
        if (raw instanceof Integer) return (Integer) raw;
        if (raw instanceof Long) {
            long v = (Long) raw;
            return (v >= Integer.MIN_VALUE && v <= Integer.MAX_VALUE) ? (int) v : null;
        }
        if (raw instanceof String) {
            try { return Integer.parseInt(((String) raw).trim()); } catch (NumberFormatException ignored) {}
        }
        return null;
    }

    int resolveSubIdBySlot(int slot) {
        if (slot < 0) return -1;
        try {
            List<SubscriptionInfo> active = subscriptionManager.getActiveSubscriptionInfoList();
            if (active != null) {
                for (SubscriptionInfo s : active) {
                    if (s.getSimSlotIndex() == slot && s.getSubscriptionId() > 0) {
                        return s.getSubscriptionId();
                    }
                }
            }
        } catch (Throwable ignored) {}
        return -1;
    }

    int extractSubscriptionId(Intent intent) {
        Bundle extras = intent != null ? intent.getExtras() : null;
        if (extras == null) return -1;
        String[] subKeys = {
            SubscriptionManager.EXTRA_SUBSCRIPTION_INDEX,
            "subscription",
            "sub_id",
            "android.telephony.extra.SUBSCRIPTION_ID"
        };
        for (String key : subKeys) {
            Integer val = readIntExtra(extras, key);
            if (val != null && val > 0) return val;
        }
        String[] slotKeys = {
            SubscriptionManager.EXTRA_SLOT_INDEX,
            "slot",
            "phone"
        };
        for (String key : slotKeys) {
            Integer slot = readIntExtra(extras, key);
            if (slot != null && slot >= 0) {
                int resolved = resolveSubIdBySlot(slot);
                if (resolved > 0) return resolved;
            }
        }
        Integer simId = readIntExtra(extras, "simId");
        if (simId != null && simId >= 0) {
            int resolved = resolveSubIdBySlot(simId);
            if (resolved > 0) return resolved;
            if (simId > 0) {
                try {
                    List<SubscriptionInfo> active = subscriptionManager.getActiveSubscriptionInfoList();
                    if (active != null) {
                        for (SubscriptionInfo s : active) {
                            if (s.getSubscriptionId() == simId) return simId;
                        }
                    }
                } catch (Throwable ignored) {}
            }
        }
        return -1;
    }

    void handleIncomingSmsIntent(Intent intent) {
        try {
            SmsMessage[] parts = extractSmsMessages(intent);
            if (parts == null || parts.length == 0) return;
            String number = "";
            StringBuilder bodyBuilder = new StringBuilder();
            long scts = 0L;
            for (SmsMessage part : parts) {
                if (part == null) continue;
                if (number.isEmpty()) {
                    String addr = part.getDisplayOriginatingAddress();
                    if (addr == null || addr.trim().isEmpty()) addr = part.getOriginatingAddress();
                    if (addr != null) number = addr.trim();
                }
                String text = part.getDisplayMessageBody();
                if (text == null) text = part.getMessageBody();
                if (text != null) bodyBuilder.append(text);
                if (scts <= 0L) {
                    long ts = part.getTimestampMillis();
                    if (ts > 0L) scts = ts;
                }
            }
            String body = bodyBuilder.toString();
            if (number.isEmpty() && body.isEmpty()) return;

            int subId = extractSubscriptionId(intent);
            long receivedAt = System.currentTimeMillis();
            String dedupKey = sha256Hex(number.toLowerCase(Locale.ROOT) + "\0" + subId + "\0" + body);
            for (Iterator<Map.Entry<String, Long>> it = recentBroadcasts.entrySet().iterator(); it.hasNext(); ) {
                Map.Entry<String, Long> entry = it.next();
                if (receivedAt - entry.getValue() > BROADCAST_DEDUP_WINDOW_MS) it.remove();
            }
            Long previousAt = recentBroadcasts.get(dedupKey);
            if (previousAt != null && receivedAt - previousAt <= BROADCAST_DEDUP_WINDOW_MS) {
                return;
            }
            recentBroadcasts.put(dedupKey, receivedAt);
            while (recentBroadcasts.size() > BROADCAST_DEDUP_CACHE_MAX) {
                Iterator<String> it = recentBroadcasts.keySet().iterator();
                if (!it.hasNext()) break;
                it.next();
                it.remove();
            }

            JSONObject payload = json(
                "id", 0,
                "number", number,
                "body", body,
                "date", receivedAt,
                "type", 1,
                "subscriptionId", subId,
                "source", "broadcast"
            );
            if (scts > 0L) payload.put("dateSent", scts);
            emit("sms", payload);
        } catch (Throwable e) {
            emit("error", json("message", "SMS PDU parse: " + error(e)));
        }
    }

    void pollSms() {
        try {
            long previousLastSms = lastSms;
            for (int page = 0; page < 20; page++) {
                JSONObject result = history(json("afterId", lastSms, "limit", 100));
                JSONArray rows = result.getJSONArray("messages");
                for (int i = 0; i < rows.length(); i++) {
                    JSONObject row = rows.getJSONObject(i);
                    long rowId = row.getLong("id");
                    if (rowId > lastSms) lastSms = rowId;
                    long rowDate = row.optLong("date", 0L);
                    if (rowDate > lastSmsDate) lastSmsDate = rowDate;
                    if (rememberSeenSms(smsFingerprint(row)) && row.getInt("type") == 1) {
                        emit("sms", row);
                    }
                }
                if (result.getLong("nextId") == 0) break;
            }

            // Lookback latest descending window to catch reused/smaller _id after deletion and newly visible OTP SMS
            JSONObject recent = history(json("limit", SMS_RECENT_WINDOW));
            JSONArray recentRows = recent.getJSONArray("messages");
            long currentHighest = recentRows.length() > 0 ? recentRows.getJSONObject(0).getLong("id") : 0L;
            if (currentHighest < lastSms) {
                lastSms = currentHighest;
            }
            long minEligibleDate = Math.max(0L, lastSmsDate - SMS_LOOKBACK_WINDOW_MS);
            for (int i = recentRows.length() - 1; i >= 0; i--) {
                JSONObject row = recentRows.getJSONObject(i);
                String fp = smsFingerprint(row);
                if (seenSmsFingerprints.contains(fp)) continue;
                rememberSeenSms(fp);
                long rowId = row.getLong("id");
                long rowDate = row.optLong("date", 0L);
                if (rowDate > lastSmsDate) lastSmsDate = rowDate;
                if (rowId > lastSms) lastSms = rowId;
                if (row.getInt("type") == 1 && (rowId > previousLastSms || rowDate >= minEligibleDate)) {
                    emit("sms", row);
                }
            }
        } catch (Exception e) { emit("error", json("message", error(e))); }
    }

    private Map<Integer, PhoneAccountHandle> mapPhoneAccounts() {
        Map<Integer, PhoneAccountHandle> map = new HashMap<>();
        try {
            List<PhoneAccountHandle> handles = telecom.getCallCapablePhoneAccounts();
            if (handles == null) return map;
            for (PhoneAccountHandle handle : handles) {
                int mapped = -1;
                try { mapped = phone.getSubscriptionId(handle); } catch (Throwable ignored) {}
                if (mapped <= 0 && handle.getComponentName() != null
                    && handle.getComponentName().flattenToShortString().contains("TelephonyConnectionService")) {
                    try { mapped = Integer.parseInt(handle.getId()); } catch (NumberFormatException ignored) {}
                }
                if (mapped > 0) map.put(mapped, handle);
            }
        } catch (Throwable ignored) {}
        return map;
    }

    static String serviceStateName(int state) {
        switch (state) {
            case ServiceState.STATE_IN_SERVICE: return "in_service";
            case ServiceState.STATE_OUT_OF_SERVICE: return "out_of_service";
            case ServiceState.STATE_EMERGENCY_ONLY: return "emergency_only";
            case ServiceState.STATE_POWER_OFF: return "power_off";
            default: return "unknown";
        }
    }

    static String networkTypeName(int type) {
        switch (type) {
            case TelephonyManager.NETWORK_TYPE_NR: return "NR";
            case TelephonyManager.NETWORK_TYPE_LTE: return "LTE";
            case TelephonyManager.NETWORK_TYPE_IWLAN: return "IWLAN";
            case TelephonyManager.NETWORK_TYPE_HSPAP:
            case TelephonyManager.NETWORK_TYPE_HSPA:
            case TelephonyManager.NETWORK_TYPE_UMTS: return "3G";
            case TelephonyManager.NETWORK_TYPE_EDGE:
            case TelephonyManager.NETWORK_TYPE_GPRS:
            case TelephonyManager.NETWORK_TYPE_GSM: return "2G";
            default: return type > 0 ? "NET_" + type : "UNKNOWN";
        }
    }

    JSONArray subscriptions() {
        JSONArray list = new JSONArray();
        List<SubscriptionInfo> activeList = subscriptionManager.getActiveSubscriptionInfoList();
        Set<Integer> activeIds = new HashSet<>();
        if (activeList != null) {
            for (SubscriptionInfo s : activeList) activeIds.add(s.getSubscriptionId());
        }
        Map<Integer, PhoneAccountHandle> accountMap = mapPhoneAccounts();
        List<SubscriptionInfo> all = platform.getAllSubscriptions(subscriptionManager);
        // Collect confirmed stored numbers across all subscriptions to prevent cross-SIM default fallback leak
        Map<Integer, String> storedNumbersBySub = new HashMap<>();
        for (SubscriptionInfo s : all) {
            try {
                @SuppressWarnings("deprecation")
                String n = s.getNumber();
                if (n != null && !n.trim().isEmpty()) storedNumbersBySub.put(s.getSubscriptionId(), n.trim());
            } catch (Throwable ignored) {}
        }
        for (SubscriptionInfo s : all) {
            int subId = s.getSubscriptionId();
            boolean isActive = activeIds.contains(subId) && s.getSimSlotIndex() >= 0;
            String displayName = s.getDisplayName() != null ? s.getDisplayName().toString() : "";
            String carrierName = s.getCarrierName() != null ? s.getCarrierName().toString() : "";
            String iccid = s.getIccId() != null ? s.getIccId().trim() : "";
            Set<String> otherNumbers = new HashSet<>();
            for (Map.Entry<Integer, String> e : storedNumbersBySub.entrySet()) {
                if (e.getKey() != subId) otherNumbers.add(e.getValue());
            }
            String[] numInfo = platform.readPhoneNumber(s, isActive, subscriptionManager, phone, otherNumbers);
            String cellularState = isActive ? "unknown" : "inactive";
            String cellularNetworkType = "UNKNOWN";
            Boolean iwlanRegistered = isActive ? null : false;
            Integer signalLevel = null;
            Integer signalDbm = null;

            if (isActive) {
                TelephonyManager subTm = phone.createForSubscriptionId(subId);
                try {
                    ServiceState ss = subTm.getServiceState();
                    if (ss != null) {
                        cellularState = serviceStateName(ss.getState());
                        boolean foundIwlan = false;
                        int wwanTech = TelephonyManager.NETWORK_TYPE_UNKNOWN;
                        for (NetworkRegistrationInfo nri : ss.getNetworkRegistrationInfoList()) {
                            if (nri.getTransportType() == AccessNetworkConstants.TRANSPORT_TYPE_WLAN && nri.isRegistered()) {
                                foundIwlan = true;
                            }
                            if (nri.getTransportType() == AccessNetworkConstants.TRANSPORT_TYPE_WWAN && nri.isRegistered() && nri.getAccessNetworkTechnology() > 0) {
                                wwanTech = nri.getAccessNetworkTechnology();
                            }
                        }
                        iwlanRegistered = foundIwlan;
                        cellularNetworkType = wwanTech > 0 ? networkTypeName(wwanTech) : (foundIwlan ? "IWLAN" : "UNKNOWN");
                    }
                } catch (Throwable ignored) {}
                try {
                    android.telephony.SignalStrength sig = subTm.getSignalStrength();
                    if (sig != null) {
                        int lvl = sig.getLevel();
                        if (lvl >= 0 && lvl <= 4) signalLevel = lvl;
                        int bestDbm = Integer.MIN_VALUE;
                        for (android.telephony.CellSignalStrength css : sig.getCellSignalStrengths()) {
                            int d = css.getDbm();
                            if (d < 0 && d > -150 && d > bestDbm) bestDbm = d;
                        }
                        if (bestDbm != Integer.MIN_VALUE) signalDbm = bestDbm;
                    }
                } catch (Throwable ignored) {}
            }

            ShellPlatform.ImsStatus ims = platform.queryImsStatus(subId, isActive);
            PhoneAccountHandle handle = isActive ? accountMap.get(subId) : null;

            list.put(json(
                "id", subId,
                "slot", isActive ? s.getSimSlotIndex() : -1,
                "label", !displayName.isEmpty() ? displayName : (!carrierName.isEmpty() ? carrierName : ("SIM " + subId)),
                "active", isActive,
                "iccid", iccid,
                "displayName", displayName,
                "carrierName", carrierName,
                "mcc", s.getMccString() != null ? s.getMccString() : "",
                "mnc", s.getMncString() != null ? s.getMncString() : "",
                "phoneNumber", numInfo[0],
                "phoneNumberSource", numInfo[1],
                "phoneAccountId", handle != null ? handle.getId() : null,
                "cellularState", cellularState,
                "cellularNetworkType", cellularNetworkType,
                "signalLevel", signalLevel,
                "signalDbm", signalDbm,
                "iwlanRegistered", iwlanRegistered,
                "imsRegistered", ims.imsRegistered,
                "imsRegistrationTech", ims.imsRegistrationTech,
                "wifiCallingEnabled", ims.wifiCallingEnabled,
                "wifiCallingRegistered", ims.wifiCallingRegistered
            ));
        }
        return list;
    }

    int requireActiveSubscription(JSONObject args, boolean allowDefault) throws Exception {
        int id;
        if (args.has("subscriptionId")) {
            id = (int) Wire.integer(args, "subscriptionId", -1, 1, Integer.MAX_VALUE);
        } else if (allowDefault) {
            id = SubscriptionManager.getDefaultSmsSubscriptionId();
        } else {
            return -1;
        }
        List<SubscriptionInfo> active = subscriptionManager.getActiveSubscriptionInfoList();
        if (active != null) {
            for (SubscriptionInfo s : active) {
                if (s.getSubscriptionId() == id && s.getSimSlotIndex() >= 0) return id;
            }
        }
        throw new IllegalArgumentException("目标 SIM 订阅（subId=" + id + "）未激活，禁止静默回退到其他卡");
    }

    PhoneAccountHandle resolvePhoneAccountHandle(int subId) throws Exception {
        List<SubscriptionInfo> active = subscriptionManager.getActiveSubscriptionInfoList();
        boolean isActive = false;
        if (active != null) {
            for (SubscriptionInfo s : active) {
                if (s.getSubscriptionId() == subId && s.getSimSlotIndex() >= 0) { isActive = true; break; }
            }
        }
        if (!isActive) {
            throw new IllegalStateException("目标 SIM 订阅（subId=" + subId + "）未激活，禁止回退其他卡拨号");
        }
        PhoneAccountHandle handle = mapPhoneAccounts().get(subId);
        if (handle == null) {
            throw new IllegalStateException("未找到 subId=" + subId + " 对应的 PhoneAccountHandle，禁止静默回退错卡");
        }
        return handle;
    }

    JSONObject validate(String op, JSONObject args) throws Exception {
        if (op.equals("history")) { Wire.fields(args, "limit", "beforeId", "afterId"); return args; }
        if (op.equals("send")) { Wire.fields(args, "number", "body", "subscriptionId"); Wire.number(args); Wire.body(args); requireActiveSubscription(args, true); return args; }
        if (op.equals("dial")) {
            Wire.fields(args, "number", "subscriptionId");
            Wire.number(args);
            if (args.has("subscriptionId")) Wire.integer(args, "subscriptionId", -1, 1, Integer.MAX_VALUE);
            return args;
        }
        if (op.equals("switch_profile")) {
            Wire.fields(args, "targetLabel", "expectedIccid", "slot", "timeoutMs");
            Wire.string(args, "targetLabel");
            String expectedIccid = Wire.string(args, "expectedIccid").trim();
            if (!expectedIccid.matches("[0-9A-Fa-f]{18,22}")) {
                throw new IllegalArgumentException("切卡必须提供合法的目标 expectedIccid（18–22位数字或十六进制字符），禁止无可靠目标切换");
            }
            if (args.has("slot")) Wire.integer(args, "slot", 1, 0, 1);
            if (args.has("timeoutMs")) Wire.integer(args, "timeoutMs", 35000, 5000, 60000);
            return args;
        }
        if (op.equals("media_prepare") || op.equals("media_start")) {
            Wire.fields(args, "mode");
            String mode = args.optString("mode", "human");
            if (!mode.equals("human") && !mode.equals("gpt")) throw new IllegalArgumentException("Invalid media mode");
            return args;
        }
        if (!Arrays.asList("status", "answer", "hangup", "media_stop").contains(op)) throw new IllegalArgumentException("Unknown operation");
        Wire.fields(args);
        return args;
    }

    synchronized void markAttempt(String id) throws Exception {
        if (!journal.mark(id)) throw new IllegalStateException("Already attempted; result unknown, do not retry automatically");
    }

    PendingIntent receipt(String action, String id, int part, int parts) throws Exception {
        return platform.receipt((intent, result) -> {
            int deliveryStatus = -1;
            if (intent != null && intent.hasExtra("pdu")) try {
                SmsMessage report = SmsMessage.createFromPdu(intent.getByteArrayExtra("pdu"), intent.getStringExtra("format"));
                if (report != null) deliveryStatus = report.getStatus();
            } catch (Exception ignored) {}
            emit("sms_status", json("id", id, "part", part, "parts", parts, "resultCode", result,
                "deliveryStatus", deliveryStatus, "phase", action.equals(sentAction) ? "sent" : "delivered"));
        });
    }

    JSONObject execute(String id, String op, JSONObject args) throws Exception {
        validate(op, args);
        if (op.equals("status")) {
            syncPreciseListeners();
            int current = currentAggregatedCallState();
            if (current != signals.coarse) { synchronized (signals) { signals.coarse(current, ""); call = callSnapshot(); } callChanged(); }
            boolean locked = platform.isDeviceLocked();
            return json(
                "call", call,
                "subscriptions", subscriptions(),
                "battery", platform.queryBattery(),
                "recentCallLog", queryRecentCallLog(20),
                "highestSmsId", highestSms(),
                "smsReceiver", true,
                "callListener", true,
                "switchCapability", json(
                    "method", "stk_ui",
                    "available", !locked,
                    "locked", locked,
                    "reason", locked ? "设备已锁屏，需先解锁屏幕后方可执行受保护 STK 界面切卡" : "支持受保护 STK 界面切卡"
                ),
                "media", json("enabled", true, "sampleRate", 16000, "channels", 1, "encoding", "s16le", "downlinkSource", "incall-rec-downlink")
            );
        }
        if (op.equals("history")) return history(args);
        if (op.equals("media_start") || op.equals("media_prepare")) {
            syncPreciseListeners();
            if (!signals.precise) throw new IllegalStateException("Precise call signaling unavailable");
            prepareAudio();
            emit("media", json("active", true));
            return json("accepted", true);
        }
        if (op.equals("media_stop")) { stopAudio(); return json("accepted", true); }
        if (op.equals("switch_profile")) {
            if (!call.getString("state").equals("idle")) throw new IllegalStateException("通话进行中，禁止切换 SIM 配置");
            String targetLabel = args.optString("targetLabel", "").trim();
            String expectedIccid = Wire.string(args, "expectedIccid").trim();
            if (targetLabel.isEmpty()) targetLabel = expectedIccid;
            int slot = (int) Wire.integer(args, "slot", 1, 0, 1);
            long timeoutMs = Wire.integer(args, "timeoutMs", 45000, 5000, 60000);
            long deadline = System.currentTimeMillis() + timeoutMs;

            int currentSlotSubId = -1;
            List<SubscriptionInfo> preActive = subscriptionManager.getActiveSubscriptionInfoList();
            if (preActive != null) {
                for (SubscriptionInfo s : preActive) {
                    if (s.getSimSlotIndex() == slot && s.getSubscriptionId() > 0) {
                        currentSlotSubId = s.getSubscriptionId();
                        break;
                    }
                }
            }

            boolean wasAirplaneOn = platform.isAirplaneModeOn();
            boolean tempDisabledAirplane = false;
            try {
                if (wasAirplaneOn) {
                    platform.setAirplaneMode(false);
                    tempDisabledAirplane = true;
                    Thread.sleep(3000);
                }

                String detail = StkProfileSwitcher.switchProfile(platform, targetLabel, expectedIccid, slot, currentSlotSubId, deadline);
                boolean matched = false;
                int activeSubId = -1;
                String activeIccid = "";
                while (System.currentTimeMillis() < deadline) {
                    Thread.sleep(1000);
                    List<SubscriptionInfo> active = subscriptionManager.getActiveSubscriptionInfoList();
                    if (active != null) {
                        for (SubscriptionInfo s : active) {
                            if (s.getSimSlotIndex() == slot && s.getSubscriptionId() > 0) {
                                String curIccid = s.getIccId() != null ? s.getIccId().trim() : "";
                                activeSubId = s.getSubscriptionId();
                                activeIccid = curIccid;
                                if (expectedIccid.equalsIgnoreCase(curIccid)) {
                                    matched = true;
                                    break;
                                }
                            }
                        }
                    }
                    if (matched) break;
                }
                syncPreciseListeners();
                if (tempDisabledAirplane) {
                    // Delay restoring airplane mode by 2s so the JSON result frame is cleanly flushed over WSS first
                    tempDisabledAirplane = false;
                    worker.schedule(() -> {
                        try { platform.setAirplaneMode(true); } catch (Throwable ignored) {}
                    }, 2, TimeUnit.SECONDS);
                }
                return json(
                    "accepted", true,
                    "matched", matched,
                    "slot", slot,
                    "activeSubId", activeSubId > 0 ? activeSubId : null,
                    "activeIccid", activeIccid,
                    "temporaryAirplaneDisabled", wasAirplaneOn,
                    "detail", detail,
                    "subscriptions", subscriptions()
                );
            } finally {
                if (tempDisabledAirplane) {
                    try { platform.setAirplaneMode(true); } catch (Throwable ignored) {}
                }
            }
        }
        markAttempt(id);
        if (op.equals("send")) {
            int subId = requireActiveSubscription(args, true);
            SmsManager sms = platform.context.getSystemService(SmsManager.class).createForSubscriptionId(subId);
            ArrayList<String> parts = sms.divideMessage(Wire.body(args));
            ArrayList<PendingIntent> sent = new ArrayList<>(), delivered = new ArrayList<>();
            for (int i = 0; i < parts.size(); i++) { sent.add(receipt(sentAction, id, i, parts.size())); delivered.add(receipt(deliveredAction, id, i, parts.size())); }
            sms.sendMultipartTextMessage(Wire.number(args), null, parts, sent, delivered);
            return json("accepted", true, "parts", parts.size(), "status", "submitted", "subscriptionId", subId);
        }
        if (op.equals("dial")) {
            if (!call.getString("state").equals("idle")) throw new IllegalStateException("Call already active");
            if (audio == null || !audio.running) throw new IllegalStateException("Prepare media before dialing");
            syncPreciseListeners();
            Bundle extras = new Bundle();
            int subId = -1;
            if (args.has("subscriptionId")) {
                subId = (int) Wire.integer(args, "subscriptionId", -1, 1, Integer.MAX_VALUE);
                PhoneAccountHandle handle = resolvePhoneAccountHandle(subId);
                extras.putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, handle);
            }
            String dialNumber = Wire.number(args);
            synchronized (signals) {
                signals.armPendingDial(dialNumber, subId, System.currentTimeMillis());
            }
            try {
                telecom.placeCall(Uri.fromParts("tel", dialNumber, null), extras);
            } catch (Throwable error) {
                synchronized (signals) {
                    signals.clearPendingDial();
                }
                throw error;
            }
            return json("accepted", true, "subscriptionId", subId > 0 ? subId : null);
        }
        if (op.equals("answer")) {
            if (!call.getString("state").equals("ringing")) throw new IllegalStateException("No ringing call");
            if (audio == null || !audio.running) throw new IllegalStateException("Prepare media before answering");
            telecom.acceptRingingCall();
            return json("accepted", true);
        }
        return json("accepted", telecom.endCall());
    }

    synchronized void pcm(byte[] payload) {
        Events target = events;
        if (target != null && !call.optString("state").equals("idle")) target.pcm(payload);
    }

    public void acceptPcm(byte[] value) {
        if (value == null || value.length != 640) throw new IllegalArgumentException("Expected 20ms PCM");
        CallAudio stream = audio;
        if (stream != null && stream.running) try { stream.accept(value); } catch (IOException error) { stopAudio(); emit("media", json("active", false, "error", error(error))); }
    }

    public synchronized JSONObject request(JSONObject request) throws Exception {
        Wire.fields(request, "v", "t", "id", "op", "args");
        String id = Wire.string(request, "id");
        if (!id.matches("[a-zA-Z0-9-]{1,100}") || request.getInt("v") != 1 || !request.getString("t").equals("request")) throw new IllegalArgumentException("Invalid request");
        return execute(id, Wire.string(request, "op"), request.getJSONObject("args"));
    }

    public void disconnect() { events = null; stopAudio(); }

    void audioDiagnostics() {
        CallAudio stream = audio;
        if (stream == null || !stream.running) return;
        double[] d = stream.counters.snapshot();
        emit("media_diagnostics", json("receivedFrames", (long) d[0], "receivedNonSilent", (long) d[1], "writtenFrames", (long) d[2], "writtenNonSilent", (long) d[3], "queueDrops", (long) d[4], "receivedLevel", d[5], "writtenLevel", d[6], "gate", stream.gate, "mode", stream.mode, "route", stream.route, "output", stream.output, "outputFlags", stream.outputFlags, "profileVerified", stream.profileVerified, "session", stream.sessionId, "txReopens", stream.txReopens));
    }

    void stopAudio() {
        CallAudio stream;
        synchronized (audioLock) { stream = audio; audio = null; }
        if (stream != null) { stream.stop(); emit("media", json("active", false)); }
    }

    static String error(Throwable e) {
        while (e.getCause() != null) e = e.getCause();
        return e.getClass().getSimpleName() + ": " + e.getMessage();
    }
}
