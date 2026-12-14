package com.conest.voiceterminal;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.graphics.Color;
import android.os.Build;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.Collections;

final class DitherOrbView extends WebView {
    private static final String BASE = "https://appassets.androidplatform.net/orb/";
    private static final String PAGE = BASE + "index.html";
    private boolean ready;
    private boolean visible;
    private String state = "idle";
    private int level;

    @SuppressLint("SetJavaScriptEnabled")
    DitherOrbView(Context context) {
        super(context);
        // Composite the shader over the terminal background instead of drawing a second black layer.
        setBackgroundColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= 29) setForceDarkAllowed(false);
        if (Build.VERSION.SDK_INT >= 33) getSettings().setAlgorithmicDarkeningAllowed(false);
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        setVerticalScrollBarEnabled(false);
        setHorizontalScrollBarEnabled(false);
        getSettings().setJavaScriptEnabled(true);
        getSettings().setAllowFileAccess(false);
        getSettings().setAllowContentAccess(false);
        if ((context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if (PAGE.equals(url)) return asset("index.html", "text/html");
                if ((BASE + "orb.js").equals(url)) return asset("orb.js", "application/javascript");
                return rejected(403, "Forbidden");
            }

            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return true;
            }

            @Override public void onPageFinished(WebView view, String url) {
                if (PAGE.equals(url)) {
                    ready = true;
                    render();
                }
            }
        });
        loadUrl(PAGE);
    }

    void update(String state, float audioLevel) {
        int percent = Math.round(audioLevel * 100);
        if (this.state.equals(state) && level == percent) return;
        this.state = state;
        level = percent;
        render();
    }

    void setOrbVisible(boolean visible) {
        if (this.visible == visible) return;
        this.visible = visible;
        if (visible) onResume();
        render();
        if (!visible) onPause();
    }

    private void render() {
        if (!ready) return;
        evaluateJavascript("window.setVoiceOrb && window.setVoiceOrb(" + JSONObject.quote(state)
            + "," + level + "/100," + visible + ")", null);
    }

    private WebResourceResponse asset(String name, String mime) {
        try {
            return new WebResourceResponse(mime, "UTF-8", getContext().getAssets().open("orb/" + name));
        } catch (IOException e) {
            return rejected(404, "Not Found");
        }
    }

    private static WebResourceResponse rejected(int code, String reason) {
        return new WebResourceResponse("text/plain", "UTF-8", code, reason,
            Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
    }
}
