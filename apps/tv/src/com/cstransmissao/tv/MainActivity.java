package com.cstransmissao.tv;

import android.app.Activity;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowManager;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

/**
 * Tela única: mostra o QR code (home.html) e, quando o celular manda o link,
 * abre a página de espectador da transmissão na mesma WebView.
 */
public class MainActivity extends Activity implements LinkServer.Listener {
    private static final String HOME = "file:///android_asset/home.html";
    private static final String RETRY = "file:///android_asset/retry.html";
    /** Link novo do Cloudflare leva alguns segundos para existir: tenta a cada 5 s por até 3 min. */
    private static final int MAX_ATTEMPTS = 36;

    /**
     * Na página da transmissão: liga o som sozinho (na TV não tem "toque para ativar") e,
     * quando a transmissão acaba ou dá erro, ensina a voltar pelo controle remoto.
     */
    private static final String VIEWER_JS =
            "(function(){if(window.__tv)return;window.__tv=1;" +
            "var END=['ended','invalid','full','unsupported','error'];" +
            "setInterval(function(){" +
            "var b=document.getElementById('unmute');if(b&&!b.hidden)b.click();" +
            "var v=window.__viewer,t=document.getElementById('overlay-text');" +
            "if(v&&t&&END.indexOf(v.getState())>=0&&!document.getElementById('tv-hint')){" +
            "var p=document.createElement('p');p.id='tv-hint';" +
            "p.style.cssText='margin-top:16px;color:#e8ecf2;font-weight:600';" +
            "p.textContent='Aperte Voltar no controle para usar outro link.';" +
            "t.parentNode.insertBefore(p,t.nextSibling);}" +
            "},1000);})();";

    private WebView web;
    private LinkServer server;
    private SharedPreferences prefs;
    /** Origem (esquema://host:porta) da transmissão aberta, ou null na tela inicial. */
    private String viewerOrigin;
    /** Link da transmissão aberta e quantas vezes seguidas ela falhou ao carregar. */
    private String viewerUrl;
    private int attempts;
    private boolean loadFailed;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = getSharedPreferences("tv", MODE_PRIVATE);

        web = new WebView(this);
        web.setBackgroundColor(0xFF0B0D10);
        setContentView(web);
        hideSystemBars();

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setGeolocationEnabled(false);
        s.setSupportMultipleWindows(false);

        web.setWebViewClient(new Client());
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                request.deny(); // espectador não usa câmera nem microfone
            }

            @Override
            public Bitmap getDefaultVideoPoster() {
                // sem o ícone cinza de "play" antes do vídeo começar
                return Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888);
            }
        });

        server = new LinkServer(this, this);
        server.start();
        showHome();
    }

    private void hideSystemBars() {
        getWindow().getDecorView().setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                        | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
    }

    private void showHome() {
        viewerOrigin = null;
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        web.loadUrl(HOME);
    }

    private void openViewer(String url) {
        Uri u = Uri.parse(url);
        viewerOrigin = origin(u);
        viewerUrl = url;
        attempts = 0;
        prefs.edit().putString("last", url).apply();
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        web.loadUrl(url);
    }

    /** Chamado pelo servidor local (outra thread) quando o celular envia um link válido. */
    @Override
    public void onLink(final String url) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                openViewer(url);
            }
        });
    }

    private void sendHomeData() {
        try {
            JSONObject o = new JSONObject();
            o.put("address", server.address());
            o.put("last", prefs.getString("last", ""));
            web.evaluateJavascript("window.setup&&window.setup(" + o + ")", null);
        } catch (Exception ignored) {
            // JSON simples: não falha
        }
    }

    static String origin(Uri u) {
        int port = u.getPort();
        return u.getScheme() + "://" + u.getHost() + (port > 0 ? ":" + port : "");
    }

    private class Client extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
            Uri u = req.getUrl();
            if ("app".equals(u.getScheme())) {
                if (viewerOrigin == null) handleAppAction(u.getHost());
                else if ("retry".equals(u.getHost()) && viewerUrl != null) {
                    if (u.getQueryParameter("reset") != null) attempts = 0;
                    web.loadUrl(viewerUrl);
                }
                return true;
            }
            // na transmissão, só deixa navegar dentro do mesmo endereço
            return viewerOrigin == null || !viewerOrigin.equals(origin(u));
        }

        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            loadFailed = false;
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            if (url.startsWith(HOME)) sendHomeData();
            else if (!loadFailed && isViewer(Uri.parse(url))) {
                attempts = 0;
                view.evaluateJavascript(VIEWER_JS, null);
            }
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
            if (req.isForMainFrame() && isViewer(req.getUrl())) retryLater();
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest req, WebResourceResponse res) {
            // 502/530: o túnel do Cloudflare ainda não ficou pronto
            if (req.isForMainFrame() && isViewer(req.getUrl()) && res.getStatusCode() >= 500) retryLater();
        }
    }

    private boolean isViewer(Uri u) {
        return viewerOrigin != null && viewerOrigin.equals(origin(u));
    }

    /** Troca a página de erro do navegador pela nossa, que tenta de novo sozinha. */
    private void retryLater() {
        loadFailed = true;
        attempts = Math.min(attempts + 1, MAX_ATTEMPTS);
        web.post(new Runnable() {
            @Override
            public void run() {
                if (viewerOrigin != null) web.loadUrl(RETRY + "?n=" + attempts + "&max=" + MAX_ATTEMPTS);
            }
        });
    }

    private void handleAppAction(String action) {
        if ("reconnect".equals(action)) {
            String last = prefs.getString("last", "");
            if (LinkServer.validLink(last) != null) openViewer(last);
        } else if ("refresh".equals(action)) {
            sendHomeData();
        }
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK && viewerOrigin != null) {
            showHome();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    protected void onResume() {
        super.onResume();
        hideSystemBars();
        web.onResume();
        if (viewerOrigin == null) sendHomeData(); // o IP pode ter mudado (Wi-Fi reconectou)
    }

    @Override
    protected void onPause() {
        web.onPause();
        super.onPause();
    }

    @Override
    protected void onStop() {
        // saiu do app (botão Home): larga a transmissão para não ocupar vaga nem internet
        if (viewerOrigin != null) showHome();
        super.onStop();
    }

    @Override
    protected void onDestroy() {
        server.shutdown();
        web.destroy();
        super.onDestroy();
    }
}
