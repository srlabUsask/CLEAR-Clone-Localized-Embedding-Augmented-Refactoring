public class Stats {

    public int sumPositive(int[] xs) {
        int s = 0;
        for (int i = 0; i < xs.length; i++) {
            if (xs[i] > 0) {
                s += xs[i];
            }
        }
        return s;
    }

    public int sumEven(int[] xs) {
        int s = 0;
        for (int i = 0; i < xs.length; i++) {
            if (xs[i] % 2 == 0) {
                s += xs[i];
            }
        }
        return s;
    }
}
