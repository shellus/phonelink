public class AudioPolicyRouteTest {
    public static void main(String[] args) {
        String android12 = ""
            + "- Output 69 dump:\n"
            + " Flags 00010000\n"
            + " Devices: {type:0x10000,address:}\n"
            + " AudioTrack Clients:\n"
            + "  Client 1:\n"
            + "   Session Id: 42\n"
            + "   - State: Active\n"
            + " AudioTrack active\n";

        AudioPolicyRoute r12 = AudioPolicyRoute.find(android12, 42);
        if (r12.output != 69 || !r12.injectable()) {
            throw new AssertionError("Android 12 INCALL_MUSIC route failed: out=" + r12.output + " flags=" + Integer.toHexString(r12.flags));
        }

        String hyperos13 = ""
            + "  4. Port ID: 14; I/O handle: 69; Latency: 50; 0x80000000 (AUDIO_OUTPUT_FLAG_INCALL_MUSIC)\n"
            + "     AUDIO_FORMAT_PCM_16_BIT; 48000; Channel mask: 0x3\n"
            + "     Devices: {AUDIO_DEVICE_OUT_TELEPHONY_TX, @:}\n"
            + "     Global active count: 1\n"
            + "   - AudioTrack clients (1):\n"
            + "      1. Port ID: 31; Session ID: 73; uid 10112; State: Active\n"
            + "         AUDIO_FORMAT_PCM_16_BIT; 16000; Channel mask: 0x3\n"
            + " Inputs (0):\n";

        AudioPolicyRoute r13 = AudioPolicyRoute.find(hyperos13, 73);
        if (r13.output != 69 || !r13.injectable()) {
            throw new AssertionError("HyperOS Android 13 INCALL_MUSIC route failed: out=" + r13.output + " flags=" + Integer.toHexString(r13.flags));
        }

        String inactive13 = hyperos13.replace("State: Active", "State: Inactive");
        AudioPolicyRoute r13Inactive = AudioPolicyRoute.find(inactive13, 73);
        if (r13Inactive.injectable()) {
            throw new AssertionError("Inactive client must not be injectable");
        }

        // Sony Xperia SOG09 (Android 14) inserts IOProfile name:<name>; between I/O handle and Latency
        String xperia14 = ""
            + "  3. Port ID: 12; I/O handle: 13; IOProfile name:primary output; Latency: 20; 0x2 (AUDIO_OUTPUT_FLAG_PRIMARY)\n"
            + "     AUDIO_FORMAT_PCM_16_BIT; 48000; Channel mask: 0x3\n"
            + "     Devices: {AUDIO_DEVICE_OUT_SPEAKER, @:}\n"
            + "   - AudioTrack clients (1):\n"
            + "      1. Port ID: 40; Session ID: 91; uid 10123; State: Active\n"
            + "  4. Port ID: 38; I/O handle: 77; IOProfile name:incall_music_uplink; Latency: 40; 0x80000000 (AUDIO_OUTPUT_FLAG_INCALL_MUSIC)\n"
            + "     AUDIO_FORMAT_PCM_16_BIT; 48000; Channel mask: 0x3\n"
            + "     Devices: {AUDIO_DEVICE_OUT_TELEPHONY_TX, @:}\n"
            + "     Global active count: 1\n"
            + "   - AudioTrack clients (1):\n"
            + "      1. Port ID: 55; Session ID: 89; uid 10123; State: Active\n"
            + "         AUDIO_FORMAT_PCM_16_BIT; 16000; Channel mask: 0x3\n"
            + " Inputs (0):\n";

        AudioPolicyRoute r14 = AudioPolicyRoute.find(xperia14, 89);
        if (r14.output != 77 || r14.flags != AudioPolicyRoute.INCALL_MUSIC_V13 || !r14.injectable()) {
            throw new AssertionError("Sony Xperia SOG09 Android 14 INCALL_MUSIC route failed: out=" + r14.output + " flags=" + Integer.toHexString(r14.flags));
        }

        AudioPolicyRoute r14Primary = AudioPolicyRoute.find(xperia14, 91);
        if (r14Primary.output != 13 || r14Primary.flags != 0x2 || r14Primary.injectable()) {
            throw new AssertionError("Android 14 non-INCALL_MUSIC route should parse output/flags but not be injectable: out=" + r14Primary.output + " flags=" + Integer.toHexString(r14Primary.flags));
        }

        // Multiple extra semicolon-separated fields between I/O handle and Latency
        String multiField14 = xperia14.replace(
            "IOProfile name:incall_music_uplink;",
            "IOProfile name:incall_music_uplink; HalVersion: 7.1;"
        );
        AudioPolicyRoute r14Multi = AudioPolicyRoute.find(multiField14, 89);
        if (r14Multi.output != 77 || !r14Multi.injectable()) {
            throw new AssertionError("Android 14 multi-field header route failed: out=" + r14Multi.output);
        }

        System.out.println("AudioPolicyRouteTest PASSED (Android 12 + Android 13 HyperOS + Android 14 Xperia SOG09)");
    }
}
