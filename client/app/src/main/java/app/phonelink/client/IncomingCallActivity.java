package app.phonelink.client;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioAttributes;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.os.Build;
import android.os.Bundle;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.view.Gravity;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

public class IncomingCallActivity extends Activity {
    private static final String EXTRA_HOST_ID = "hostId";
    private static final String EXTRA_HOST_NAME = "hostName";
    private static final String EXTRA_NUMBER = "number";
    private static final String EXTRA_DETAIL = "detail";

    private String hostId;
    private TextView numView;
    private TextView subView;
    private Ringtone ringtone;
    private Vibrator vibrator;
    private boolean receiverRegistered = false;

    private final BroadcastReceiver callEndedReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            String endedHost = intent.getStringExtra(KeepAliveService.EXTRA_HOST_ID);
            if (endedHost == null || endedHost.equals(hostId)) {
                stopAlert();
                finish();
            }
        }
    };

    static Intent createIntent(Context ctx, String hostId, String hostName, String number, String detail) {
        Intent i = new Intent(ctx, IncomingCallActivity.class);
        i.putExtra(EXTRA_HOST_ID, hostId);
        i.putExtra(EXTRA_HOST_NAME, hostName);
        i.putExtra(EXTRA_NUMBER, number);
        i.putExtra(EXTRA_DETAIL, detail);
        i.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return i;
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        enableLockScreenDisplay();
        buildUi();
        updateUi(getIntent());
        registerEndReceiver();
        startAlert();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        updateUi(intent);
    }

    @Override
    protected void onDestroy() {
        stopAlert();
        if (receiverRegistered) {
            try {
                unregisterReceiver(callEndedReceiver);
            } catch (Exception ignored) {
            }
            receiverRegistered = false;
        }
        super.onDestroy();
    }

    private void enableLockScreenDisplay() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        }
        getWindow().addFlags(
            WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                | WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
        );
    }

    private void buildUi() {
        int pad = dp(28);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#0F172A"));
        root.setPadding(pad, dp(72), pad, dp(56));
        root.setGravity(Gravity.CENTER_HORIZONTAL);

        TextView tag = new TextView(this);
        tag.setText("PHONELINK 远程来电");
        tag.setTextColor(Color.parseColor("#38BDF8"));
        tag.setTextSize(14);
        tag.setTypeface(Typeface.DEFAULT_BOLD);
        root.addView(tag);

        numView = new TextView(this);
        numView.setText("未知号码");
        numView.setTextColor(Color.WHITE);
        numView.setTextSize(34);
        numView.setTypeface(Typeface.DEFAULT_BOLD);
        numView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams numLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        );
        numLp.topMargin = dp(20);
        root.addView(numView, numLp);

        subView = new TextView(this);
        subView.setTextColor(Color.parseColor("#CBD5E1"));
        subView.setTextSize(16);
        subView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        );
        subLp.topMargin = dp(12);
        root.addView(subView, subLp);

        LinearLayout spacer = new LinearLayout(this);
        root.addView(spacer, new LinearLayout.LayoutParams(1, 0, 1f));

        LinearLayout actions = new LinearLayout(this);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        actions.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams actionsLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        );

        Button rejectBtn = makeCircleButton("挂断", "#EF4444");
        rejectBtn.setOnClickListener(v -> {
            stopAlert();
            Intent hangup = new Intent(this, KeepAliveService.class);
            hangup.setAction(KeepAliveService.ACTION_HANGUP);
            hangup.putExtra(KeepAliveService.EXTRA_HOST_ID, hostId);
            startService(hangup);
            finish();
        });

        Button answerBtn = makeCircleButton("接听", "#22C55E");
        answerBtn.setOnClickListener(v -> {
            stopAlert();
            NotificationHelper.cancelIncomingCall(this);
            KeyguardManager km = getSystemService(KeyguardManager.class);
            if (km != null && km.isKeyguardLocked()) {
                km.requestDismissKeyguard(this, new KeyguardManager.KeyguardDismissCallback() {
                    @Override
                    public void onDismissSucceeded() {
                        openAnswerScreen();
                    }

                    @Override
                    public void onDismissCancelled() {
                        openAnswerScreen();
                    }

                    @Override
                    public void onDismissError() {
                        openAnswerScreen();
                    }
                });
            } else {
                openAnswerScreen();
            }
        });

        LinearLayout.LayoutParams btnLp1 = new LinearLayout.LayoutParams(dp(120), dp(64));
        btnLp1.rightMargin = dp(24);
        actions.addView(rejectBtn, btnLp1);

        LinearLayout.LayoutParams btnLp2 = new LinearLayout.LayoutParams(dp(120), dp(64));
        btnLp2.leftMargin = dp(24);
        actions.addView(answerBtn, btnLp2);

        root.addView(actions, actionsLp);
        setContentView(root);
    }

    private void updateUi(Intent intent) {
        if (intent == null) return;
        hostId = intent.getStringExtra(EXTRA_HOST_ID);
        String hostName = intent.getStringExtra(EXTRA_HOST_NAME);
        String number = intent.getStringExtra(EXTRA_NUMBER);
        String detail = intent.getStringExtra(EXTRA_DETAIL);

        if (numView != null) {
            numView.setText((number == null || number.trim().isEmpty()) ? "未知号码" : number.trim());
        }
        if (subView != null) {
            String lineInfo = (hostName != null && !hostName.isEmpty() ? hostName : hostId);
            subView.setText(detail != null && !detail.isEmpty() ? (lineInfo + " · " + detail) : ("线路：" + lineInfo));
        }
    }

    private void openAnswerScreen() {
        Intent open = MainActivity.createOpenIntent(this, "/", hostId, true);
        startActivity(open);
        finish();
    }

    private Button makeCircleButton(String text, String colorHex) {
        Button b = new Button(this);
        b.setText(text);
        b.setTextColor(Color.WHITE);
        b.setTextSize(18);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.parseColor(colorHex));
        bg.setCornerRadius(dp(32));
        b.setBackground(bg);
        return b;
    }

    private void registerEndReceiver() {
        if (receiverRegistered) return;
        IntentFilter filter = new IntentFilter(ClientConfig.ACTION_CALL_ENDED);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(callEndedReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(callEndedReceiver, filter);
        }
        receiverRegistered = true;
    }

    private void startAlert() {
        AudioRouteHelper.routeForRingtone(this);
        try {
            ringtone = RingtoneManager.getRingtone(this, RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE));
            if (ringtone != null) {
                ringtone.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build());
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    ringtone.setLooping(true);
                }
                ringtone.play();
            }
        } catch (Exception ignored) {
        }

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                VibratorManager vm = getSystemService(VibratorManager.class);
                vibrator = vm != null ? vm.getDefaultVibrator() : null;
            } else {
                vibrator = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
            }
            if (vibrator != null && vibrator.hasVibrator()) {
                long[] pattern = new long[]{0, 800, 600};
                vibrator.vibrate(VibrationEffect.createWaveform(pattern, 0));
            }
        } catch (Exception ignored) {
        }
    }

    private void stopAlert() {
        try {
            if (ringtone != null && ringtone.isPlaying()) ringtone.stop();
        } catch (Exception ignored) {
        }
        try {
            if (vibrator != null) vibrator.cancel();
        } catch (Exception ignored) {
        }
        AudioRouteHelper.restoreNormal(this);
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
