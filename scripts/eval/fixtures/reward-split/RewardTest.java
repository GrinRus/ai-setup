import java.util.List;

public class RewardTest {
    private static int checks;

    private static void check(boolean ok) {
        if (!ok) throw new AssertionError("Check " + (checks + 1));
        checks++;
    }

    public static void main(String[] args) {
        var team = List.of(new Reward.Entry("B", 2), new Reward.Entry("A", 1));
        check(Reward.split(6, team).equals(List.of(new Reward.Award("B", 4), new Reward.Award("A", 2))));
        check(Reward.split(0, team).getFirst().points() == 0);
        check(Reward.split(0, List.of()).isEmpty());
        System.out.println("PROJECT_CHECKS passed=" + checks);
    }
}
