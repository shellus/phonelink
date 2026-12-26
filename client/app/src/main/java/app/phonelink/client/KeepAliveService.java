package app.phonelink.client;

import android.app.AlarmManager;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;

public class KeepAliveService extends Service {
    static final String ACTION_START = "app.phonelink.client.START";
    static final String ACTION_RECONNECT = "app.phonelink.client.RECONNECT";
    static final String ACTION_HANGUP = "app.phonelink.client.HANGUP";
    static final String ACTION_TEST_CALL = "app.phonelink.client.TEST_CALL";
    static final String ACTION_STOP = "app.phonelink.client.STOP";
    private static final String ACTION_ALARM_RECONNECT = "app.phonelink.client.ALARM_RECONNECT";
    private static final long NETWORK_DEBOUNCE_MS = 400L;
    static final String EXTRA_HOST_ID = "hostId";
    static final String EXTRA_DELAY_MS = "delayMs";

    private static volatile String currentStatusText = "未启动";
    private static volatile boolean currentConnected = false;
    private static volatile boolean serviceRunning = false;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Map<String, String> hostNames = new ConcurrentHashMap<>();
    private final Map<String, Boolean> hostConnected = new ConcurrentHashMap<>();
    private final Map<String, String> hostCallStates = new ConcurrentHashMap<>();

    private OkHttpClient httpClient;
    private WebSocket activeWs;
    private ClientConfig config;
    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;
    private AlarmManager alarmManager;
    private PendingIntent reconnectAlarmIntent;
    private PowerManager.WakeLock alertWakeLock;
    private PowerManager.WakeLock reconnectWakeLock;

    private volatile boolean destroyed = false;
    private volatile boolean authenticated = false;
    private volatile String activeRingingHostId = null;
    private volatile String activeRingingNumber = "";
    private volatile String activeRingingDetail = "";
    private volatile Network activeNetwork = null;
    private volatile String activeLinkSignature = null;
    private volatile String lastNotifTitle = "PhoneLink 保活中";
    private volatile String lastNotifText = "正在初始化连接…";
    private int reconnectAttempt = 0;

    private final Runnable reconnectTask = this::connectNow;
    private final Runnable networkReconnectTask = () -> {
        if (destroyed) return;
        config = ClientConfig.load(this);
        if (config != null && config.isReady() && config.keepAliveEnabled) {
            reconnectAttempt = 0;
            connectNow();
        }
    };

    private final BroadcastReceiver alarmReconnectReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (destroyed) return;
            if (reconnectWakeLock != null) {
                reconnectWakeLock.acquire(10000L);
            }
            if (!authenticated && activeWs == null) {
                connectNow();
            }
        }
    };

    private final BroadcastReceiver screenReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (destroyed) return;
            startForegroundCompat(lastNotifTitle, lastNotifText);
            if (!authenticated && activeWs == null) {
                ClientConfig cfg = ClientConfig.load(KeepAliveService.this);
                if (cfg.isReady() && cfg.keepAliveEnabled) {
                    reconnectAttempt = 0;
                    connectNow();
                }
            }
        }
    };

    static String getStatusText() {
        return currentStatusText;
    }

    static boolean isConnected() {
        return currentConnected;
    }

    static boolean isRunning() {
        return serviceRunning;
    }

    static void stop(Context ctx) {
        KeepAliveWatchdogJob.cancel(ctx);
        Intent i = new Intent(ctx, KeepAliveService.class);
        i.setAction(ACTION_STOP);
        try {
            ctx.stopService(i);
        } catch (Exception ignored) {
        }
        NotificationHelper.cancelAll(ctx);
        currentConnected = false;
        currentStatusText = "通知与保活已关闭";
        Intent changed = new Intent(ClientConfig.ACTION_STATUS_CHANGED);
        changed.setPackage(ctx.getPackageName());
        ctx.sendBroadcast(changed);
    }

    static void start(Context ctx) {
        ClientConfig cfg = ClientConfig.load(ctx);
        if (!cfg.keepAliveEnabled) {
            stop(ctx);
            return;
        }
        if (cfg.isReady()) {
            KeepAliveWatchdogJob.schedule(ctx);
        }
        Intent i = new Intent(ctx, KeepAliveService.class);
        i.setAction(ACTION_START);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            ctx.startForegroundService(i);
        } else {
            ctx.startService(i);
        }
    }

    static void reconnect(Context ctx) {
        ClientConfig cfg = ClientConfig.load(ctx);
        if (!cfg.keepAliveEnabled) {
            stop(ctx);
            return;
        }
        if (cfg.isReady()) {
            KeepAliveWatchdogJob.schedule(ctx);
        }
        Intent i = new Intent(ctx, KeepAliveService.class);
        i.setAction(ACTION_RECONNECT);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            ctx.startForegroundService(i);
        } else {
            ctx.startService(i);
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        serviceRunning = true;
        NotificationHelper.ensureChannels(this);
        httpClient = new OkHttpClient.Builder()
            .pingInterval(25, TimeUnit.SECONDS)
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .retryOnConnectionFailure(true)
            .build();

        PowerManager pm = getSystemService(PowerManager.class);
        if (pm != null) {
            alertWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PhoneLink:AlertWakeLock");
            alertWakeLock.setReferenceCounted(false);
            reconnectWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PhoneLink:ReconnectWakeLock");
            reconnectWakeLock.setReferenceCounted(false);
        }

        alarmManager = getSystemService(AlarmManager.class);
        Intent alarmIntent = new Intent(ACTION_ALARM_RECONNECT);
        alarmIntent.setPackage(getPackageName());
        reconnectAlarmIntent = PendingIntent.getBroadcast(
            this,
            1002,
            alarmIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        IntentFilter alarmFilter = new IntentFilter(ACTION_ALARM_RECONNECT);
        IntentFilter screenFilter = new IntentFilter();
        screenFilter.addAction(Intent.ACTION_SCREEN_ON);
        screenFilter.addAction(Intent.ACTION_USER_PRESENT);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(alarmReconnectReceiver, alarmFilter, Context.RECEIVER_NOT_EXPORTED);
            registerReceiver(screenReceiver, screenFilter, Context.RECEIVER_EXPORTED);
        } else {
            registerReceiver(alarmReconnectReceiver, alarmFilter);
            registerReceiver(screenReceiver, screenFilter);
        }

        startForegroundCompat(lastNotifTitle, lastNotifText);
        registerNetworkMonitor();
    }

    private void startForegroundCompat(String title, String text) {
        lastNotifTitle = title;
        lastNotifText = text;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(
                NotificationHelper.ID_KEEPALIVE,
                NotificationHelper.buildKeepAliveNotification(this, title, text),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
            );
        } else {
            startForeground(
                NotificationHelper.ID_KEEPALIVE,
                NotificationHelper.buildKeepAliveNotification(this, title, text)
            );
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START;
        if (ACTION_STOP.equals(action)) {
            KeepAliveWatchdogJob.cancel(this);
            stopForeground(STOP_FOREGROUND_REMOVE);
            NotificationHelper.cancelAll(this);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (ACTION_HANGUP.equals(action)) {
            String hostId = intent.getStringExtra(EXTRA_HOST_ID);
            sendHangup(hostId);
            clearIncomingCall(hostId);
            return START_STICKY;
        }
        if (ACTION_TEST_CALL.equals(action)) {
            long delayMs = intent.getLongExtra(EXTRA_DELAY_MS, 5000L);
            if (alertWakeLock != null) {
                alertWakeLock.acquire(delayMs + 15000L);
            }
            mainHandler.postDelayed(() -> {
                if (!destroyed) {
                    triggerIncomingCall("test", "模拟测试线路", "+8613800138000", "锁屏全屏来电测试");
                }
            }, Math.max(0L, delayMs));
            return START_STICKY;
        }

        config = ClientConfig.load(this);
        if (!config.keepAliveEnabled) {
            KeepAliveWatchdogJob.cancel(this);
            stopForeground(STOP_FOREGROUND_REMOVE);
            NotificationHelper.cancelAll(this);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!config.isReady()) {
            closeSocket();
            updateStatus(false, "未登录，请在设置中输入账号密码");
            return START_STICKY;
        }
        KeepAliveWatchdogJob.schedule(this);

        if (ACTION_RECONNECT.equals(action) || activeWs == null) {
            reconnectAttempt = 0;
            connectNow();
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        destroyed = true;
        serviceRunning = false;
        cancelScheduledReconnect();
        mainHandler.removeCallbacks(networkReconnectTask);
        unregisterNetworkMonitor();
        try {
            unregisterReceiver(alarmReconnectReceiver);
        } catch (Exception ignored) {
        }
        try {
            unregisterReceiver(screenReceiver);
        } catch (Exception ignored) {
        }
        closeSocket();
        stopForeground(STOP_FOREGROUND_REMOVE);
        NotificationHelper.cancelAll(this);
        if (alertWakeLock != null && alertWakeLock.isHeld()) {
            alertWakeLock.release();
        }
        if (reconnectWakeLock != null && reconnectWakeLock.isHeld()) {
            reconnectWakeLock.release();
        }
        if (httpClient != null) {
            httpClient.dispatcher().executorService().shutdown();
            httpClient.connectionPool().evictAll();
        }
        currentConnected = false;
        currentStatusText = ClientConfig.load(this).keepAliveEnabled ? "保活服务已停止" : "通知与保活已关闭";
        Intent intent = new Intent(ClientConfig.ACTION_STATUS_CHANGED);
        intent.setPackage(getPackageName());
        sendBroadcast(intent);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void registerNetworkMonitor() {
        connectivityManager = getSystemService(ConnectivityManager.class);
        if (connectivityManager == null) return;
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                if (destroyed) return;
                Network prev = activeNetwork;
                activeNetwork = network;
                if (prev == null) {
                    if (!authenticated && config != null && config.isReady()) {
                        scheduleDebouncedNetworkReconnect();
                    }
                } else if (!prev.equals(network)) {
                    // Underlying default network switched (e.g. Wi-Fi <-> cellular): force rebuild even if authenticated
                    activeLinkSignature = null;
                    scheduleDebouncedNetworkReconnect();
                }
            }

            @Override
            public void onLinkPropertiesChanged(Network network, LinkProperties linkProperties) {
                if (destroyed || !network.equals(activeNetwork)) return;
                String sig = linkSignature(linkProperties);
                String prevSig = activeLinkSignature;
                activeLinkSignature = sig;
                if (prevSig != null && !prevSig.equals(sig)) {
                    scheduleDebouncedNetworkReconnect();
                }
            }

            @Override
            public void onLost(Network network) {
                if (destroyed || !network.equals(activeNetwork)) return;
                activeNetwork = null;
                activeLinkSignature = null;
                mainHandler.removeCallbacks(networkReconnectTask);
                mainHandler.post(() -> {
                    if (destroyed) return;
                    closeSocket();
                    scheduleReconnect("网络已断开");
                });
            }
        };
        try {
            connectivityManager.registerDefaultNetworkCallback(networkCallback);
        } catch (Exception e) {
            try {
                NetworkRequest req = new NetworkRequest.Builder()
                    .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    .build();
                connectivityManager.registerNetworkCallback(req, networkCallback);
            } catch (Exception ignored) {
            }
        }
    }

    private void scheduleDebouncedNetworkReconnect() {
        mainHandler.removeCallbacks(networkReconnectTask);
        mainHandler.postDelayed(networkReconnectTask, NETWORK_DEBOUNCE_MS);
    }

    private static String linkSignature(LinkProperties lp) {
        if (lp == null) return "";
        return String.valueOf(lp.getInterfaceName()) + "|" + lp.getLinkAddresses() + "|" + lp.getDnsServers();
    }

    private void cancelScheduledReconnect() {
        mainHandler.removeCallbacks(reconnectTask);
        if (alarmManager != null && reconnectAlarmIntent != null) {
            try {
                alarmManager.cancel(reconnectAlarmIntent);
            } catch (Exception ignored) {
            }
        }
    }

    private void unregisterNetworkMonitor() {
        if (connectivityManager != null && networkCallback != null) {
            try {
                connectivityManager.unregisterNetworkCallback(networkCallback);
            } catch (Exception ignored) {
            }
        }
    }

    private void closeSocket() {
        authenticated = false;
        WebSocket ws = activeWs;
        activeWs = null;
        if (ws != null) {
            try {
                ws.close(1000, "reconnect");
            } catch (Exception ignored) {
            }
        }
    }

    private void connectNow() {
        if (destroyed) return;
        cancelScheduledReconnect();
        mainHandler.removeCallbacks(networkReconnectTask);
        config = ClientConfig.load(this);
        if (!config.isReady()) {
            updateStatus(false, "请在设置中登录服务端账号");
            return;
        }
        closeSocket();
        updateStatus(false, "正在连接 " + config.origin + " …");

        Request req;
        try {
            req = new Request.Builder().url(config.buildWsUrl()).build();
        } catch (Exception e) {
            updateStatus(false, "地址格式无效：" + e.getMessage());
            return;
        }

        final ClientConfig snap = config;
        activeWs = httpClient.newWebSocket(req, new WebSocketListener() {
            @Override
            public void onOpen(WebSocket webSocket, Response response) {
                if (webSocket != activeWs) return;
                try {
                    JSONObject auth = new JSONObject();
                    auth.put("t", "auth");
                    auth.put("token", snap.apiToken);
                    webSocket.send(auth.toString());
                } catch (Exception ignored) {
                }
            }

            @Override
            public void onMessage(WebSocket webSocket, String text) {
                if (webSocket != activeWs) return;
                handleServerMessage(text);
            }

            @Override
            public void onClosing(WebSocket webSocket, int code, String reason) {
                webSocket.close(1000, null);
            }

            @Override
            public void onClosed(WebSocket webSocket, int code, String reason) {
                if (webSocket != activeWs) return;
                activeWs = null;
                authenticated = false;
                if (code == 4003) {
                    updateStatus(false, "登录会话已失效，请在设置中重新登录");
                    return;
                }
                scheduleReconnect("连接已断开 (" + code + ")");
            }

            @Override
            public void onFailure(WebSocket webSocket, Throwable t, Response response) {
                if (webSocket != activeWs) return;
                activeWs = null;
                authenticated = false;
                String msg = t.getMessage() != null ? t.getMessage() : t.getClass().getSimpleName();
                scheduleReconnect("连接中断：" + msg);
            }
        });
    }

    private void scheduleReconnect(String reason) {
        if (destroyed) return;
        reconnectAttempt++;
        long delayMs = Math.min(30000L, 1500L * (1L << Math.min(reconnectAttempt - 1, 4)));
        updateStatus(false, reason + "，" + (delayMs / 1000) + " 秒后重连");
        cancelScheduledReconnect();
        mainHandler.postDelayed(reconnectTask, delayMs);
        if (alarmManager != null && reconnectAlarmIntent != null) {
            try {
                long triggerAt = SystemClock.elapsedRealtime() + delayMs;
                alarmManager.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, reconnectAlarmIntent);
            } catch (Exception ignored) {
            }
        }
    }

    private void handleServerMessage(String text) {
        try {
            JSONObject msg = new JSONObject(text);
            String type = msg.optString("t", "");
            if ("auth_error".equals(type)) {
                authenticated = false;
                updateStatus(false, "鉴权失败：" + msg.optString("error", "API Token 无效"));
                return;
            }
            if ("ready".equals(type)) {
                authenticated = true;
                reconnectAttempt = 0;
                hostConnected.clear();
                JSONArray hosts = msg.optJSONArray("hosts");
                if (hosts != null) {
                    for (int i = 0; i < hosts.length(); i++) {
                        JSONObject h = hosts.optJSONObject(i);
                        if (h == null) continue;
                        String id = h.optString("id", "");
                        hostNames.put(id, h.optString("name", id));
                        hostConnected.put(id, h.optBoolean("connected", false));
                        JSONObject call = h.optJSONObject("call");
                        String state = call != null ? call.optString("state", "idle") : "idle";
                        hostCallStates.put(id, state);
                        if ("ringing".equals(state)) {
                            triggerIncomingCall(id, h.optString("name", id), call.optString("number", ""), "正在振铃");
                        }
                    }
                }
                refreshOnlineSummary();
                return;
            }

            if ("host_state".equals(type)) {
                String hostId = msg.optString("hostId", "");
                JSONObject host = msg.optJSONObject("host");
                if (host != null) {
                    String hostName = host.optString("name", hostId);
                    hostNames.put(hostId, hostName);
                    boolean nowConnected = host.optBoolean("connected", false);
                    Boolean prevConnected = hostConnected.put(hostId, nowConnected);
                    if (prevConnected == null || prevConnected != nowConnected) {
                        refreshOnlineSummary();
                    }
                    JSONObject call = host.optJSONObject("call");
                    String newState = call != null ? call.optString("state", "idle") : "idle";
                    String newNumber = call != null ? call.optString("number", "").trim() : "";
                    String prevState = hostCallStates.put(hostId, newState);
                    if ("ringing".equals(newState)) {
                        if (!"ringing".equals(prevState)) {
                            triggerIncomingCall(hostId, hostName, newNumber, "来电振铃");
                        } else if (hostId.equals(activeRingingHostId) && !newNumber.isEmpty() && !newNumber.equals(activeRingingNumber)) {
                            updateIncomingCall(hostId, hostName, newNumber, activeRingingDetail);
                        }
                    } else if (hostId.equals(activeRingingHostId)) {
                        clearIncomingCall(hostId);
                    }
                }
                return;
            }

            if ("alert".equals(type)) {
                String hostId = msg.optString("hostId", "");
                String kind = msg.optString("kind", "");
                String title = msg.optString("title", "PhoneLink 提醒");
                String body = msg.optString("body", "");
                String hostName = hostNames.getOrDefault(hostId, hostId);

                if ("incoming_call".equals(kind)) {
                    String number = msg.optString("number", "").trim();
                    if (number.isEmpty()) {
                        String fromTitle = title.replace("来电 · ", "").trim();
                        if (!"未知号码".equals(fromTitle)) {
                            number = fromTitle;
                        }
                    }
                    boolean updateOnly = msg.optBoolean("updateOnly", false);
                    if (hostId.equals(activeRingingHostId)) {
                        boolean numberChanged = !number.isEmpty() && !number.equals(activeRingingNumber);
                        boolean detailChanged = body != null && !body.isEmpty() && !body.equals(activeRingingDetail);
                        if (numberChanged || detailChanged) {
                            String effectiveNumber = !number.isEmpty() ? number : activeRingingNumber;
                            String effectiveDetail = (body != null && !body.isEmpty()) ? body : activeRingingDetail;
                            updateIncomingCall(hostId, hostName, effectiveNumber, effectiveDetail);
                        }
                    } else if (updateOnly) {
                        triggerIncomingCall(hostId, hostName, number, body, true);
                    } else {
                        triggerIncomingCall(hostId, hostName, number, body, false);
                    }
                } else if ("sms".equals(kind)) {
                    if (config == null || config.notifySms) {
                        AudioRouteHelper.ensureNormalIfIdle(this);
                        long smsId = msg.optLong("smsId", 0L);
                        String path = smsId > 0 ? ("/sms?smsId=" + smsId) : "/sms";
                        NotificationHelper.showMessageNotification(this, title, body, path, hostId);
                    }
                } else if ("host_offline".equals(kind) || "host_online".equals(kind)) {
                    if (config == null || config.notifyOffline) {
                        AudioRouteHelper.ensureNormalIfIdle(this);
                        NotificationHelper.showMessageNotification(this, title, body, "/status", hostId);
                    }
                }
            }
        } catch (Exception ignored) {
        }
    }

    private void triggerIncomingCall(String hostId, String hostName, String number, String detail) {
        triggerIncomingCall(hostId, hostName, number, detail, false);
    }

    private void triggerIncomingCall(String hostId, String hostName, String number, String detail, boolean updateOnly) {
        if (hostId == null || hostId.isEmpty()) return;
        String cleanNumber = number != null ? number.trim() : "";
        String cleanDetail = detail != null ? detail : "";
        activeRingingHostId = hostId;
        activeRingingNumber = cleanNumber;
        activeRingingDetail = cleanDetail;
        if (alertWakeLock != null) {
            alertWakeLock.acquire(45000L);
        }
        NotificationHelper.showIncomingCall(this, hostId, hostName, cleanNumber, cleanDetail, updateOnly);
        mainHandler.post(() -> {
            try {
                Intent i = IncomingCallActivity.createIntent(this, hostId, hostName, cleanNumber, cleanDetail);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(i);
            } catch (Exception ignored) {
            }
        });
    }

    private void updateIncomingCall(String hostId, String hostName, String number, String detail) {
        triggerIncomingCall(hostId, hostName, number, detail, true);
    }

    private void clearIncomingCall(String hostId) {
        if (hostId == null || hostId.equals(activeRingingHostId)) {
            activeRingingHostId = null;
            activeRingingNumber = "";
            activeRingingDetail = "";
        }
        NotificationHelper.cancelIncomingCall(this);
        if (alertWakeLock != null && alertWakeLock.isHeld()) {
            alertWakeLock.release();
        }
        Intent ended = new Intent(ClientConfig.ACTION_CALL_ENDED);
        ended.setPackage(getPackageName());
        if (hostId != null) ended.putExtra(EXTRA_HOST_ID, hostId);
        sendBroadcast(ended);
    }

    private void sendHangup(String hostId) {
        WebSocket ws = activeWs;
        if (ws == null || !authenticated || hostId == null || hostId.isEmpty()) return;
        try {
            JSONObject req = new JSONObject();
            req.put("t", "request");
            req.put("id", UUID.randomUUID().toString());
            req.put("hostId", hostId);
            req.put("op", "hangup");
            req.put("args", new JSONObject());
            ws.send(req.toString());
        } catch (Exception ignored) {
        }
    }

    private void refreshOnlineSummary() {
        int total = hostConnected.size();
        int online = 0;
        for (Boolean c : hostConnected.values()) {
            if (Boolean.TRUE.equals(c)) online++;
        }
        updateStatus(true, "已连接 · 在线线路 " + online + "/" + total);
    }

    private void updateStatus(boolean connected, String text) {
        currentConnected = connected;
        currentStatusText = text;
        String title = connected ? "PhoneLink 在线保活" : "PhoneLink 保活重连中";
        try {
            startForegroundCompat(title, text);
        } catch (Exception e) {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) {
                nm.notify(
                    NotificationHelper.ID_KEEPALIVE,
                    NotificationHelper.buildKeepAliveNotification(this, title, text)
                );
            }
        }
        Intent intent = new Intent(ClientConfig.ACTION_STATUS_CHANGED);
        intent.setPackage(getPackageName());
        sendBroadcast(intent);
    }
}
