public class CallStateTest {
    public static void main(String[] args) {
        testDialThenNoNumberIncomingDoesNotLeak();
        testIncomingCThenIncomingDAndIdleNumberReplay();
        testPendingDialNeverContaminatesIncomingAndExpires();
        testPreciseAndCoarseArrivalRaces();
        testMultiSimIdleNoiseIgnored();
        testBroadcastSupplementAndSentinelFiltering();
        System.out.println("CallStateTest PASSED (all caller-ID lifecycle, race, and multi-SIM assertions)");
    }

    private static void assertEq(Object actual, Object expected, String msg) {
        if (expected == null ? actual != null : !expected.equals(actual)) {
            throw new AssertionError(msg + " | expected=" + expected + " actual=" + actual);
        }
    }

    private static void testDialThenNoNumberIncomingDoesNotLeak() {
        CallState s = new CallState();
        long t = 1_700_000_000_000L;
        s.precise = true;
        s.preciseForSub(1, new int[]{0, 0, 0, -1, -1}, t);

        // API dial 10086 on sub 1
        s.armPendingDial("10086", 1, t + 10);
        assertEq(s.number, "", "number remains empty while still idle after armPendingDial");

        // Outgoing dialing starts -> consumes pendingDialNumber
        s.preciseForSub(1, new int[]{0, 3, 0, -1, -1}, t + 50);
        assertEq(s.number, "10086", "outgoing dialing consumes pending dial number");
        assertEq(s.subscriptionId, 1, "outgoing dialing binds subId 1");
        assertEq(s.pendingDialNumber, "", "pendingDialNumber cleared immediately after consumption");

        // Coarse OFFHOOK arrives with empty number -> keeps 10086
        s.coarseForSub(1, 2, "", t + 80);
        assertEq(s.number, "10086", "offhook preserves active outgoing number");

        // Call disconnects -> number must reset to empty immediately
        s.preciseForSub(1, new int[]{0, 7, 0, 2, 16}, t + 5000);
        assertEq(s.number, "", "number clears on disconnected");
        s.preciseForSub(1, new int[]{0, 0, 0, -1, -1}, t + 5100);
        s.coarseForSub(1, 0, "10086", t + 5150);
        assertEq(s.number, "", "IDLE callback replaying 10086 must not restore old number");

        // Subsequent incoming call on sub 4 with empty number -> MUST NOT show 10086
        s.preciseForSub(4, new int[]{5, 0, 0, -1, -1}, t + 8000);
        s.coarseForSub(4, 1, "", t + 8050);
        assertEq(s.number, "", "subsequent incoming call without number must stay empty (Issue #13)");
        assertEq(s.subscriptionId, 4, "subsequent call binds subId 4");

        // End incoming call, then phone-screen direct outgoing dial -> MUST NOT show 10086
        s.preciseForSub(4, new int[]{0, 0, 0, -1, -1}, t + 9000);
        s.coarseForSub(4, 0, "", t + 9050);
        s.preciseForSub(1, new int[]{0, 3, 0, -1, -1}, t + 10000);
        assertEq(s.number, "", "local screen dial without pending API dial must stay empty");
    }

    private static void testIncomingCThenIncomingDAndIdleNumberReplay() {
        CallState s = new CallState();
        long t = 1_700_000_100_000L;
        s.precise = true;
        s.preciseForSub(1, new int[]{0, 0, 0, -1, -1}, t);

        // Call C arrives
        s.preciseForSub(1, new int[]{5, 0, 0, -1, -1}, t + 100);
        s.coarseForSub(1, 1, "+8613800000001", t + 130);
        assertEq(s.number, "+8613800000001", "call C number captured");

        // Call C ends; ROM replays C's number on IDLE
        s.preciseForSub(1, new int[]{0, 0, 0, 2, -1}, t + 2000);
        s.coarseForSub(1, 0, "+8613800000001", t + 2050);
        assertEq(s.number, "", "call C cleared after end despite IDLE replay");

        // Call D arrives initially without number -> MUST NOT show C (Issue #11)
        s.preciseForSub(1, new int[]{5, 0, 0, -1, -1}, t + 5000);
        assertEq(s.number, "", "call D must not inherit call C number (Issue #11)");

        // Call D's real number arrives 40ms later
        s.coarseForSub(1, 1, "+8613900000002", t + 5040);
        assertEq(s.number, "+8613900000002", "call D number populated when callback arrives");

        // Coarse-only mode (precise unobserved) also clears on IDLE
        CallState coarseOnly = new CallState();
        coarseOnly.coarse(1, "+8613800000001", t);
        assertEq(coarseOnly.number, "+8613800000001", "coarse-only captures C");
        coarseOnly.coarse(0, "+8613800000001", t + 1000);
        assertEq(coarseOnly.number, "", "coarse-only clears on IDLE even if ROM replays number");
        coarseOnly.coarse(1, "", t + 2000);
        assertEq(coarseOnly.number, "", "coarse-only next call without number stays empty");
    }

    private static void testPendingDialNeverContaminatesIncomingAndExpires() {
        CallState s = new CallState();
        long t = 1_700_000_200_000L;
        s.precise = true;
        s.preciseForSub(1, new int[]{0, 0, 0, -1, -1}, t);

        // User arms dial 10086, but an incoming call races in before outgoing starts
        s.armPendingDial("10086", 1, t + 100);
        s.preciseForSub(4, new int[]{5, 0, 0, -1, -1}, t + 200);
        assertEq(s.number, "", "incoming ringing must NOT consume pendingDialNumber");
        assertEq(s.pendingDialNumber, "", "incoming ringing must clear pendingDialNumber");

        // User answers the incoming call -> active/offhook must still NOT consume 10086
        s.preciseForSub(4, new int[]{0, 1, 0, -1, -1}, t + 1000);
        s.coarseForSub(4, 2, "", t + 1020);
        assertEq(s.number, "", "answering incoming call must not inherit discarded pendingDialNumber");

        // End call, arm pendingDial, let TTL (15s) expire
        s.preciseForSub(4, new int[]{0, 0, 0, -1, -1}, t + 2000);
        s.coarseForSub(4, 0, "", t + 2010);
        s.armPendingDial("10010", 1, t + 3000);
        s.preciseForSub(1, new int[]{0, 3, 0, -1, -1}, t + 3000 + CallState.PENDING_DIAL_TTL_MS + 1);
        assertEq(s.number, "", "expired pendingDialNumber must not be consumed");
    }

    private static void testPreciseAndCoarseArrivalRaces() {
        // Race 1: coarse(RINGING, number) arrives BEFORE precise([5,0,0])
        CallState s1 = new CallState();
        long t = 1_700_000_300_000L;
        s1.precise = true;
        s1.preciseForSub(1, new int[]{0, 0, 0, -1, -1}, t);
        s1.coarseForSub(1, 1, "+8613700001234", t + 100);
        assertEq(s1.number, "+8613700001234", "coarse arrived first and stored number");
        s1.preciseForSub(1, new int[]{5, 0, 0, -1, -1}, t + 120);
        assertEq(s1.number, "+8613700001234", "subsequent precise ringing preserves number from coarse");

        // Race 2: API dial where coarse(OFFHOOK) arrives BEFORE precise([0,3,0])
        CallState s2 = new CallState();
        s2.precise = true;
        s2.preciseForSub(1, new int[]{0, 0, 0, -1, -1}, t);
        s2.armPendingDial("10000", 1, t + 10);
        s2.coarseForSub(1, 2, "", t + 30);
        assertEq(s2.number, "10000", "coarse OFFHOOK consumes pendingDialNumber");
        s2.preciseForSub(1, new int[]{0, 3, 0, -1, -1}, t + 50);
        assertEq(s2.number, "10000", "precise dialing preserves number consumed on coarse OFFHOOK");
    }

    private static void testMultiSimIdleNoiseIgnored() {
        CallState s = new CallState();
        long t = 1_700_000_400_000L;
        s.precise = true;
        s.preciseForSub(1, new int[]{0, 0, 0, -1, -1}, t);
        s.preciseForSub(4, new int[]{0, 0, 0, -1, -1}, t);

        // Call rings on SIM 1 (China Telecom subId=1)
        assertEq(s.preciseForSub(1, new int[]{5, 0, 0, -1, -1}, t + 100), true, "SIM 1 ringing accepted");
        assertEq(s.coarseForSub(1, 1, "+8618900008888", t + 120), true, "SIM 1 caller ID accepted");
        assertEq(s.subscriptionId, 1, "active sub is 1");
        assertEq(s.number, "+8618900008888", "SIM 1 number set");

        // SIM 4 (VOXI subId=4) sends idle callbacks -> MUST be ignored
        assertEq(s.coarseForSub(4, 0, "", t + 150), false, "SIM 4 coarse IDLE ignored while SIM 1 ringing");
        assertEq(s.preciseForSub(4, new int[]{0, 0, 0, -1, -1}, t + 160), false, "SIM 4 precise IDLE ignored while SIM 1 ringing");
        assertEq(s.subscriptionId, 1, "SIM 1 subId preserved");
        assertEq(s.number, "+8618900008888", "SIM 1 number preserved");
        assertEq(s.phase(), "incoming", "SIM 1 phase preserved");

        // Broadcast from SIM 4 while SIM 1 is ringing is also ignored
        assertEq(s.phoneStateBroadcast("RINGING", "+447700900001", 4, t + 170), false, "other SIM broadcast ignored while SIM 1 live");
        assertEq(s.number, "+8618900008888", "SIM 1 number unaffected by other SIM broadcast");
    }

    private static void testBroadcastSupplementAndSentinelFiltering() {
        CallState s = new CallState();
        long t = 1_700_000_500_000L;
        s.precise = true;
        s.preciseForSub(1, new int[]{0, 0, 0, -1, -1}, t);

        // Sentinel values like -1/-2 are filtered to empty
        s.preciseForSub(1, new int[]{5, 0, 0, -1, -1}, t + 100);
        s.coarseForSub(1, 1, "-1", t + 110);
        assertEq(s.number, "", "sentinel -1 filtered to empty");

        // High-priority PHONE_STATE broadcast fills in the real number mid-ringing
        assertEq(s.phoneStateBroadcast("RINGING", "+8613512345678", 1, t + 150), true, "broadcast fills empty ringing number");
        assertEq(s.number, "+8613512345678", "broadcast updated caller number");

        // Duplicate broadcast with same number reports no change
        assertEq(s.phoneStateBroadcast("RINGING", "+8613512345678", 1, t + 160), false, "duplicate broadcast returns false");

        // IDLE broadcast with old number must be ignored
        s.preciseForSub(1, new int[]{0, 0, 0, -1, -1}, t + 2000);
        s.coarseForSub(1, 0, "", t + 2010);
        assertEq(s.phoneStateBroadcast("IDLE", "+8613512345678", 1, t + 2020), false, "IDLE broadcast ignored");
        assertEq(s.phoneStateBroadcast("OFFHOOK", "+8613512345678", 1, t + 2030), false, "stray OFFHOOK broadcast while idle ignored");
        assertEq(s.number, "", "number remains empty while idle");
    }
}
