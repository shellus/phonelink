import java.util.regex.*;

/** Match this exact AudioTrack session, not another client's Telephony TX route.
 *  Supports both Android 12 (- Output N dump:) and Android 13+ (Port ID: ...; I/O handle: N;) formats. */
final class AudioPolicyRoute {
    static final int INCALL_MUSIC_V12 = 0x10000;
    static final int INCALL_MUSIC_V13 = 0x80000000;
    final int output, flags;
    final boolean active, telephony, incallMusic;

    AudioPolicyRoute(int output, int flags, boolean active, boolean telephony) {
        this(output, flags, active, telephony, (flags & (INCALL_MUSIC_V12 | INCALL_MUSIC_V13)) != 0);
    }

    AudioPolicyRoute(int output, int flags, boolean active, boolean telephony, boolean incallMusic) {
        this.output = output;
        this.flags = flags;
        this.active = active;
        this.telephony = telephony;
        this.incallMusic = incallMusic;
    }

    boolean injectable() {
        return active && telephony && incallMusic;
    }

    static AudioPolicyRoute find(String dump, int session) {
        if (dump == null || dump.isEmpty()) return new AudioPolicyRoute(-1, 0, false, false, false);
        AudioPolicyRoute v12 = findLegacy(dump, session);
        if (v12.output >= 0) return v12;
        return findModern(dump, session);
    }

    private static AudioPolicyRoute findLegacy(String dump, int session) {
        Matcher outputs = Pattern.compile("(?m)^- Output (\\d+) dump:").matcher(dump);
        while (outputs.find()) {
            int output = Integer.parseInt(outputs.group(1)), start = outputs.end();
            Matcher boundary = Pattern.compile("(?m)^- Output \\d+ dump:|^Inputs dump:").matcher(dump);
            boundary.region(start, dump.length());
            String block = dump.substring(start, boundary.find() ? boundary.start() : dump.length());
            Matcher flags = Pattern.compile("(?m)^ Flags ([0-9a-fA-F]+)").matcher(block);
            if (!flags.find()) continue;
            int bits = (int) Long.parseLong(flags.group(1), 16);
            int clients = block.indexOf(" AudioTrack Clients:");
            if (clients < 0) continue;
            String table = block.substring(clients);
            int end = table.indexOf(" AudioTrack active");
            if (end >= 0) table = table.substring(0, end);
            for (String client : table.split("(?m)^  Client \\d+:")) {
                if (!Pattern.compile("Session Id: " + session + "\\b").matcher(client).find()) continue;
                boolean tel = block.contains("Devices: {type:0x10000,") || block.contains("AUDIO_DEVICE_OUT_TELEPHONY_TX");
                boolean incall = (bits & (INCALL_MUSIC_V12 | INCALL_MUSIC_V13)) != 0;
                return new AudioPolicyRoute(output, bits, client.contains("- State: Active"), tel, incall);
            }
        }
        return new AudioPolicyRoute(-1, 0, false, false, false);
    }

    private static AudioPolicyRoute findModern(String dump, int session) {
        Matcher outputs = Pattern.compile(
            "(?m)^\\s*\\d+\\. Port ID: \\d+; I/O handle: (\\d+);(?:\\s*[^;\\s\\n][^;\\n]*;)*\\s*Latency: \\d+; 0x([0-9a-fA-F]+) \\(([^)]*)\\)"
        ).matcher(dump);
        while (outputs.find()) {
            int output = Integer.parseInt(outputs.group(1));
            int bits = (int) Long.parseLong(outputs.group(2), 16);
            String flagNames = outputs.group(3);
            int start = outputs.end();
            Matcher boundary = Pattern.compile(
                "(?m)^\\s*\\d+\\. Port ID: \\d+; I/O handle: \\d+;|^\\s*Inputs \\(\\d+\\):|^\\s*Audio Patches"
            ).matcher(dump);
            boundary.region(start, dump.length());
            String block = dump.substring(start, boundary.find() ? boundary.start() : dump.length());
            int clients = block.indexOf("AudioTrack clients");
            if (clients < 0) continue;
            String table = block.substring(clients);
            Matcher clientMatcher = Pattern.compile(
                "(?m)^\\s*\\d+\\. Port ID: \\d+; Session ID: " + session + "\\b[^\\n]*"
            ).matcher(table);
            if (!clientMatcher.find()) continue;
            String clientLine = clientMatcher.group(0);
            boolean active = clientLine.contains("State: Active");
            boolean tel = block.contains("AUDIO_DEVICE_OUT_TELEPHONY_TX") || block.contains("Devices: {type:0x10000,");
            boolean incall = flagNames.contains("AUDIO_OUTPUT_FLAG_INCALL_MUSIC") || (bits & (INCALL_MUSIC_V12 | INCALL_MUSIC_V13)) != 0;
            return new AudioPolicyRoute(output, bits, active, tel, incall);
        }
        return new AudioPolicyRoute(-1, 0, false, false, false);
    }
}
