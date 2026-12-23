package net.tina.mobile;

/** Event sources for the original and separately published mobile World. */
final class CooMobileSource {
    private CooMobileSource() {}

    static boolean matches(String source) {
        return "coo_mobile".equals(source) || "milkcoo_app".equals(source);
    }
}
