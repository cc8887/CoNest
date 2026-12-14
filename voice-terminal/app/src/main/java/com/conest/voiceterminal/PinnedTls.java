package com.conest.voiceterminal;

import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.cert.Certificate;
import java.security.cert.CertificateEncodingException;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Locale;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLPeerUnverifiedException;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

import okhttp3.OkHttpClient;

/**
 * Trust-on-pin for LAN `wss://` gateways: CoNest advertises the SHA-256 prefix of its self-signed LAN certificate via
 * mDNS TXT `fp`. When a pin is known, only a leaf certificate whose DER SHA-256 starts with that pin is accepted, and
 * hostname verification is replaced by the same pin check (LAN IPs rarely match certificate names).
 * Without a pin, OkHttp's default system trust and hostname verification remain unchanged.
 */
final class PinnedTls {
    static final int MIN_PIN_HEX = 32;

    private PinnedTls() {}

    static String sha256Hex(byte[] der) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(der);
            StringBuilder sb = new StringBuilder(digest.length * 2);
            for (byte b : digest) sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
            return sb.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    static String normalize(String pin) {
        return pin == null ? "" : pin.trim().toLowerCase(Locale.ROOT).replace(":", "");
    }

    static boolean isValidPin(String pin) {
        String n = normalize(pin);
        return n.length() >= MIN_PIN_HEX && n.length() <= 64 && n.matches("[0-9a-f]+");
    }

    static boolean matches(Certificate cert, String pin) {
        if (!(cert instanceof X509Certificate)) return false;
        try {
            return sha256Hex(cert.getEncoded()).startsWith(normalize(pin));
        } catch (CertificateEncodingException e) {
            return false;
        }
    }

    /** Apply certificate pinning when `pin` is a valid fingerprint prefix; otherwise return the builder unchanged. */
    static OkHttpClient.Builder pin(OkHttpClient.Builder builder, String pin) {
        if (!isValidPin(pin)) return builder;
        final String expected = normalize(pin);
        X509TrustManager trustManager = new X509TrustManager() {
            @Override public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                throw new CertificateException("Client certificates are not accepted");
            }

            @Override public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                if (chain == null || chain.length == 0 || !matches(chain[0], expected)) {
                    throw new CertificateException("CoNest LAN certificate fingerprint mismatch");
                }
            }

            @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
        };
        try {
            SSLContext context = SSLContext.getInstance("TLS");
            context.init(null, new TrustManager[]{trustManager}, null);
            return builder
                .sslSocketFactory(context.getSocketFactory(), trustManager)
                .hostnameVerifier((host, session) -> {
                    try {
                        Certificate[] peers = session.getPeerCertificates();
                        return peers.length > 0 && matches(peers[0], expected);
                    } catch (SSLPeerUnverifiedException e) {
                        return false;
                    }
                });
        } catch (Exception e) {
            throw new IllegalStateException("Unable to initialize pinned TLS", e);
        }
    }
}
