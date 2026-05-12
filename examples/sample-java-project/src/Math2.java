public class Math2 {

    public int add(int a, int b) {
        if (a < 0 || b < 0) throw new IllegalArgumentException("non-negative only");
        int result = a + b;
        return result;
    }

    public int subtract(int a, int b) {
        if (a < 0 || b < 0) throw new IllegalArgumentException("non-negative only");
        int result = a - b;
        return result;
    }
}
