import android.content.Context;
import android.media.*;
import java.io.IOException;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.function.Consumer;
import java.util.function.BooleanSupplier;

/** 16k/mono PCM16 wire audio. HAL uplink requires duplicating mono to stereo. */
final class CallAudio {
    final Context context;
    final Consumer<byte[]> downlink;
    final Consumer<String> ended;
    final BooleanSupplier answered;
    final ArrayBlockingQueue<byte[]> uplink = new ArrayBlockingQueue<>(10); // max 200 ms
    final AudioCounters counters=new AudioCounters();
    volatile String gate="waiting-route";
    volatile int mode, route=-1, output=-1, outputFlags, sessionId=-1, txReopens;
    volatile boolean profileVerified, uplinkDisabled;
    boolean openedInCall;
    AudioDeviceInfo preferredTx;
    volatile boolean running;
    volatile AudioRecord record;
    volatile AudioTrack track;
    Thread capture, playback;
    CallAudio(Context context, Consumer<byte[]> downlink, Consumer<String> ended, BooleanSupplier answered) {
        this.context=context;this.downlink=downlink;this.ended=ended;this.answered=answered;
    }
    void checkMode() throws IOException {
        if(context.getSystemService(AudioManager.class).getMode()!=AudioManager.MODE_IN_CALL)throw new IOException("Not in cellular call audio mode");
    }
    void start() throws Exception {
        AudioManager manager=context.getSystemService(AudioManager.class);
        AudioDeviceInfo tx=null;
        for(AudioDeviceInfo d:manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS))if(d.getType()==AudioDeviceInfo.TYPE_TELEPHONY)tx=d;
        if(tx==null)throw new IOException("No telephony TX route");
        try {
            // This ROM maps VOICE_DOWNLINK (3) to HAL incall-rec-downlink.
            // Never fall back to MIC or VOICE_CALL (which includes local uplink).
            record=new AudioRecord.Builder().setContext(context).setAudioSource(MediaRecorder.AudioSource.VOICE_DOWNLINK)
                .setAudioFormat(new AudioFormat.Builder().setSampleRate(16000).setChannelMask(AudioFormat.CHANNEL_IN_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
                .setBufferSizeInBytes(Math.max(4096,AudioRecord.getMinBufferSize(16000,AudioFormat.CHANNEL_IN_MONO,AudioFormat.ENCODING_PCM_16BIT))).build();
            preferredTx=tx;openedInCall=manager.getMode()==AudioManager.MODE_IN_CALL;track=openTrack(tx);
            // Start VOICE_DOWNLINK before placeCall/acceptRingingCall, with TX muted.
            // It can capture early media immediately; never substitute a microphone source.
            record.startRecording();running=true;
            capture=new Thread(this::capture,"cellular-downlink");playback=new Thread(this::playback,"cellular-uplink");capture.start();playback.start();
        } catch(Exception e) {stop();throw e;}
    }
    AudioTrack openTrack(AudioDeviceInfo tx) throws Exception {
        AudioTrack result=new AudioTrack.Builder().setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
            .setAudioFormat(new AudioFormat.Builder().setSampleRate(16000).setChannelMask(AudioFormat.CHANNEL_OUT_STEREO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
            .setBufferSizeInBytes(6400).setTransferMode(AudioTrack.MODE_STREAM).build();
        try{
            result.setVolume(0f);
            if(!result.setPreferredDevice(tx))throw new IOException("Telephony TX preference rejected");
            int count=result.write(new short[3200],0,3200,AudioTrack.WRITE_NON_BLOCKING);
            if(count<0)throw new IOException("TX prefill failed: "+count);
            result.play();sessionId=result.getAudioSessionId();return result;
        }catch(Exception error){releaseTrack(result);throw error;}
    }
    static void releaseTrack(AudioTrack value){if(value!=null){try{value.setVolume(0f);value.stop();}catch(Exception ignored){}try{value.release();}catch(Exception ignored){}}}
    void accept(byte[] pcm) throws IOException {
        if(!running || pcm.length!=640)throw new IOException("Expected active 20 ms PCM16/16k/mono frame");
        counters.received(pcm);
        if(uplinkDisabled){uplink.clear();counters.dropped();return;}
        if(!uplink.offer(pcm)){uplink.poll();uplink.offer(pcm);counters.dropped();} // discard stale audio, never grow latency
        if(uplinkDisabled)uplink.clear();
    }
    synchronized void degradeUplinkOnly() {
        if(!running || uplinkDisabled)return;
        uplinkDisabled=true;gate="missing-incall-music";uplink.clear();
        releaseTrack(track);track=null;
        System.out.println("TX_UPLINK_DISABLED reason=missing-incall-music session="+sessionId+" output="+output+" flags="+Integer.toHexString(outputFlags)+" reopens="+txReopens);
    }
    void capture() {
        try {
            while(running) {
                byte[] frame=new byte[640];int offset=0;
                while(running && offset<frame.length) {int count=record.read(frame,offset,frame.length-offset,AudioRecord.READ_BLOCKING);if(count<=0)throw new IOException("Downlink read failed: "+count);offset+=count;}
                if(running)downlink.accept(frame);
            }
        } catch(Exception e) {if(running){stop();ended.accept(e.getMessage());}}
    }
    void playback() {
        boolean routed=false;long profileDeadline=0,nextCheck=0;
        try {
            while(running) {
                mode=context.getSystemService(AudioManager.class).getMode();
                // Policy chooses INCALL_MUSIC only while call audio is accessible.
                // A pre-call track remains on ordinary voice_tx even when MODE changes.
                if(mode==AudioManager.MODE_IN_CALL && !openedInCall){
                    gate="waiting-profile";
                    synchronized(this){if(!running)return;releaseTrack(track);track=null;track=openTrack(preferredTx);openedInCall=true;txReopens++;}
                }
                AudioDeviceInfo actual=track.getRoutedDevice();route=actual==null?-1:actual.getType();
                boolean safe=mode==AudioManager.MODE_IN_CALL && route==AudioDeviceInfo.TYPE_TELEPHONY;
                if(!safe){
                    gate="waiting-route";track.setVolume(0f);
                    if(routed)throw new IOException("Telephony TX route or call mode changed");
                    Thread.sleep(5);continue;
                }
                if(!profileVerified){
                    gate="waiting-profile";
                    if(profileDeadline==0)profileDeadline=System.currentTimeMillis()+3000;
                    if(System.currentTimeMillis()>=nextCheck){
                        AudioPolicyRoute selected=AudioPolicyRoute.find(ShellPlatform.dumpAudioPolicy(),sessionId);
                        output=selected.output;outputFlags=selected.flags;profileVerified=selected.injectable();nextCheck=System.currentTimeMillis()+100;
                        if(profileVerified)System.out.println("TX_PROFILE session="+sessionId+" output="+output+" flags="+Integer.toHexString(outputFlags)+" reopens="+txReopens);
                    }
                    if(!profileVerified){if(System.currentTimeMillis()>profileDeadline){degradeUplinkOnly();return;}Thread.sleep(10);continue;}
                }
                routed=true;gate=answered.getAsBoolean()?"open":"waiting-active";track.setVolume(answered.getAsBoolean()?0.65f:0f);
                byte[] bytes=uplink.poll(20,java.util.concurrent.TimeUnit.MILLISECONDS);
                short[] stereo=new short[640];boolean injected=bytes!=null && answered.getAsBoolean();
                if(injected)for(int i=0;i<320;i++)stereo[2*i]=stereo[2*i+1]=(short)((bytes[2*i]&255)|(bytes[2*i+1]<<8));
                int offset=0;while(running && offset<stereo.length){int count=track.write(stereo,offset,stereo.length-offset,AudioTrack.WRITE_BLOCKING);if(count<=0)throw new IOException("Uplink write failed: "+count);offset+=count;}
                if(running && injected)counters.written(bytes);
            }
        } catch(Exception e) {if(running){stop();ended.accept(e.getMessage());}}
    }
    synchronized void stop() {
        running=false;uplinkDisabled=true;gate="stopped";uplink.clear();
        if(record!=null){try{record.stop();}catch(Exception ignored){}try{record.release();}catch(Exception ignored){}record=null;}
        releaseTrack(track);track=null;
    }
}
