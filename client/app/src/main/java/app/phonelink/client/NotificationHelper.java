package app.phonelink.client;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.os.Build;

final class NotificationHelper {
    static final String CHANNEL_KEEPALIVE = "phonelink_keepalive";
    static final String CHANNEL_INCOMING_CALL = "phonelink_incoming_call_v2";
    static final String CHANNEL_MESSAGE = "phonelink_message";

    static final int ID_KEEPALIVE = 1001;
    static final int ID_INCOMING_CALL = 2001;
    private static int nextMsgId = 3000;

    static void ensureChannels(Context ctx) {
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null) return;

        NotificationChannel keepAlive = new NotificationChannel(
            CHANNEL_KEEPALIVE,
            "后台保活连接",
            NotificationManager.IMPORTANCE_LOW
        );
        keepAlive.setDescription("维持与 PhoneLink 服务端的长连接，确保来电与短信及时送达");
        keepAlive.setShowBadge(false);
        nm.createNotificationChannel(keepAlive);

        NotificationChannel call = new NotificationChannel(
            CHANNEL_INCOMING_CALL,
            "远程来电提醒",
            NotificationManager.IMPORTANCE_HIGH
        );
        call.setDescription("来电时全屏亮屏弹出接听界面并响铃");
        call.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        call.enableVibration(true);
        call.setVibrationPattern(new long[]{0, 800, 600, 800});
        call.setBypassDnd(true);
        AudioAttributes attrs = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build();
        call.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE), attrs);
        nm.createNotificationChannel(call);

        NotificationChannel msg = new NotificationChannel(
            CHANNEL_MESSAGE,
            "短信与线路提醒",
            NotificationManager.IMPORTANCE_HIGH
        );
        msg.setDescription("新短信与托管线路状态变更通知");
        msg.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        msg.enableVibration(true);
        AudioAttributes msgAttrs = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build();
        msg.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION), msgAttrs);
        nm.createNotificationChannel(msg);
    }

    static Notification buildKeepAliveNotification(Context ctx, String title, String text) {
        Intent launch = new Intent(ctx, MainActivity.class);
        launch.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(
            ctx,
            0,
            launch,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        Notification.Builder builder = new Notification.Builder(ctx, CHANNEL_KEEPALIVE)
            .setSmallIcon(R.drawable.ic_phone)
            .setContentTitle(title)
            .setContentText(text)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(true)
            .setContentIntent(pi);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }
        return builder.build();
    }

    static void showIncomingCall(Context ctx, String hostId, String hostName, String number, String detail) {
        showIncomingCall(ctx, hostId, hostName, number, detail, false);
    }

    static void showIncomingCall(Context ctx, String hostId, String hostName, String number, String detail, boolean updateOnly) {
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null) return;

        Intent fullScreenIntent = IncomingCallActivity.createIntent(ctx, hostId, hostName, number, detail);
        PendingIntent fullScreenPi = PendingIntent.getActivity(
            ctx,
            2001,
            fullScreenIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Intent answerIntent = MainActivity.createOpenIntent(ctx, "/", hostId, true);
        PendingIntent answerPi = PendingIntent.getActivity(
            ctx,
            2002,
            answerIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Intent rejectIntent = new Intent(ctx, KeepAliveService.class);
        rejectIntent.setAction(KeepAliveService.ACTION_HANGUP);
        rejectIntent.putExtra(KeepAliveService.EXTRA_HOST_ID, hostId);
        PendingIntent rejectPi = PendingIntent.getService(
            ctx,
            2003,
            rejectIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        String displayNum = (number == null || number.isEmpty()) ? "未知号码" : number;
        String displayText = (detail == null || detail.isEmpty())
            ? ("线路：" + (hostName != null ? hostName : hostId))
            : detail;

        Notification.Builder builder = new Notification.Builder(ctx, CHANNEL_INCOMING_CALL)
            .setSmallIcon(R.drawable.ic_phone)
            .setContentTitle("PhoneLink 来电 · " + displayNum)
            .setContentText(displayText)
            .setCategory(Notification.CATEGORY_CALL)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(false)
            .setOnlyAlertOnce(updateOnly)
            .setFullScreenIntent(fullScreenPi, true)
            .setContentIntent(fullScreenPi)
            .addAction(new Notification.Action.Builder(null, "接听", answerPi).build())
            .addAction(new Notification.Action.Builder(null, "挂断", rejectPi).build());

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }
        nm.notify(ID_INCOMING_CALL, builder.build());
    }

    static void cancelIncomingCall(Context ctx) {
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm != null) nm.cancel(ID_INCOMING_CALL);
    }

    static void cancelAll(Context ctx) {
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm != null) nm.cancelAll();
    }

    static void showMessageNotification(Context ctx, String title, String body, String path, String hostId) {
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null) return;
        int id = ++nextMsgId;
        if (nextMsgId > 9999) nextMsgId = 3000;

        Intent openIntent = MainActivity.createOpenIntent(ctx, path, hostId, false);
        PendingIntent pi = PendingIntent.getActivity(
            ctx,
            id,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Notification notification = new Notification.Builder(ctx, CHANNEL_MESSAGE)
            .setSmallIcon(R.drawable.ic_phone)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new Notification.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setContentIntent(pi)
            .build();
        nm.notify(id, notification);
    }
}
