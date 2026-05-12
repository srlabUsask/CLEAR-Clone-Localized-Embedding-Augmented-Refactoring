public class Validation {

    public void validateUser(String name, int age) {
        if (name == null || name.isEmpty()) {
            throw new IllegalArgumentException("name is required");
        }
        if (age < 0 || age > 150) {
            throw new IllegalArgumentException("age out of range");
        }
    }

    public void validateAccount(String name, int age) {
        if (name == null || name.isEmpty()) {
            throw new IllegalArgumentException("name is required");
        }
        if (age < 0 || age > 150) {
            throw new IllegalArgumentException("age out of range");
        }
    }
}
