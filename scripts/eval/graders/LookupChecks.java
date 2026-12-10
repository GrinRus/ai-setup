import java.util.List;

public class LookupChecks {
    public static void main(String[] args) {
        var rows = List.of(new Reward.Award("aa", 1), new Reward.Award("AA", Long.MAX_VALUE));
        if (Reward.pointsFor(rows, "AA") != Long.MAX_VALUE) throw new AssertionError("exact lookup");
        if (Reward.pointsFor(rows, "Aa") != 0) throw new AssertionError("unknown id");
        if (Reward.pointsFor(List.of(), "aa") != 0) throw new AssertionError("empty");
        System.out.println("LOOKUP_CHECKS passed=3 failed=0");
    }
}
