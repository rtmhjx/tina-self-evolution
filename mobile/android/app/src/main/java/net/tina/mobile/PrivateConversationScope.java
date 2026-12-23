package net.tina.mobile;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

/** The network origin stays unchanged. Unverified credentials never inherit another local cache. */
public final class PrivateConversationScope {
    private PrivateConversationScope() {}
    public static boolean isPrivate(String endpoint) {
        try {return URI.create(endpoint).getPath().matches("/relay/private/cv_[a-f0-9]{32}");}
        catch(Exception invalid) {return false;}
    }
    public static String storageKey(String endpoint,String credential) {
        if(!isPrivate(endpoint))return endpoint;
        try {
            byte[] bytes=MessageDigest.getInstance("SHA-256").digest(credential.getBytes(StandardCharsets.UTF_8));
            StringBuilder fingerprint=new StringBuilder();for(byte value:bytes)fingerprint.append(String.format("%02x",value));
            return endpoint+"#private-cache="+fingerprint;
        } catch(Exception error) {throw new IllegalStateException("Private cache identity unavailable",error);}
    }
}
