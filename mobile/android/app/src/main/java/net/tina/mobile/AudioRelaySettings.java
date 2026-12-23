package net.tina.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.UUID;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Independent audio connection, never implicitly uses text-message credentials or endpoints. */
public final class AudioRelaySettings {
    private static final String ALIAS = "tina-audio-upload-v1";
    private static final Object RECEIVER_LOCK = new Object();
    private final SharedPreferences prefs;
    public AudioRelaySettings(Context context) {
        prefs = context.getSharedPreferences("audio_relay", Context.MODE_PRIVATE);
        synchronized (RECEIVER_LOCK) {
            if (!prefs.contains("receiver_token") && !prefs.edit().putString("receiver_token", UUID.randomUUID().toString()).commit()) throw new IllegalStateException("AUDIO_SETTINGS_NOT_SAVED");
        }
    }
    public boolean enabled() { return prefs.getBoolean("enabled", false); }
    public void enabled(boolean value) {
        if (!prefs.edit().putBoolean("enabled", value).commit()) throw new IllegalStateException("AUDIO_SETTINGS_NOT_SAVED");
    }
    public int port() { return prefs.getInt("port", 8876); }
    public String endpoint() { return prefs.getString("endpoint", ""); }
    public String receiverToken() { return prefs.getString("receiver_token", ""); }
    public synchronized String token() throws Exception {
        String value = prefs.getString("upload_token", "");
        if (value.isEmpty()) return "";
        byte[] packed = Base64.decode(value, Base64.NO_WRAP);
        if (packed.length < 29) throw new IllegalStateException("AUDIO_CREDENTIAL_UNAVAILABLE");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, packed, 0, 12));
        return new String(cipher.doFinal(packed, 12, packed.length - 12), StandardCharsets.UTF_8);
    }
    public synchronized void save(String endpoint, String token, int port) throws Exception {
        String clean = endpoint.trim();
        if (!clean.isEmpty()) {
            URI uri = new URI(clean);
            if ((!"https".equals(uri.getScheme()) && !"http".equals(uri.getScheme())) || uri.getHost() == null || uri.getUserInfo() != null || uri.getFragment() != null) throw new IllegalArgumentException("AUDIO_ENDPOINT_INVALID");
        }
        if (port < 1 || port > 65535) throw new IllegalArgumentException("AUDIO_PORT_INVALID");
        if (token != null && !token.trim().isEmpty() && token.trim().equals(receiverToken())) throw new IllegalArgumentException("AUDIO_INBOUND_OUTBOUND_TOKEN_MUST_DIFFER");
        String encrypted = "";
        if (token != null && !token.trim().isEmpty()) {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding"); cipher.init(Cipher.ENCRYPT_MODE, key());
            byte[] data = cipher.doFinal(token.trim().getBytes(StandardCharsets.UTF_8)); byte[] packed = new byte[12 + data.length];
            System.arraycopy(cipher.getIV(), 0, packed, 0, 12); System.arraycopy(data, 0, packed, 12, data.length);
            encrypted = Base64.encodeToString(packed, Base64.NO_WRAP);
        }
        if (!prefs.edit().putString("endpoint", clean).putString("upload_token", encrypted).putInt("port", port).commit()) throw new IllegalStateException("AUDIO_SETTINGS_NOT_SAVED");
    }
    private static SecretKey key() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore"); store.load(null);
        if (store.containsAlias(ALIAS)) return (SecretKey) store.getKey(ALIAS, null);
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }
}
