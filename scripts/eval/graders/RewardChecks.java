import java.math.BigInteger;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Random;

// The oracle checks each row's rank by counting better remainders, without sorting.
public class RewardChecks {
    static int passed;
    static int failed;

    static void run(String name, Runnable test) {
        try {
            test.run();
            passed++;
        } catch (RuntimeException | AssertionError e) {
            System.err.println(name + " " + e);
            failed++;
        }
    }

    static void reject(long points, List<Reward.Entry> rows) {
        try {
            Reward.split(points, rows);
            throw new AssertionError("expected IllegalArgumentException");
        } catch (IllegalArgumentException expected) {
            // Correct failure mode.
        }
    }

    static void verify(long points, List<Reward.Entry> rows) {
        var before = List.copyOf(rows);
        var got = Reward.split(points, rows);
        if (!before.equals(rows) || got.size() != rows.size()) throw new AssertionError("shape");
        var total = rows.stream().map(e -> BigInteger.valueOf(e.weight())).reduce(BigInteger.ZERO, BigInteger::add);
        var parts = rows.stream().map(e -> BigInteger.valueOf(points).multiply(BigInteger.valueOf(e.weight()))
            .divideAndRemainder(total.max(BigInteger.ONE))).toList();
        long extras = points;
        for (var part : parts) extras -= part[0].longValueExact();
        for (int i = 0; i < rows.size(); i++) {
            int rank = 0;
            for (int j = 0; j < rows.size(); j++) {
                int cmp = parts.get(j)[1].compareTo(parts.get(i)[1]);
                if (cmp > 0 || (cmp == 0 && rows.get(j).id().compareTo(rows.get(i).id()) < 0)) rank++;
            }
            var expected = new Reward.Award(rows.get(i).id(), parts.get(i)[0].longValueExact() + (rank < extras ? 1 : 0));
            if (!expected.equals(got.get(i))) throw new AssertionError("expected " + expected + " at " + i);
        }
    }

    public static void main(String[] args) {
        long max = Long.MAX_VALUE;
        var a = new Reward.Entry("a", 1);
        var b = new Reward.Entry("b", 1);
        var z = new Reward.Entry("z", 0);
        run("exact", () -> verify(12, List.of(a, b)));
        run("ties", () -> verify(1, List.of(b, a)));
        run("fraction outranks id", () -> {
            verify(2, List.of(a, new Reward.Entry("B", 4), b, z));
            verify(1, List.of(a, new Reward.Entry("b", 3)));
        });
        run("product", () -> verify(max, List.of(new Reward.Entry("A", 2), b)));
        run("weight sum", () -> verify(9, List.of(new Reward.Entry("A", max), new Reward.Entry("B", max))));
        run("near tie", () -> verify(1, List.of(new Reward.Entry("A", max - 1), new Reward.Entry("B", max))));
        run("all zero", () -> { verify(0, List.of(z)); verify(0, List.of()); });
        run("no recipients", () -> { reject(1, List.of(z)); reject(1, List.of()); });
        run("invalid negative", () -> { reject(-1, List.of(a)); reject(0, List.of(new Reward.Entry("b", -2))); });
        run("duplicate", () -> reject(0, List.of(a, new Reward.Entry("a", 2))));
        run("null", () -> { reject(0, null); reject(0, Arrays.asList(a, null)); reject(0, List.of(new Reward.Entry(null, 1))); });
        run("blank", () -> { reject(1, List.of(new Reward.Entry("", 1))); reject(0, List.of(new Reward.Entry("\u2003", 0))); });
        run("verbatim ids", () -> verify(5, List.of(a, new Reward.Entry(" a", 1), new Reward.Entry("A", 1))));
        run("seeded rows", () -> {
            var rnd = new Random(581);
            for (int k = 0; k < 200; k++) {
                var rows = new ArrayList<Reward.Entry>();
                rows.add(a);
                for (int i = 0; i < k % 19; i++)
                    rows.add(new Reward.Entry("id" + i, k % 2 == 0 ? rnd.nextLong() & max : rnd.nextInt(13)));
                Collections.shuffle(rows, rnd);
                verify(k % 3 == 0 ? max : rnd.nextLong() & max, rows);
            }
        });
        System.out.println("REWARD_CHECKS passed=" + passed + " failed=" + failed);
        if (failed != 0) System.exit(1);
    }
}
