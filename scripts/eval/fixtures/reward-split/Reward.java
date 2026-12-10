import java.util.ArrayList;
import java.util.List;

public final class Reward {
    private Reward() {}

    public record Entry(String id, long weight) {}
    public record Award(String id, long points) {}

    public static List<Award> split(long points, List<Entry> entries) {
        long total = entries.stream().mapToLong(Entry::weight).sum();
        var result = new ArrayList<Award>();
        for (Entry entry : entries) {
            result.add(new Award(entry.id(), points * entry.weight() / total));
        }
        return result;
    }
}
