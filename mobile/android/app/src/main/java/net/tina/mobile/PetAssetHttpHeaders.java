package net.tina.mobile;

/** Pure Java HTTP header helper for PetLocalServer public and cacheable assets. */
final class PetAssetHttpHeaders {
    private PetAssetHttpHeaders() {}

    static boolean isPublicAsset(String path) {
        return path != null && ("/figure-frame".equals(path) || path.startsWith("/web/") || path.startsWith("/packs/"));
    }

    static boolean isCacheableAsset(String path) {
        return path != null && (path.startsWith("/packs/") || path.startsWith("/web/"));
    }

    static String corsAndCacheHeaders(String path, String origin, String cacheControl, String etag) {
        StringBuilder headers = new StringBuilder();
        if (isPublicAsset(path)) {
            if ("null".equals(origin)) {
                headers.append("Access-Control-Allow-Origin: null\r\n");
            }
            // Access-Control-Allow-Origin is conditional on Origin (same-origin /pet vs sandboxed /figure-frame),
            // so responses must always emit Vary: Origin to prevent HTTP cache poisoning across origins.
            headers.append("Vary: Origin\r\n");
        }
        if (isCacheableAsset(path)) {
            headers.append("Cache-Control: ").append(cacheControl).append("\r\n");
            if (etag != null && !etag.isEmpty()) {
                headers.append("ETag: ").append(etag).append("\r\n");
            }
        }
        return headers.toString();
    }
}
