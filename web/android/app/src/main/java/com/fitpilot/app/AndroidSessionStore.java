package com.fitpilot.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONException;
import org.json.JSONObject;

final class AndroidSessionStore {
    private static final String STORE = "fitpilot_android_session";
    private static final String KEY_ALIAS = "fitpilot-android-session";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private final SharedPreferences preferences;
    private final byte[] origin;

    record Session(String accessToken, String refreshToken) {}

    AndroidSessionStore(Context context, String origin) {
        preferences = context.getSharedPreferences(STORE, Context.MODE_PRIVATE);
        this.origin = origin.getBytes(StandardCharsets.UTF_8);
    }

    Session load() throws IOException {
        String stored = preferences.getString("session", null);
        if (stored == null) return null;
        try {
            String[] parts = stored.split(":", 2);
            if (parts.length != 2) throw new IllegalArgumentException("Invalid session");
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)));
            cipher.updateAAD(origin);
            byte[] result = cipher.doFinal(Base64.decode(parts[1], Base64.NO_WRAP));
            JSONObject json = new JSONObject(new String(result, StandardCharsets.UTF_8));
            return new Session(json.getString("accessToken"), json.getString("refreshToken"));
        } catch (GeneralSecurityException | JSONException | IllegalArgumentException failure) {
            clear();
            return null;
        }
    }

    void save(Session session) throws GeneralSecurityException, IOException, JSONException {
        JSONObject json = new JSONObject()
            .put("accessToken", session.accessToken())
            .put("refreshToken", session.refreshToken());
        Cipher cipher = Cipher.getInstance(TRANSFORMATION);
        cipher.init(Cipher.ENCRYPT_MODE, key());
        cipher.updateAAD(origin);
        byte[] encrypted = cipher.doFinal(json.toString().getBytes(StandardCharsets.UTF_8));
        String stored = Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP)
            + ":" + Base64.encodeToString(encrypted, Base64.NO_WRAP);
        if (!preferences.edit().putString("session", stored).commit()) throw new IOException("Session write failed");
    }

    void clear() throws IOException {
        if (!preferences.edit().remove("session").commit()) throw new IOException("Session removal failed");
    }

    private SecretKey key() throws GeneralSecurityException, IOException {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.getKey(KEY_ALIAS, null) instanceof SecretKey existing) return existing;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build());
        return generator.generateKey();
    }
}
